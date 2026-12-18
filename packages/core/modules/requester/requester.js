const fetch = require('node-fetch');
const { AsyncLocalStorage } = require('async_hooks');
const { Delegate } = require('../../core');
const {
    invocationMaxInProcessWaitMs,
    remainingInvocationMs,
} = require('../../core/invocation-deadline');
const { FetchError, RateLimitError } = require('../../errors');
const { get } = require('../../assertions');
const { getTelemetry } = require('../../telemetry/telemetry-runtime');
const { getLogger } = require('../../logs');
const { redactUrl } = require('../../logs/redact');
const { toSanitizedSurrogate } = require('../../logs/serialize');
const { getContext, getLoggerScope } = require('../../logs/context');
const {
    computeScopeKey,
    computeWaitMs,
    scopeBlockMs,
    inProcessBudgetMs,
    readRateLimitPolicy,
    resolveRateLimitHint,
} = require('./rate-limit');
const {
    getRateLimitPacer,
    maxPacingWaitMs,
    pacingEnabled,
} = require('./rate-limit/pacer');
const { readDeferralLimits } = require('../../queues/queue-deferral');

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

// A node-fetch error message holds the raw URL, and util.inspect prints the
// cause chain, so the FetchError keeps only a sanitized copy.
function sanitizedCause(err) {
    const surrogate = toSanitizedSurrogate(err);
    for (const key of ['errno', 'type']) {
        if (typeof err?.[key] === 'string') surrogate[key] = err[key];
    }
    return surrogate;
}
const MAX_AUTH_RETRIES = 3;

// After a proactive refresh that failed, the requester waits this long
// before it tries again. Without it, every request would call the token
// endpoint while the endpoint is down.
const PROACTIVE_REFRESH_COOLDOWN_MS = 60_000;

// Hinted waits are bounded by time, but a provider that always answers with a
// short Retry-After would still keep the request in a long loop.
const MAX_HINTED_RETRIES = 10;
const MIN_SCOPE_BLOCK_MS = 1_000;

// This context marks the async call chain that holds the refresh slot, and
// names the requester that holds it. Token requests re-enter _rawRequest
// through this._post. A 401 from inside that chain must fail fast: if it
// joins the refresh in flight, it awaits its own promise and hangs. The
// identity keeps a second requester used inside the chain out of the check.
// AsyncLocalStorage reaches the nested calls without help from the subclasses.
const refreshContext = new AsyncLocalStorage();

// One retry slot per scope key for each message (or request) context, so a
// handler that fans out many calls does not take a slot for each of them.
const retrySlotsByContext = new WeakMap();
// A later deferral of the message keeps its retry slot unless it must wait
// longer than this past it.
const HELD_RETRY_SLACK_MS = 250;

class Requester extends Delegate {
    constructor(params) {
        super(params);
        this.backOff = get(params, 'backOff', [1, 3, 10, 30, 60, 180]);
        this._rateLimitPolicy = readRateLimitPolicy(this.constructor);
        this._random = params?.random ?? Math.random;
        this.isRefreshable = false;
        this.refreshCount = 0;
        this.authGraceRetryCount = 0;
        // Concurrent 401s share one refreshAuth() run. See _refreshAuthOnce().
        this._inFlightRefresh = null;
        // This counter increases when the tokens change. A stale 401 (the
        // token changed already) then retries and does not refresh again.
        this._authGeneration = 0;
        // No proactive refresh before this time. See _refreshIfExpiringSoon().
        this._proactiveRefreshNotBefore = 0;
        this.DLGT_INVALID_AUTH = 'INVALID_AUTH';
        this.delegateTypes.push(this.DLGT_INVALID_AUTH);
        this.agent = get(params, 'agent', null);

        // Per-attempt HTTP timeout. Without this the framework called fetch()
        // with no AbortController and no timeout — a silently-hung TCP
        // connection (server accepts but never responds) blocked the calling
        // promise forever, cascading into stalled batches, stalled syncs,
        // and worker-lambda timeouts.
        //
        // Configuration precedence:
        //   1. Instance param:   new Requester({ requestTimeoutMs: 30_000 })
        //   2. Class static:     static requestTimeoutMs = 30_000
        //   3. Default:          DEFAULT_REQUEST_TIMEOUT_MS (60s)
        //
        // Pass 0 (or null) to disable the timeout entirely — reserved for
        // test doubles and documented long-running endpoints.
        // Intentionally NOT using `get(params, ...)` here — the Frigg
        // `get` helper throws RequiredPropertyError if the key is missing
        // and no default is provided, which would collide with the fall-
        // through to the class-level static override.
        const instanceTimeout = params?.requestTimeoutMs;
        this.requestTimeoutMs =
            instanceTimeout !== undefined && instanceTimeout !== null
                ? instanceTimeout
                : this.constructor.requestTimeoutMs ??
                  DEFAULT_REQUEST_TIMEOUT_MS;

        // Allow passing in the fetch function
        // Instance methods can use this.fetch without differentiating
        this.fetch = get(params, 'fetch', fetch);

        // Defaults to the process singleton. Pass an integration's bound
        // `this.telemetry` to attribute out-of-band requests — setup/OAuth calls
        // made before an integration context exists aren't rolled up otherwise.
        this.telemetry = (params && params.telemetry) || getTelemetry();

        // Not `get(params, 'logger')`: it throws when the key is missing.
        this._logger = params?.logger ?? null;
    }

