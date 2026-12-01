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
const { getLoggerScope } = require('../../logs/context');
const {
    computeScopeKey,
    computeWaitMs,
    inProcessBudgetMs,
    readRateLimitPolicy,
    resolveRateLimitHint,
} = require('./rate-limit');

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

function sanitizedCause(err) {
    const surrogate = toSanitizedSurrogate(err);
    for (const key of ['errno', 'type']) {
        if (typeof err?.[key] === 'string') surrogate[key] = err[key];
    }
    return surrogate;
}
const MAX_AUTH_RETRIES = 3;

const MAX_HINTED_RETRIES = 10;

const refreshContext = new AsyncLocalStorage();

class Requester extends Delegate {
    constructor(params) {
        super(params);
        this.backOff = get(params, 'backOff', [1, 3, 10, 30, 60, 180]);
        this._rateLimitPolicy = readRateLimitPolicy(this.constructor);
        this._random = params?.random ?? Math.random;
        this.isRefreshable = false;
        this.refreshCount = 0;
        this.authGraceRetryCount = 0;
        this._inFlightRefresh = null;
        this._authGeneration = 0;
        this.DLGT_INVALID_AUTH = 'INVALID_AUTH';
        this.delegateTypes.push(this.DLGT_INVALID_AUTH);
        this.agent = get(params, 'agent', null);

        const instanceTimeout = params?.requestTimeoutMs;
        this.requestTimeoutMs =
            instanceTimeout !== undefined && instanceTimeout !== null
                ? instanceTimeout
                : this.constructor.requestTimeoutMs ??
                  DEFAULT_REQUEST_TIMEOUT_MS;

        this.fetch = get(params, 'fetch', fetch);

        this.telemetry = (params && params.telemetry) || getTelemetry();

        this._logger = params?.logger ?? null;
    }

    get logger() {
        return this._logger ?? getLogger(`module.${this._telemetryModuleLabel()}`);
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
                    'url.path': safeUrl,
                    ...(requestId !== undefined && { requestId }),
                    ...(messageId !== undefined && { messageId }),
                });
            }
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
                const status = code ? String(code) : 'error';
                if (span && typeof span.setAttribute === 'function' && code) {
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

        options.headers = await this.addAuthHeaders(options.headers);

        const authGenerationAtDispatch = this._authGeneration;

        if (this.agent) options.agent = this.agent;

        const timeoutMs = this.requestTimeoutMs;
        const controller = timeoutMs > 0 ? new AbortController() : null;
        const timeoutHandle = controller
            ? setTimeout(() => controller.abort(), timeoutMs)
            : null;
        const fetchOptions = controller
            ? { ...options, signal: controller.signal }
            : options;

        let timerCleared = false;
        const clearRequestTimer = () => {
            if (!timerCleared && timeoutHandle) {
                clearTimeout(timeoutHandle);
                timerCleared = true;
            }
        };

        try {
            let response;
            try {
                response = await this.fetch(encodedUrl, fetchOptions);
            } catch (e) {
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
                    fetchError.isTimeout = true;
                    fetchError.timeoutMs = timeoutMs;
                }
                throw fetchError;
            }

            const { status } = response;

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

            if (
                (throttle?.throttled || status >= 500) &&
                attempt < this.backOff.length
            ) {
                clearRequestTimer();
                const delay = this.backOff[attempt] * 1000;
                await new Promise((resolve) => setTimeout(resolve, delay));
                return this._rawRequest(url, options, attempt + 1, hinted);
            }

            if (status === 401) {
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
                    clearRequestTimer();
                    return this._rawRequest(url, options, attempt + 1, hinted);
                }

                if (!this.isRefreshable) {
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

            if (status >= 400) {
                this._logRequestFailed(encodedUrl, options, status);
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

            this.refreshCount = 0;
            this.authGraceRetryCount = 0;

            return options.returnFullRes
                ? response
                : await this.parsedBody(response);
        } catch (e) {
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
        const budgetMs = mayWait
            ? inProcessBudgetMs({
                  maxInProcessWaitMs: invocationMaxInProcessWaitMs(),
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
        const rateLimitError = await RateLimitError.create({
            resource: encodedUrl,
            init: options,
            response,
            responseBody: throttle.responseBody,
            hint,
            waitMs,
            module: this._telemetryModuleLabel(),
            scopeKey: computeScopeKey(this._rateLimitPolicy, this),
        });
        throw this._maybeFlagTimeoutDuringBodyRead(rateLimitError, timeoutMs);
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

    /** True while this instance runs its own refresh. */
    _isInsideRefreshFlow() {
        return refreshContext.getStore()?.requester === this;
    }

    async refreshAuth() {
        throw new Error('refreshAuth not yet defined in child of Requester');
    }
}

module.exports = { Requester };