    // Resolved per read, so a delegate set after construction names the logger.
    get logger() {
        return (
            this._logger ?? getLogger(`module.${this._telemetryModuleLabel()}`)
        );
    }

    set logger(logger) {
        this._logger = logger ?? null;
    }

    /**
     * Redact secrets/PII from a URL before it touches telemetry. Many API
     * modules embed credentials in the query string (?api_key=, ?token=,
     * presigned signatures) or in userinfo — those must never reach a span,
     * the bus, or an exporter. Keep only protocol + host + path (enough for
     * North Star endpoint matching).
     */
    _sanitizeUrl(url) {
        const raw = String(url);
        try {
            const u = new URL(raw);
            return `${u.protocol}//${u.host}${u.pathname}`;
        } catch (_) {
            // Relative/opaque URL: drop the query string at minimum.
            return raw.split('?')[0];
        }
    }

    /** Bounded module label for the apimodule.requests metric. */
    _telemetryModuleLabel() {
        return (
            this.moduleName ||
            this.delegate?.name ||
            this.delegate?.constructor?.name ||
            this.constructor?.name ||
            'unknown'
        );
    }

    parsedBody = async (resp) => {
        const contentType = resp.headers.get('Content-Type') || '';

        if (
            contentType.match(/^application\/json/) ||
            contentType.match(/^application\/vnd.api\+json/) ||
            contentType.match(/^application\/hal\+json/)
        ) {
            return resp.json();
        }

        return resp.text();
    };

    /**
     * Instrumenting entry point. Wraps the whole logical request —
     * including retry/refresh recursion — in a single span + one
     * `frigg.apimodule.requests` counter, emitted on the `attempt === 0`
     * boundary so retries are never double-counted. The full URL rides the
     * span only; the metric carries bounded labels {module, method, status}
     * — never endpoint.
     *
     * @param {string} url - The request URL, relative or absolute.
     * @param {Object} options - Fetch options (method, headers, body, query,
     *   returnFullRes, etc.) built by the `_get`/`_post`/`_patch`/`_put`/
     *   `_delete` wrappers.
     * @param {number} attempt - 0-based count of retries already made for
     *   this call. Non-zero only if a caller re-enters directly; normal
     *   retries recurse through `_rawRequest` instead (see below).
     */
    async _request(url, options = {}, attempt = 0) {
        if (attempt !== 0) {
            return this._rawRequest(url, options, attempt);
        }

        const telemetry = this.telemetry;
        if (!telemetry || typeof telemetry.span !== 'function') {
            return this._rawRequest(url, options, 0);
        }

        const module = this._telemetryModuleLabel();
        const method = (options.method || 'GET').toUpperCase();
        const safeUrl = this._sanitizeUrl(url);

        return telemetry.span('frigg.apimodule.request', async (span) => {
            if (span && typeof span.setAttributes === 'function') {
                const { requestId, messageId } = getLoggerScope();
                span.setAttributes({
                    'frigg.module': module,
                    'http.request.method': method,
                    // Redacted (no query/userinfo) — never emit raw URLs.
                    'url.path': safeUrl,
                    ...(requestId !== undefined && { requestId }),
                    ...(messageId !== undefined && { messageId }),
                });
            }
            // Redacted url (unbounded) rides the bus-only context for North Star
            // derived-from-trace matching — never a metric label.
            const busContext = { url: safeUrl };
            try {
                const result = await this._rawRequest(url, options, 0);
                telemetry.count(
                    'frigg.apimodule.requests',
                    1,
                    { module, method, status: 'ok' },
                    busContext
                );
                return result;
            } catch (err) {
                const code = err?.status ?? err?.statusCode;
                // A paced call was never sent.
                const status = err?.preempted
                    ? 'paced'
                    : code
                    ? String(code)
                    : 'error';
                if (
                    span &&
                    typeof span.setAttribute === 'function' &&
                    code &&
                    !err?.preempted
                ) {
                    span.setAttribute('http.response.status_code', code);
                }
                telemetry.count(
                    'frigg.apimodule.requests',
                    1,
                    { module, method, status },
                    busContext
                );
                throw err;
            }
        });
    }

    /**
     * @param {string} url - The request URL, relative or absolute.
     * @param {Object} options - Fetch options, as built by `_request`.
     * @param {number} attempt - 0-based count of retries already made for
     *   this call. Indexes `this.backOff` for the next delay and is passed
     *   back in on each recursive retry. A hinted retry leaves it unchanged.
     * @param {{ waitedMs: number, retries: number }} hinted - The time slept
     *   and the retries made for rate-limit hints, for the whole call.
     */
    async _rawRequest(
        url,
        options,
        attempt = 0,
        hinted = { waitedMs: 0, retries: 0 }
    ) {
        let encodedUrl = encodeURI(url);
        if (options.query) {
            let queryBuild = '?';
            for (const key in options.query) {
                queryBuild += `${encodeURIComponent(key)}=${encodeURIComponent(
                    options.query[key]
                )}&`;
            }
            encodedUrl += queryBuild.slice(0, -1);
        }

        if (attempt === 0) {
            await this._refreshIfExpiringSoon(url);
        }

        // Pace after the refresh: the token call needs no slot.
        await this._paceRequest(encodedUrl, options, hinted, {
            sentBefore: attempt > 0 || hinted.retries > 0,
        });

        options.headers = await this.addAuthHeaders(options.headers);

        // A 401 that arrives after a concurrent refresh is stale. It is not
        // proof that the new token failed.
        const authGenerationAtDispatch = this._authGeneration;

        if (this.agent) options.agent = this.agent;

        // Per-attempt timeout — fresh AbortController per call so the retry
        // recursion (with its own backoff sleeps) always gets a clean
        // signal. Timer is cleared in the finally block regardless of
        // outcome.
        const timeoutMs = this.requestTimeoutMs;
        const controller = timeoutMs > 0 ? new AbortController() : null;
        const timeoutHandle = controller
            ? setTimeout(() => controller.abort(), timeoutMs)
            : null;
        const fetchOptions = controller
            ? { ...options, signal: controller.signal }
            : options;

        // Timer must stay active through body consumption. node-fetch v2
        // resolves the fetch() promise when headers arrive, not when the
        // body is fully read — so a server that sends headers and then
        // stalls the body would still hang parsedBody() or
        // FetchError.create()'s response.text() call. We clear the timer
        // only after the body is fully consumed (success path) or
        // deliberately before each recursive retry so the new attempt
        // starts with its own fresh timer.
        let timerCleared = false;
        const clearRequestTimer = () => {
            if (!timerCleared && timeoutHandle) {
                clearTimeout(timeoutHandle);
                timerCleared = true;
            }
        };

        try {
            let response;
            const sentAt = getRateLimitPacer().now();
            try {
                response = await this.fetch(encodedUrl, fetchOptions);
            } catch (e) {
                // AbortController fires AbortError (name) / ETIMEDOUT-shaped
                // errors (type on node-fetch) when we hit the timeout. No
                // retry on timeout: a slow endpoint is a downstream problem,
                // and each retry would wait another `timeoutMs` before giving
                // up — amplifying the hang into a per-record multi-minute
                // stall at batch scale.
                const isTimeout =
                    e?.name === 'AbortError' || e?.type === 'aborted';
                if (e?.code === 'ECONNRESET' && attempt < this.backOff.length) {
                    clearRequestTimer();
                    const delay = this.backOff[attempt] * 1000;
                    await new Promise((resolve) => setTimeout(resolve, delay));
                    return this._rawRequest(url, options, attempt + 1, hinted);
                }
                const fetchError = await FetchError.create({
                    resource: encodedUrl,
                    init: options,
                    cause: sanitizedCause(e),
                });
                if (isTimeout) {
                    // Flag + machine-readable fields so callers can
                    // distinguish a timeout from a generic network error
                    // without parsing the message.
                    fetchError.isTimeout = true;
                    fetchError.timeoutMs = timeoutMs;
                }
                throw fetchError;
            }

            const { status } = response;

            await this._observeRateLimit(response, encodedUrl, sentAt);

            const throttle = await this._detectThrottle(
                response,
                status,
                attempt
            );
            const hintedDelayMs = await this._hintedRetryDelayMs({
                throttle,
                status,
                attempt,
                hinted,
                encodedUrl,
                options,
                response,
                timeoutMs,
            });
            if (hintedDelayMs !== null) {
                clearRequestTimer();
                await new Promise((resolve) =>
                    setTimeout(resolve, hintedDelayMs)
                );
                return this._rawRequest(url, options, attempt, {
                    waitedMs: hinted.waitedMs + hintedDelayMs,
                    retries: hinted.retries + 1,
                });
            }

            // If the status is retriable and there are back off requests left, retry the request.
            // A throttled call takes a ladder step only when the step fits
            // the in-process budget (ADR-049 §2): a queue worker (budget 0)
            // defers at once, and an HTTP handler keeps the short steps. A
            // throttled token call does not use the ladder: each retry is
            // one more token request against the provider's token limit.
            const ladderDelayMs =
                attempt < this.backOff.length
                    ? this.backOff[attempt] * 1000
                    : undefined;
            const throttledLadder =
                throttle?.throttled && !this._isExemptFromPacing(encodedUrl);
            const ladderRetry =
                ladderDelayMs !== undefined &&
                (throttledLadder
                    ? ladderDelayMs <= this._ladderBudgetMs(hinted)
                    : status >= 500);
            if (ladderRetry) {
                clearRequestTimer();
                const delay = ladderDelayMs;
                if (throttledLadder) {
                    await this._blockScope(Date.now() + delay, encodedUrl);
                }
                await new Promise((resolve) => setTimeout(resolve, delay));
                return this._rawRequest(
                    url,
                    options,
                    attempt + 1,
                    throttledLadder
                        ? { ...hinted, waitedMs: hinted.waitedMs + delay }
                        : hinted
                );
            }

            if (status === 401) {
                // A 401 from inside the refresh flow means the provider
                // rejected the credential itself (invalid_client). A new
                // refresh cannot help. A join would await this same call.
                if (this._isInsideRefreshFlow()) {
                    throw await this._invalidateAuth(
                        encodedUrl,
                        options,
                        response
                    );
                }

                const tokenReplacedWhileInFlight =
                    this._authGeneration !== authGenerationAtDispatch;
                if (this.isRefreshable && tokenReplacedWhileInFlight) {
                    // This request did not try the current token. Retry with
                    // it. Do not spend one more provider-side rotation.
                    clearRequestTimer();
                    return this._rawRequest(url, options, attempt + 1, hinted);
                }

                if (!this.isRefreshable) {
                    // Up to MAX_AUTH_RETRIES grace retries before invalidating
                    // — a 401 alone isn't proof the credential is bad.
                    if (
                        this.authGraceRetryCount < MAX_AUTH_RETRIES &&
                        this.authGraceRetryCount < this.backOff.length
                    ) {
                        const delay =
                            this.backOff[this.authGraceRetryCount] * 1000;
                        this.authGraceRetryCount++;
                        clearRequestTimer();
                        await new Promise((resolve) =>
                            setTimeout(resolve, delay)
                        );
                        return this._rawRequest(
                            url,
                            options,
                            attempt + 1,
                            hinted
                        );
                    }

                    throw await this._invalidateAuth(
                        encodedUrl,
                        options,
                        response
                    );
                }

                // Concurrent 401s share one refresh. Independent refreshes
                // kill each other, because many providers use single-use
                // refresh tokens. Only the initiator spends the retry budget.
                const refreshAlreadyInFlight = Boolean(this._inFlightRefresh);

                if (
                    !refreshAlreadyInFlight &&
                    this.refreshCount >= MAX_AUTH_RETRIES
                ) {
                    throw await this._invalidateAuth(
                        encodedUrl,
                        options,
                        response
                    );
                }

                if (!refreshAlreadyInFlight) {
                    this.refreshCount++;
                }

                const refreshSucceeded = await this._refreshAuthOnce();
                if (refreshSucceeded) {
                    clearRequestTimer();
                    return this._rawRequest(url, options, attempt + 1, hinted);
                }

                throw await this._invalidateAuth(encodedUrl, options, response);
            }

            // If the error wasn't retried, throw. FetchError.create reads
            // the response body (response.text()) — timer must still be
            // alive to catch a stalled body stream.
            if (status >= 400) {
                this._logRequestFailed(encodedUrl, options, status);
                if (throttle?.throttled) {
                    // A throttled response with no time to wait (a bare 429
                    // after the ladder, or a token call) is still a rate
                    // limit. RateLimitError lets the queue worker defer the
                    // message. With no retryAt, it waits a probe interval.
                    // The block holds back other messages on the key for
                    // the first probe step, so they do not each send a call
                    // into the same limit. A token call blocks nothing.
                    await this._blockScope(
                        Date.now() + readDeferralLimits().probeStartMs,
                        encodedUrl
                    );
                    const rateLimitError = await RateLimitError.create({
                        resource: encodedUrl,
                        init: options,
                        response,
                        responseBody: throttle.responseBody,
                        hint: {
                            reason: throttle.hint?.reason,
                            policy: throttle.hint?.policy,
                            source: throttle.hint?.source,
                        },
                        module: this._telemetryModuleLabel(),
                        scopeKey: computeScopeKey(this._rateLimitPolicy, this),
                    });
                    this._markDeclaredPolicy(rateLimitError);
                    throw this._maybeFlagTimeoutDuringBodyRead(
                        rateLimitError,
                        timeoutMs
                    );
                }
                const fetchError = await FetchError.create({
                    resource: encodedUrl,
                    init: options,
                    response,
                    responseBody: throttle?.responseBody,
                });
                throw this._maybeFlagTimeoutDuringBodyRead(
                    fetchError,
                    timeoutMs
                );
            }

            // Successful response: reset the per-instance refresh budget so
            // a later 401 in the same Requester lifetime can attempt refresh
            // again instead of silently falling through.
            this.refreshCount = 0;
            this.authGraceRetryCount = 0;

            // parsedBody consumes the response body stream. If the server
            // stalls mid-stream the timer (still armed) aborts it.
            return options.returnFullRes
                ? response
                : await this.parsedBody(response);
        } catch (e) {
            // If the abort fired during body consumption, node-fetch emits
            // the error as an AbortError on the body stream. Surface the
            // same isTimeout flag callers use for header-phase timeouts.
            const flagged = this._maybeFlagTimeoutDuringBodyRead(e, timeoutMs);
            throw this._wrapFetchLibraryError(flagged, encodedUrl, options);
        } finally {
            clearRequestTimer();
        }
    }

    async _hintedRetryDelayMs({
        throttle,
        status,
        attempt,
        hinted,
        encodedUrl,
        options,
        response,
        timeoutMs,
    }) {
        if (!throttle?.throttled || throttle.hint.source === 'backoff') {
            return null;
        }
        const { hint } = throttle;
        const untimed = hint.waitMs === undefined;
        const mayWait =
            this.backOff.length > 0 && hinted.retries < MAX_HINTED_RETRIES;
        const paced =
            !this._isExemptFromPacing(encodedUrl) &&
            Boolean(this._pacingScopeKey());
        // Sleep out a short first 429 in the pacing cap: a deferral replays the
        // whole message.
        const pacedRetryMs =
            hinted.retries === 0 && paced ? maxPacingWaitMs() : 0;
        const budgetMs = mayWait
            ? inProcessBudgetMs({
                  maxInProcessWaitMs: Math.max(
                      invocationMaxInProcessWaitMs(),
                      pacedRetryMs
                  ),
                  requestTimeoutMs: this.requestTimeoutMs,
                  remainingMs: remainingInvocationMs(),
                  waitedMs: hinted.waitedMs,
              })
            : 0;
        const { waitMs, fits } = untimed
            ? { waitMs: undefined, fits: false }
            : computeWaitMs({
                  hint,
                  policy: this._rateLimitPolicy,
                  budgetMs,
                  random: this._random,
              });
        // minRetryAfterMs and jitter delay this message only, not the key.
        if (!untimed) {
            await this._blockScope(
                Date.now() +
                    Math.max(
                        scopeBlockMs(hint, this._rateLimitPolicy),
                        MIN_SCOPE_BLOCK_MS
                    ),
                encodedUrl
            );
        }
        if (fits) {
            this._logRateLimited({
                status,
                hint,
                waitMs,
                attempt,
                waitedMs: hinted.waitedMs,
            });
            return waitMs;
        }

        this._logRequestFailed(encodedUrl, options, status);
        let retryWaitMs;
        if (!untimed) {
            retryWaitMs = paced
                ? await this._spreadRetryWaitMs(waitMs)
                : waitMs;
        }
        const rateLimitError = await RateLimitError.create({
            resource: encodedUrl,
            init: options,
            response,
            responseBody: throttle.responseBody,
            hint,
            waitMs: retryWaitMs,
            module: this._telemetryModuleLabel(),
            scopeKey: computeScopeKey(this._rateLimitPolicy, this),
        });
        if (retryWaitMs !== undefined && paced) rateLimitError.paced = true;
        this._markDeclaredPolicy(rateLimitError);
        throw this._maybeFlagTimeoutDuringBodyRead(rateLimitError, timeoutMs);
    }

    // A declared policy lets the worker spread a known retryAt. Its
    // minRetryAfterMs is the floor of a probe when retryAt is unknown.
    _markDeclaredPolicy(rateLimitError) {
        const policy = this._rateLimitPolicy;
        if (!policy) return;
        rateLimitError.declaredPolicy = true;
        if (policy.minRetryAfterMs > 0) {
            rateLimitError.minRetryAfterMs = policy.minRetryAfterMs;
        }
    }

    // The ladder spends the same in-process budget as a hinted wait.
    _ladderBudgetMs(hinted) {
        return inProcessBudgetMs({
            maxInProcessWaitMs: invocationMaxInProcessWaitMs(),
            requestTimeoutMs: this.requestTimeoutMs,
            remainingMs: remainingInvocationMs(),
            waitedMs: hinted.waitedMs,
        });
    }

    // One pacer per process, so a new requester per message sees the block.
    _pacingScopeKey() {
        const policy = this._rateLimitPolicy;
        if (!policy || policy.pacing === false || !pacingEnabled()) {
            return undefined;
        }
        return computeScopeKey(policy, this);
    }

    async _paceRequest(encodedUrl, options, hinted, { sentBefore } = {}) {
        // A token call never waits or defers: a refused one invalidates the
        // credential.
        if (this._isExemptFromPacing(encodedUrl)) return;
        const scopeKey = this._pacingScopeKey();
        if (!scopeKey) return;

        const policy = this._rateLimitPolicy;
        const pacer = getRateLimitPacer();
        // A short sleep costs less than a deferral, so it may pass the budget,
        // up to a cap.
        const budgetMs = inProcessBudgetMs({
            maxInProcessWaitMs: Math.max(
                invocationMaxInProcessWaitMs(),
                maxPacingWaitMs()
            ),
            requestTimeoutMs: this.requestTimeoutMs,
            remainingMs: remainingInvocationMs(),
            waitedMs: hinted.waitedMs,
        });
        const gate = await pacer.acquire({
            scopeKey,
            policy,
            budgetMs,
        });
        if (gate.granted) {
            this._countPaced(gate, gate.waitMs > 0 ? 'slept' : 'sent');
            if (gate.waitMs > 0) {
                this._logPaced(gate, scopeKey);
                hinted.waitedMs += gate.waitMs;
                await new Promise((resolve) =>
                    setTimeout(resolve, gate.waitMs)
                );
                // A 429 seen during the sleep blocks the key.
                const blockMs = pacer.localBlockedUntil(scopeKey) - Date.now();
                if (blockMs > 0) {
                    if (blockMs > budgetMs - gate.waitMs) {
                        return this._deferPaced({
                            gate: {
                                ...gate,
                                waitMs: blockMs,
                                reason: 'blocked',
                            },
                            pacer,
                            scopeKey,
                            policy,
                            encodedUrl,
                            options,
                            sentBefore,
                        });
                    }
                    hinted.waitedMs += blockMs;
                    await new Promise((resolve) =>
                        setTimeout(resolve, blockMs)
                    );
                }
            }
            return;
        }
        return this._deferPaced({
            gate,
            pacer,
            scopeKey,
            policy,
            encodedUrl,
            options,
            sentBefore,
        });
    }

    // This attempt is not sent. Only when no earlier attempt was sent is the
    // deferral free (`preempted`).
    async _deferPaced({
        gate,
        pacer,
        scopeKey,
        policy,
        encodedUrl,
        options,
        sentBefore,
    }) {
        const now = Date.now();
        const retryAt = await this._reserveRetry({
            pacer,
            scopeKey,
            policy,
            notBefore: new Date(now + gate.waitMs),
            waitMs: gate.waitMs,
        });
        const error = new RateLimitError({
            resource: encodedUrl,
            init: options,
            hint: { reason: 'burst', source: 'pacer' },
            waitMs: Math.max(0, retryAt.getTime() - now),
            module: this._telemetryModuleLabel(),
            scopeKey,
            now,
        });
        error.statusCode = 429;
        error.paced = true;
        if (sentBefore) {
            error.message = `${error.message} paced: retry not sent`;
        } else {
            error.preempted = true;
            error.message = `${error.message} paced: not sent`;
        }
        this._countPaced(gate, 'deferred');
        this._logPaced(gate, scopeKey, error);
        throw error;
    }

    // Low-cardinality labels only, never the scope key.
    _countPaced(gate, outcome) {
        if (outcome === 'sent' && !gate.shared && !gate.degraded) return;
        try {
            this.telemetry?.count?.('frigg.rate_limit.paced', 1, {
                module: this._telemetryModuleLabel(),
                outcome,
                admission: gate.degraded
                    ? 'degraded'
                    : gate.shared
                    ? 'shared'
                    : 'local',
            });
        } catch {
            // Telemetry never stops a request.
        }
    }

    async _observeRateLimit(response, url, sentAt) {
        if (this._isExemptFromPacing(url)) return;
        const scopeKey = this._pacingScopeKey();
        if (!scopeKey || !response?.headers) return;
        await getRateLimitPacer().observe({
            scopeKey,
            policy: this._rateLimitPolicy,
            headers: response.headers,
            status: response.status,
            sentAt,
        });
    }

    async _blockScope(untilMs, url) {
        if (this._isExemptFromPacing(url)) return;
        const scopeKey = this._pacingScopeKey();
        if (!scopeKey || !Number.isFinite(untilMs)) return;
        await getRateLimitPacer().block({
            scopeKey,
            policy: this._rateLimitPolicy,
            until: new Date(untilMs),
        });
    }

    async _spreadRetryWaitMs(waitMs) {
        const scopeKey = this._pacingScopeKey();
        if (!scopeKey) return waitMs;
        const now = Date.now();
        const retryAt = await this._reserveRetry({
            pacer: getRateLimitPacer(),
            scopeKey,
            policy: this._rateLimitPolicy,
            notBefore: new Date(now + waitMs),
            waitMs,
        });
        return Math.max(waitMs, retryAt.getTime() - now);
    }

    async _reserveRetry({ pacer, scopeKey, policy, notBefore, waitMs }) {
        const context = getContext();
        let slots;
        if (context && typeof context === 'object') {
            slots = retrySlotsByContext.get(context);
            if (!slots) {
                slots = new Map();
                retrySlotsByContext.set(context, slots);
            }
            const held = slots.get(scopeKey);
            if (held) {
                const at = await held.catch(() => undefined);
                const late = notBefore.getTime() - at?.getTime();
                if (late <= HELD_RETRY_SLACK_MS) {
                    return late > 0 ? notBefore : at;
                }
            }
        }
        const pending = pacer.reserveRetry({
            scopeKey,
            policy,
            notBefore,
            waitMs,
        });
        slots?.set(scopeKey, pending);
        return pending;
    }

    _logPaced(gate, scopeKey, error) {
        const logger = this.logger;
        logger.trace(error ? 'Request deferred by pacer' : 'Request paced', {
            eventName: `${logger.name}.${
                error ? 'rate_limit_deferred' : 'rate_limit_paced'
            }`,
            waitMs: gate.waitMs,
            reason: gate.reason,
            scopeKey,
            ...(error && { retryAt: error.retryAt?.toISOString() }),
        });
    }

    async _detectThrottle(response, status, attempt) {
        const policy = this._rateLimitPolicy;
        const canClassify =
            typeof policy?.classify === 'function' &&
            status >= 400 &&
            status !== 401;
        if (status !== 429 && !canClassify) return null;

        let responseBody;
        let body;
        if (canClassify) {
            ({ text: responseBody, json: body } =
                await this._readBodyForClassify(response));
        }

        const hint = resolveRateLimitHint(
            policy,
            { status, headers: response.headers, body },
            {
                attempt,
                backOff: this.backOff,
                now: Date.now(),
                onClassifyError: (error) =>
                    this._logClassifyFailed(status, error),
            }
        );
        return { throttled: Boolean(hint), hint, responseBody };
    }

    async _readBodyForClassify(response) {
        if (response.bodyUsed || typeof response.text !== 'function') {
            return {};
        }
        const text = await response.text();
        try {
            return { text, json: JSON.parse(text) };
        } catch {
            return { text };
        }
    }

    _logRateLimited({ status, hint, waitMs, attempt, waitedMs }) {
        const logger = this.logger;
        logger.trace('Rate limited', {
            eventName: `${logger.name}.rate_limited`,
            statusCode: status,
            waitMs,
            retryAt: new Date(Date.now() + waitMs).toISOString(),
            reason: hint.reason,
            hintSource: hint.source,
            attempt,
            waitedMs,
        });
    }

    _logClassifyFailed(status, error) {
        const logger = this.logger;
        logger.warn('Rate limit classifier failed', {
            eventName: `${logger.name}.rate_limit_classify_failed`,
            statusCode: status,
            error,
        });
    }

    _logRequestFailed(encodedUrl, options, status) {
        const logger = this.logger;
        if (!logger.isLevelEnabled('DEBUG')) return;
        logger.debug('Request failed', {
            eventName: `${logger.name}.request_failed`,
            method: (options.method || 'GET').toUpperCase(),
            url: redactUrl(encodedUrl),
            statusCode: status,
            headerNames: Object.keys(options.headers || {}),
        });
    }

    async _invalidateAuth(encodedUrl, options, response) {
        const fetchError = await FetchError.create({
            resource: encodedUrl,
            init: options,
            response,
        });
        await this.notify(this.DLGT_INVALID_AUTH, fetchError);
        return fetchError;
    }

    // node-fetch names its own error class FetchError too, and its message
    // holds the raw URL. Only our class passes through unwrapped.
    _wrapFetchLibraryError(err, encodedUrl, options) {
        if (!err || typeof err !== 'object' || err instanceof FetchError) {
            return err;
        }
        const isFetchLibraryError =
            err.name === 'FetchError' ||
            err.name === 'AbortError' ||
            typeof err.type === 'string';
        if (!isFetchLibraryError) return err;
        const wrapped = new FetchError({
            resource: encodedUrl,
            init: options,
            cause: sanitizedCause(err),
        });
        if (err.isTimeout) {
            wrapped.isTimeout = true;
            wrapped.timeoutMs = err.timeoutMs;
        }
        return wrapped;
    }

    _maybeFlagTimeoutDuringBodyRead(err, timeoutMs) {
        if (!err || typeof err !== 'object') return err;
        if (err.isTimeout) return err;
        const isAbort = err.name === 'AbortError' || err.type === 'aborted';
        if (!isAbort) return err;
        err.isTimeout = true;
        err.timeoutMs = timeoutMs;
        return err;
    }

    async _get(options) {
        const fetchOptions = {
            method: 'GET',
            credentials: 'include',
            headers: options.headers || {},
            query: options.query || {},
            returnFullRes: options.returnFullRes || false,
        };

        const res = await this._request(options.url, fetchOptions);
        return res;
    }

    async _post(options, stringify = true) {
        const fetchOptions = {
            method: 'POST',
            credentials: 'include',
            headers: options.headers || {},
            query: options.query || {},
            body: stringify ? JSON.stringify(options.body) : options.body,
            returnFullRes: options.returnFullRes || false,
        };
        const res = await this._request(options.url, fetchOptions);
        return res;
    }

    async _patch(options, stringify = true) {
        const fetchOptions = {
            method: 'PATCH',
            credentials: 'include',
            headers: options.headers || {},
            query: options.query || {},
            body: stringify ? JSON.stringify(options.body) : options.body,
            returnFullRes: options.returnFullRes || false,
        };
        const res = await this._request(options.url, fetchOptions);
        return res;
    }

    async _put(options, stringify = true) {
        const fetchOptions = {
            method: 'PUT',
            credentials: 'include',
            headers: options.headers || {},
            query: options.query || {},
            body: stringify ? JSON.stringify(options.body) : options.body,
            returnFullRes: options.returnFullRes || false,
        };
        const res = await this._request(options.url, fetchOptions);
        return res;
    }

    async _delete(options) {
        const fetchOptions = {
            method: 'DELETE',
            credentials: 'include',
            headers: options.headers || {},
            query: options.query || {},
            returnFullRes: options.returnFullRes || true,
        };
        return this._request(options.url, fetchOptions);
    }

    /**
     * Runs one refreshAuth() at a time. The first caller starts the refresh.
     * Callers that arrive during the refresh await the same promise. The
     * check-and-store step is synchronous. Thus two concurrent callers
     * cannot both start a refresh.
     *
     * @returns {Promise<boolean>} True if the refresh succeeded.
     */
    _refreshAuthOnce() {
        if (!this._inFlightRefresh) {
            // Keep .finally last. The stored promise must be the promise
            // that clears the slot. Then the slot is free before a waiter
            // resumes.
            this._inFlightRefresh = this._adoptOrRefresh().finally(() => {
                this._inFlightRefresh = null;
            });
        }
        return this._inFlightRefresh;
    }

    /**
     * Adopts a newer stored credential, or refreshes. Both steps run inside
     * the marker, because the marker must cover the whole time this instance
     * holds the slot. The adoption lives here, not in refreshAuth(), so a
     * module that overrides refreshAuth() still gets it.
     *
     * @returns {Promise<boolean>} True if the instance holds a usable token.
     */
    async _adoptOrRefresh() {
        const refreshSucceeded = await refreshContext.run(
            { requester: this },
            async () => {
                if (await this._adoptNewerCredential()) return true;
                return this.refreshAuth();
            }
        );
        if (refreshSucceeded) this._authGeneration++;
        return refreshSucceeded;
    }

    /**
     * Hook for requesters that hold a rotating stored credential. Return true
     * when the instance adopted a newer stored credential and needs no
     * refresh. A module backed by a vendor SDK overrides this, calls super,
     * and then copies the adopted tokens into its SDK client.
     *
     * @returns {Promise<boolean>} True if the instance adopted a newer
     *   credential.
     */
    async _adoptNewerCredential() {
        return false;
    }

    /**
     * Refreshes the token before a request when _isTokenExpiringSoon()
     * says so. A request with a token that expired would get a 401, and
     * then a refresh and a retry: one failed call each time.
     *
     * A failure here does not fail the request. The request goes out with
     * the current token, and the 401 path stays the fallback. After a
     * failure, no proactive refresh runs for PROACTIVE_REFRESH_COOLDOWN_MS.
     * After a refresh whose new token still expires inside the window (no
     * `expires_in`, or a lifetime shorter than the window), the proactive
     * refresh is off for this instance. Without that, every request would
     * refresh.
     * Concurrent callers share one refresh through _refreshAuthOnce().
     *
     * @param {string} url - The request URL. A call to the token endpoint
     *   itself never starts a proactive refresh.
     */
    async _refreshIfExpiringSoon(url) {
        if (this._isInsideRefreshFlow()) return;
        if (Date.now() < this._proactiveRefreshNotBefore) return;
        if (this._isTokenRequest(url)) return;
        if (!this._isTokenExpiringSoon()) return;

        const tokenBefore = this.access_token;
        let refreshed = false;
        try {
            refreshed = await this._refreshAuthOnce();
        } catch (error) {
            this.logger.warn(
                'Proactive token refresh failed, sending the request with the current token',
                {
                    eventName: `${this.logger.name}.proactive_refresh_failed`,
                    statusCode: error?.statusCode,
                    isRateLimited: Boolean(error?.isRateLimited),
                }
            );
        }
        if (refreshed) {
            if (this._isTokenExpiringSoon()) {
                // No expires_in, or a lifetime shorter than the window: the
                // new token always looks expiring, so a cooldown would only
                // space out a refresh on every request. Turn the proactive
                // refresh off for this instance. The 401 path stays.
                this.logger.warn(
                    'The refreshed token expires inside the proactive refresh window, proactive refresh is off for this instance',
                    {
                        eventName: `${this.logger.name}.proactive_refresh_window_too_long`,
                    }
                );
                this._proactiveRefreshNotBefore = Infinity;
            }
            return;
        }

        this._proactiveRefreshNotBefore =
            Date.now() + PROACTIVE_REFRESH_COOLDOWN_MS;
        // A failed refresh can clear the token in memory before the token
        // request. The old token can still be valid for a few minutes.
        if (!this.access_token && tokenBefore) {
            this.access_token = tokenBefore;
        }
    }

    /**
     * Refreshes the token now, through the same path as the refresh after a
     * 401: one refresh at a time per instance (concurrent requests share
     * it), inside the refresh marker (so the refresh's own requests never
     * start a proactive refresh), and the auth generation advances. For
     * scheduled refreshers, such as the built-in `refresh-oauth-tokens`
     * admin script. Call refreshAuth() directly only from inside a refresh.
     *
     * @returns {Promise<boolean>} True if the instance holds a usable token.
     */
    refreshAuthNow() {
        return this._refreshAuthOnce();
    }

    /**
     * True when a scheduled refresher may refresh this instance's token
     * ahead of expiry. Off by default, for the same reason as
     * _isTokenExpiringSoon(). OAuth2Requester turns it on with
     * `refreshBeforeExpiryMs`.
     *
     * @returns {boolean}
     */
    isProactiveRefreshEnabled() {
        return false;
    }

    /**
     * Hook for requesters that know when their token expires. Return true
     * to refresh before the next request. Off by default, because a
     * provider with single-use refresh tokens must not spend one on a token
     * that still works. OAuth2Requester turns it on with
     * `refreshBeforeExpiryMs`.
     *
     * @returns {boolean}
     */
    _isTokenExpiringSoon() {
        return false;
    }

    /**
     * Hook: true when the URL is this requester's token endpoint. A token
     * request (code exchange, client credentials) must not first refresh
     * the old token.
     *
     * @param {string} _url
     * @returns {boolean}
     */
    _isTokenRequest(_url) {
        return false;
    }

    /** Token calls and this instance's refresh are never paced. */
    _isExemptFromPacing(url) {
        return this._isInsideRefreshFlow() || this._isTokenRequest(url);
    }

    /** True while this instance runs its own refresh. */
    _isInsideRefreshFlow() {
        return refreshContext.getStore()?.requester === this;
    }

    async refreshAuth() {
        throw new Error('refreshAuth not yet defined in child of Requester');
    }
}

module.exports = { Requester };
