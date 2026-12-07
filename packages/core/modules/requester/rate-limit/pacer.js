const { createHash, createHmac } = require('node:crypto');
const { headerValue, runParser } = require('./parsers');
const {
    RateLimitStateRepositoryMemory,
} = require('./state/rate-limit-state-repository-memory');
const { SLOTS_FULL } = require('./state/rate-limit-state-repository-interface');

// ADR-049 section 6: pacing. 2a is the in-process part (token buckets from
// `windows`, a block from the headers). 2b is the shared part: the block, the
// retry slots and the call slots of one scope key, in the RateLimitState
// table, for parallel workers.

const PACING_ENV = 'FRIGG_RATE_LIMIT_PACING';
const SHARED_CACHE_MS_ENV = 'FRIGG_RATE_LIMIT_SHARED_CACHE_MS';
const SHARED_TIMEOUT_MS_ENV = 'FRIGG_RATE_LIMIT_SHARED_TIMEOUT_MS';
const MAX_SLOT_HORIZON_MS_ENV = 'FRIGG_RATE_LIMIT_MAX_SLOT_HORIZON_MS';
const MAX_PACING_WAIT_MS_ENV = 'FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS';
const MAX_BLOCK_MS_ENV = 'FRIGG_RATE_LIMIT_MAX_BLOCK_MS';
const JITTER_MAX_MS_ENV = 'FRIGG_QUEUE_DEFERRAL_JITTER_MAX_MS';
const DEFAULT_SHARED_CACHE_MS = 1_000;
const DEFAULT_SHARED_TIMEOUT_MS = 1_000;
const DEFAULT_MAX_PACING_WAIT_MS = 5_000;
// The furthest ahead a call slot is booked, whatever the caller's budget (an
// HTTP handler or a script can wait much longer than a queue worker).
const DEFAULT_MAX_SLOT_HORIZON_MS = 5_000;
// Call slots are used for windows up to this long. A longer window (100 per
// minute, a daily quota) would space calls seconds apart; it keeps the
// in-process bucket and the 429 path, unless `sharedCalls: true`.
const MAX_CALL_WINDOW_MS = 60_000;
// While the shared store fails, each process runs at limit / this (or
// limit / maxConcurrency), not at the full rate: a database stall hits every
// worker at once.
const DEFAULT_DEGRADED_SHARE = 10;
// A block stops every call on a key. A longer limit (a daily quota) is left to
// the next call: its 429 defers that one message with the provider's time.
const DEFAULT_MAX_BLOCK_MS = 15 * 60 * 1000;
const DEFAULT_JITTER_MAX_MS = 5 * 60 * 1000;
const SHARED_FAILURE_PAUSE_MS = 5_000;
// A block that moves by less than this is not written again to the store.
const MIN_SHARED_BLOCK_STEP_MS = 250;
// The SQS delay range: a paced retry that can come back inside it stays in it.
const MAX_PACED_RETRY_MS = 900 * 1000;
// The most that one caller waits past the end of a block, at random.
const MAX_RELEASE_JITTER_MS = 1_000;
// A retry without a known rate spreads over at least this time.
const MIN_RETRY_SPREAD_MS = 1_000;
const HEADER_PARSERS = ['ietf', 'resetHeaders'];
const MAX_SCOPES = 10_000;
const FAILURE_METRIC = 'frigg.rate_limit.shared_state_failures';

const toNonNegativeInteger = (value) => {
    if (value === undefined || value === null || value === '') return undefined;
    const number = Number(value);
    return Number.isInteger(number) && number >= 0 ? number : undefined;
};

const readMs = (env, name, fallback) =>
    toNonNegativeInteger(env[name]) ?? fallback;

function pacingEnabled(env = process.env) {
    const value = String(env[PACING_ENV] ?? '').toLowerCase();
    return !['off', 'false', '0', 'disabled'].includes(value);
}

const maxPacingWaitMs = (env = process.env) =>
    readMs(env, MAX_PACING_WAIT_MS_ENV, DEFAULT_MAX_PACING_WAIT_MS);
const sharedCacheMs = (env = process.env) =>
    readMs(env, SHARED_CACHE_MS_ENV, DEFAULT_SHARED_CACHE_MS);
const sharedTimeoutMs = (env = process.env) =>
    readMs(env, SHARED_TIMEOUT_MS_ENV, DEFAULT_SHARED_TIMEOUT_MS);
const maxBlockMs = (env = process.env) =>
    readMs(env, MAX_BLOCK_MS_ENV, DEFAULT_MAX_BLOCK_MS);
const jitterMaxMs = (env = process.env) =>
    readMs(env, JITTER_MAX_MS_ENV, DEFAULT_JITTER_MAX_MS);
const maxSlotHorizonMs = (env = process.env) =>
    readMs(env, MAX_SLOT_HORIZON_MS_ENV, DEFAULT_MAX_SLOT_HORIZON_MS);

const SCOPE_SECRET_ENV = 'FRIGG_RATE_LIMIT_SCOPE_SECRET';
const SCOPE_HASH_LABEL = 'frigg.rate-limit-scope.v1';
const scopeHashKeys = new Map();

// The HMAC key for scope hashes: derived from the app secret, so the raw
// secret is never the key of two different uses.
function scopeHashKey(secret) {
    let key = scopeHashKeys.get(secret);
    if (!key) {
        key = createHmac('sha256', secret).update(SCOPE_HASH_LABEL).digest();
        if (scopeHashKeys.size >= 16) scopeHashKeys.clear();
        scopeHashKeys.set(secret, key);
    }
    return key;
}

/**
 * A stable, short, one-way id for a scope value that must not be stored or
 * logged, such as an API key. For a module whose provider counts per key:
 * `scope: (api) => hashRateLimitScope(api.api_key)`.
 *
 * It is an HMAC-SHA-256 with a key derived from an app secret:
 * `FRIGG_RATE_LIMIT_SCOPE_SECRET`, else `AES_KEY`. So a stored or logged id
 * cannot be checked against guessed values without the secret. Every worker
 * of the app must see the same secret; a new secret only starts new (empty)
 * state. With no secret it falls back to a plain SHA-256, which is safe only
 * for high-entropy values such as random API keys.
 *
 * @param {*} value
 * @param {{ secret?: string, env?: Object }} [options]
 */
function hashRateLimitScope(value, { secret, env = process.env } = {}) {
    if (value === undefined || value === null || value === '') return undefined;
    const appSecret = secret || env[SCOPE_SECRET_ENV] || env.AES_KEY;
    const hash = appSecret
        ? createHmac('sha256', scopeHashKey(String(appSecret)))
        : createHash('sha256');
    return hash.update(String(value)).digest('hex').slice(0, 32);
}

/** The windows of a policy that a token bucket can enforce. */
function bucketWindows(policy) {
    if (!Array.isArray(policy?.windows)) return [];
    return policy.windows.filter(
        (window) =>
            window &&
            Number.isFinite(window.limit) &&
            window.limit > 0 &&
            Number.isFinite(window.perMs) &&
            window.perMs > 0
    );
}

/**
 * The provider's burst quota from an IETF `RateLimit-Policy` header, as the
 * time one request uses: `w` seconds over `q` requests. With several policies
 * the shortest window wins: retry slots follow the burst rate, and a longer
 * quota shows up as `remaining: 0` and a block. Example:
 * `"per-second"; q=10; w=1` gives 100 ms.
 */
function intervalFromPolicyHeader(headers) {
    return quotaFromPolicyHeader(headers)?.intervalMs;
}

/**
 * The shortest quota of an IETF `RateLimit-Policy` header, as
 * `{ intervalMs, windowMs }`: the time one request uses and the window
 * length. The window length decides whether call slots apply, as for a
 * declared window.
 */
// Bounds of a learned RateLimit-Policy quota. A header is provider input: a
// value out of range is ignored, never trusted.
const MAX_LEARNED_QUOTA = 1_000_000;
const MAX_LEARNED_WINDOW_S = 24 * 60 * 60;
const MIN_LEARNED_INTERVAL_MS = 1;
// Retry slots further apart than the SQS delay range would never be used.
const MAX_LEARNED_INTERVAL_MS = 900_000;

function quotaFromPolicyHeader(headers) {
    const raw = headerValue(headers, 'ratelimit-policy');
    if (raw === undefined) return undefined;
    let best;
    for (const item of String(raw).split(',')) {
        const q = Number(/(?:^|;)\s*q\s*=\s*(\d+(?:\.\d+)?)/.exec(item)?.[1]);
        const w = Number(/(?:^|;)\s*w\s*=\s*(\d+(?:\.\d+)?)/.exec(item)?.[1]);
        const valid =
            Number.isFinite(q) &&
            Number.isFinite(w) &&
            q >= 1 &&
            q <= MAX_LEARNED_QUOTA &&
            w > 0 &&
            w <= MAX_LEARNED_WINDOW_S;
        if (valid && (best === undefined || w < best.w)) best = { q, w };
    }
    if (!best) return undefined;
    const intervalMs = Math.max(
        MIN_LEARNED_INTERVAL_MS,
        (best.w * 1000) / best.q
    );
    return {
        intervalMs:
            intervalMs <= MAX_LEARNED_INTERVAL_MS ? intervalMs : undefined,
        windowMs: best.w * 1000,
    };
}

function shortestWindow(policy) {
    const windows = bucketWindows(policy);
    if (windows.length === 0) return undefined;
    return windows.reduce((a, b) => (b.perMs < a.perMs ? b : a));
}

/** The interval of the window with the shortest period. */
function intervalFromWindows(policy) {
    const shortest = shortestWindow(policy);
    return shortest ? shortest.perMs / shortest.limit : undefined;
}

/** `burst` of a window: calls allowed at once (GCRA), 1 to `limit`. */
function windowBurst(window) {
    const burst = window?.burst;
    if (!Number.isInteger(burst) || burst < 1) return 1;
    return Math.min(burst, window.limit);
}

class TokenBucket {
    constructor({ limit, perMs, ratePerMs }, now) {
        this.capacity = limit;
        this.ratePerMs = ratePerMs ?? limit / perMs;
        this.tokens = limit;
        this.updatedAt = now;
    }

    _refill(now) {
        if (now <= this.updatedAt) return;
        this.tokens = Math.min(
            this.capacity,
            this.tokens + (now - this.updatedAt) * this.ratePerMs
        );
        this.updatedAt = now;
    }

    waitMs(now) {
        this._refill(now);
        return this.tokens >= 1
            ? 0
            : Math.ceil((1 - this.tokens) / this.ratePerMs);
    }

    // The token can be one in the future: the caller sleeps until it exists.
    take() {
        this.tokens -= 1;
    }

    // Give back a token that was taken but not used.
    give() {
        this.tokens += 1;
    }
}

class StoreTimeoutError extends Error {
    constructor(operation, ms) {
        super(`rate-limit store ${operation} took more than ${ms} ms`);
        this.name = 'StoreTimeoutError';
    }
}

function withTimeout(promise, ms, operation) {
    if (!(ms > 0)) return promise;
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(
            () => reject(new StoreTimeoutError(operation, ms)),
            ms
        );
        timer.unref?.();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function defaultLogger() {
    return require('../../../logs').getLogger('frigg.rate_limit');
}

function defaultTelemetry() {
    return require('../../../telemetry/telemetry-runtime').getTelemetry();
}

class RateLimitPacer {
    /**
     * @param {Object} [options]
     * @param {Object} [options.localStore] in-process state (default: memory)
     * @param {Object|Function} [options.sharedStore] the shared store, or a
     *   factory that makes it on first use. Default: the RateLimitState
     *   table in the app database.
     * @param {Function} [options.now]
     * @param {Function} [options.random]
     * @param {Object} [options.logger] default: the `frigg.rate_limit` logger
     * @param {Object} [options.telemetry] default: the process telemetry
     * @param {Object} [options.env]
     */
    constructor({
        localStore = new RateLimitStateRepositoryMemory(),
        sharedStore,
        now = Date.now,
        random = Math.random,
        logger,
        telemetry,
        env = process.env,
    } = {}) {
        this.localStore = localStore;
        this._sharedStoreOption = sharedStore;
        this._sharedStore = undefined;
        this.now = now;
        this.random = random;
        this._logger = logger;
        this._telemetry = telemetry;
        this.env = env;
        this.scopes = new Map();
        this._sharedPausedUntil = 0;
    }

    get logger() {
        this._logger ??= defaultLogger();
        return this._logger;
    }

    _scope(scopeKey) {
        let scope = this.scopes.get(scopeKey);
        if (!scope) {
            if (this.scopes.size >= MAX_SCOPES) this._evictOne();
            scope = {
                buckets: new Map(),
                degradedBuckets: new Map(),
                learnedIntervalMs: undefined,
                learnedWindowMs: undefined,
                localBlockedUntil: 0,
                // When each block was last moved later (epoch ms): a 2xx
                // ends only the blocks that are older than its request.
                localBlockSetAt: -Infinity,
                sharedBlockedUntil: 0,
                sharedBlockSetAt: -Infinity,
                // A store block that a 2xx already ended in this process.
                sharedEndedUntil: 0,
                sharedCheckedAt: -Infinity,
                sharedRead: null,
                sharedWrittenUntil: 0,
                sharedPausedUntil: 0,
            };
            this.scopes.set(scopeKey, scope);
        }
        return scope;
    }

    // Drop the oldest key that is not blocked now, else the oldest key.
    _evictOne() {
        const now = this.now();
        for (const [key, scope] of this.scopes) {
            if (
                scope.localBlockedUntil <= now &&
                scope.sharedBlockedUntil <= now
            ) {
                this.scopes.delete(key);
                return;
            }
        }
        this.scopes.delete(this.scopes.keys().next().value);
    }

    _buckets(scope, policy, now) {
        for (const window of bucketWindows(policy)) {
            const id = `${window.name ?? ''}:${window.limit}/${window.perMs}`;
            if (!scope.buckets.has(id)) {
                scope.buckets.set(id, new TokenBucket(window, now));
            }
        }
        return [...scope.buckets.values()];
    }

    // The store is paused for one key after a failure on it, and for all
    // keys only when it cannot be made.
    _sharedPaused(scopeKey, now = this.now()) {
        return (
            now < this._sharedPausedUntil ||
            now < (this.scopes.get(scopeKey)?.sharedPausedUntil ?? 0)
        );
    }

    _shared(policy, scopeKey) {
        if (policy?.shared !== true) return null;
        if (this._sharedPaused(scopeKey)) return null;
        if (this._sharedStore !== undefined) return this._sharedStore;
        try {
            const option = this._sharedStoreOption;
            if (typeof option === 'function') {
                this._sharedStore = option();
            } else if (option) {
                this._sharedStore = option;
            } else {
                const {
                    createRateLimitStateRepository,
                } = require('./state/rate-limit-state-repository-factory');
                this._sharedStore = createRateLimitStateRepository();
            }
        } catch (error) {
            // Try again after the pause: a cold start can fail on its first
            // database connection.
            this._sharedStore = undefined;
            this._sharedPausedUntil = this.now() + SHARED_FAILURE_PAUSE_MS;
            this._reportFailure('create', error);
            return null;
        }
        return this._sharedStore;
    }

    // Every store call is bounded: a slow database must not hold the API
    // call. A failure pauses the store for this key only: a slow or locked
    // row of one key does not send every other key to the degraded rate.
    _storeCall(operation, scopeKey, call) {
        return withTimeout(
            Promise.resolve().then(call),
            sharedTimeoutMs(this.env),
            operation
        ).catch((error) => {
            this._scope(scopeKey).sharedPausedUntil =
                this.now() + SHARED_FAILURE_PAUSE_MS;
            this._reportFailure(operation, error);
            return undefined;
        });
    }

    _reportFailure(operation, error) {
        try {
            this.logger?.warn?.(
                'Shared rate-limit state failed; pacing goes on in process',
                {
                    eventName: 'frigg.rate_limit.shared_state_failed',
                    operation,
                    pausedMs: SHARED_FAILURE_PAUSE_MS,
                    error,
                }
            );
        } catch {
            // Logging must never stop a request.
        }
        try {
            (this._telemetry ?? defaultTelemetry())?.count?.(
                FAILURE_METRIC,
                1,
                {
                    operation,
                }
            );
        } catch {
            // Telemetry must never stop a request.
        }
    }

    _warn(message, error) {
        try {
            this.logger?.warn?.(message, {
                eventName: 'frigg.rate_limit.headers_failed',
                error,
            });
        } catch {
            // Logging must never stop a request.
        }
    }

    async _sharedBlockedUntil(location, scope, policy, now) {
        const store = this._shared(policy, location.scopeKey);
        // A paused store still honours the last block it gave.
        if (!store) return scope.sharedBlockedUntil;
        if (now - scope.sharedCheckedAt < sharedCacheMs(this.env)) {
            return scope.sharedBlockedUntil;
        }
        // One read at a time for each key in this process.
        scope.sharedRead ??= this._storeCall('read', location.scopeKey, () =>
            store.read(location)
        )
            .then((row) => {
                if (row !== undefined) {
                    let until = Math.max(
                        0,
                        row?.blockedUntil?.getTime?.() ?? 0
                    );
                    // The store keeps a block until it ends; this process
                    // already saw a 2xx after it.
                    if (until <= scope.sharedEndedUntil) until = 0;
                    if (until > scope.sharedBlockedUntil) {
                        scope.sharedBlockSetAt = this.now();
                    }
                    scope.sharedBlockedUntil = until;
                }
            })
            .finally(() => {
                scope.sharedCheckedAt = this.now();
                scope.sharedRead = null;
            });
        await scope.sharedRead;
        return scope.sharedBlockedUntil;
    }

    /**
     * Ask to make one call on the key.
     *
     * When the wait fits `budgetMs`, the call is granted: the caller sleeps
     * `waitMs` and calls. Otherwise nothing is taken and the caller defers.
     *
     * @returns {Promise<{ granted: boolean, waitMs: number, reason?: string }>}
     */
    async acquire({ scopeKey, policy, budgetMs = 0 }) {
        const admission = this._callAdmission(scopeKey, policy);
        if (admission) {
            return this._acquireCallSlot({
                scopeKey,
                policy,
                budgetMs,
                admission,
            });
        }
        return this._acquireLocal({ scopeKey, policy, budgetMs });
    }

    /**
     * Shared call admission (ADR-049 section 6, amended 2026-12): with
     * `shared: true` and a short window, every call takes the next call slot
     * of the key in the shared store, so all workers together stay at the
     * rate. The slot interval is `perMs / limit` of the shortest window, and
     * `burst` (default 1) calls may go at once (GCRA tolerance).
     */
    _callAdmission(scopeKey, policy) {
        if (policy?.shared !== true || policy.sharedCalls === false) {
            return null;
        }
        const window = shortestWindow(policy);
        let intervalMs;
        let toleranceMs = 0;
        if (window) {
            if (
                window.perMs > MAX_CALL_WINDOW_MS &&
                policy.sharedCalls !== true
            ) {
                return null;
            }
            intervalMs = window.perMs / window.limit;
            toleranceMs = (windowBurst(window) - 1) * intervalMs;
        } else {
            // A learned quota follows the same rule as a declared window: a
            // long one (an hourly or daily quota) gets no call slots.
            const learned = this.scopes.get(scopeKey);
            if (
                learned?.learnedWindowMs > MAX_CALL_WINDOW_MS &&
                policy.sharedCalls !== true
            ) {
                return null;
            }
            intervalMs = learned?.learnedIntervalMs;
        }
        if (!(intervalMs > 0)) return null;
        // A slot further apart than the horizon would defer every call.
        if (intervalMs > maxSlotHorizonMs(this.env)) return null;
        return { intervalMs, toleranceMs };
    }

    // The in-process gates: the local block and the local token buckets.
    _localGate(scope, policy, now) {
        const blockWaitMs = Math.max(0, scope.localBlockedUntil - now);
        const buckets = this._buckets(scope, policy, now);
        const bucketWaitMs = Math.max(0, ...buckets.map((b) => b.waitMs(now)));
        return {
            buckets,
            blockWaitMs,
            waitMs: Math.max(blockWaitMs, bucketWaitMs),
            reason: blockWaitMs >= bucketWaitMs ? 'blocked' : 'window',
        };
    }

    async _acquireCallSlot({ scopeKey, policy, budgetMs, admission }) {
        const scope = this._scope(scopeKey);
        const now = this.now();
        const local = this._localGate(scope, policy, now);
        if (local.waitMs > budgetMs) {
            return {
                granted: false,
                waitMs: local.waitMs,
                reason: local.reason,
            };
        }
        // Take the local tokens before the store call: a parallel acquire on
        // this key must see them gone while this one waits for the store.
        for (const bucket of local.buckets) bucket.take();
        const giveBack = () => {
            for (const bucket of local.buckets) bucket.give();
        };

        const paused = this._sharedPaused(scopeKey, now);
        const store = paused ? null : this._shared(policy, scopeKey);
        if (!store) {
            giveBack();
            // No store at all (a custom factory gave none): pacing stays in
            // process, as before. A failing store: degraded rate.
            return paused || this._sharedStore === undefined
                ? this._acquireDegraded(scope, policy, now, budgetMs, local)
                : this._acquireLocal({ scopeKey, policy, budgetMs });
        }

        const horizonMs = Math.min(budgetMs, maxSlotHorizonMs(this.env));
        const result = await this._storeCall('reserveCallSlot', scopeKey, () =>
            store.reserveCallSlot(
                { scopeKey },
                { nowMs: now, horizonMs, ...admission }
            )
        );
        if (result === undefined) {
            giveBack();
            return this._acquireDegraded(
                scope,
                policy,
                this.now(),
                budgetMs,
                local
            );
        }
        if (result === null) {
            // A custom store that keeps no call slots: pacing stays in
            // process.
            giveBack();
            return this._acquireLocal({ scopeKey, policy, budgetMs });
        }
        const after = this.now();
        if (result.full) {
            giveBack();
            return {
                granted: false,
                waitMs: Math.max(local.waitMs, result.nextAtMs - after, 0),
                reason: 'window',
                shared: true,
            };
        }
        const slotWaitMs = Math.max(0, result.slotMs - after);
        const waitMs = Math.max(local.waitMs, slotWaitMs);
        return {
            granted: true,
            waitMs,
            ...(waitMs > 0 && {
                reason: slotWaitMs >= local.waitMs ? 'slot' : local.reason,
            }),
            shared: true,
        };
    }

    // The shared store fails: this process runs at a share of the rate, so
    // a database stall that hits every worker does not open the key.
    _acquireDegraded(scope, policy, now, budgetMs, local) {
        const share = policy?.maxConcurrency ?? DEFAULT_DEGRADED_SHARE;
        const buckets = bucketWindows(policy).map((window) => {
            const id = `${window.name ?? ''}:${window.limit}/${window.perMs}`;
            if (!scope.degradedBuckets.has(id)) {
                scope.degradedBuckets.set(
                    id,
                    new TokenBucket(
                        {
                            limit: Math.max(
                                1,
                                Math.floor(window.limit / share)
                            ),
                            perMs: window.perMs,
                            ratePerMs: window.limit / share / window.perMs,
                        },
                        now
                    )
                );
            }
            return scope.degradedBuckets.get(id);
        });
        const degradedWaitMs = Math.max(
            0,
            ...buckets.map((b) => b.waitMs(now))
        );
        const waitMs = Math.max(local.waitMs, degradedWaitMs);
        if (waitMs > budgetMs) {
            return { granted: false, waitMs, reason: 'window', degraded: true };
        }
        for (const bucket of [...local.buckets, ...buckets]) bucket.take();
        return {
            granted: true,
            waitMs,
            ...(waitMs > 0 && { reason: 'window' }),
            degraded: true,
        };
    }

    async _acquireLocal({ scopeKey, policy, budgetMs }) {
        const scope = this._scope(scopeKey);
        const sharedUntil = await this._sharedBlockedUntil(
            { scopeKey },
            scope,
            policy,
            this.now()
        );
        // The shared read can take time: measure after it.
        const now = this.now();
        const blockWaitMs = Math.max(
            0,
            scope.localBlockedUntil - now,
            sharedUntil - now
        );
        const buckets = this._buckets(scope, policy, now);
        const bucketWaitMs = Math.max(0, ...buckets.map((b) => b.waitMs(now)));
        const waitMs = Math.max(blockWaitMs, bucketWaitMs);
        const reason = blockWaitMs >= bucketWaitMs ? 'blocked' : 'window';

        if (waitMs > budgetMs) return { granted: false, waitMs, reason };
        for (const bucket of buckets) bucket.take();
        if (waitMs === 0) return { granted: true, waitMs: 0 };
        // Callers that wait for the end of a block do not all call at that
        // moment: each one adds a random part of the block (up to 1 s),
        // inside the budget, so the calls of many processes spread out.
        const jitterMs =
            reason === 'blocked'
                ? Math.floor(
                      this.random() *
                          Math.min(blockWaitMs, MAX_RELEASE_JITTER_MS)
                  )
                : 0;
        return {
            granted: true,
            waitMs: Math.max(waitMs, Math.min(waitMs + jitterMs, budgetMs)),
            reason,
        };
    }

    /**
     * Read the rate-limit headers of any response, a 2xx too. A `remaining`
     * of 0 blocks the key until the reset. A 2xx with calls remaining ends a
     * block that this process holds, if the block is older than the request
     * (`sentAt`, epoch ms): a slow 2xx does not end a block that a 429 set
     * while it was in flight. A `RateLimit-Policy` quota sets the spacing of
     * retry slots when the module declares no window.
     */
    async observe({ scopeKey, policy, headers, status, sentAt }) {
        try {
            const now = this.now();
            const scope = this._scope(scopeKey);
            const quota = quotaFromPolicyHeader(headers);
            if (quota !== undefined) {
                scope.learnedIntervalMs = quota.intervalMs;
                scope.learnedWindowMs = quota.windowMs;
            }

            // Retry-After says nothing about the calls that remain. A module's
            // own function parser reads its provider's headers.
            const parsers = (policy?.parsers ?? HEADER_PARSERS).filter(
                (parser) =>
                    typeof parser === 'function' ||
                    HEADER_PARSERS.includes(parser)
            );
            for (const parser of parsers) {
                const hint = runParser(parser, headers, {
                    now,
                    resetDeltaUnit: policy?.resetDeltaUnit,
                });
                if (!hint || !Number.isFinite(hint.remaining)) continue;
                if (hint.remaining <= 0 && hint.waitMs > 0) {
                    await this.block({
                        scopeKey,
                        policy,
                        until: new Date(now + hint.waitMs),
                    });
                } else if (
                    hint.remaining > 0 &&
                    status >= 200 &&
                    status < 300
                ) {
                    this._unblockLocal(scope, sentAt ?? Infinity);
                }
                return;
            }
        } catch (error) {
            this._warn('Rate-limit headers not read', error);
        }
    }

    // The provider accepted a call sent at `sentAt` and says calls remain.
    // That ends each block set before the call was sent (a block set in the
    // same millisecond stays). Without `sentAt`, it ends every block. A block set while
    // the call was in flight (another call got a 429) stays. A shared block
    // in the store stays too (it only moves later): this process ignores it
    // from now on, and other processes end it with their own 2xx.
    _unblockLocal(scope, sentAt) {
        if (scope.localBlockSetAt < sentAt) scope.localBlockedUntil = 0;
        if (scope.sharedBlockSetAt < sentAt) {
            scope.sharedEndedUntil = Math.max(
                scope.sharedEndedUntil,
                scope.sharedBlockedUntil
            );
            scope.sharedBlockedUntil = 0;
        }
    }

    /**
     * No call on the key before `until`, in this process and, if shared, in
     * all. A block is never longer than FRIGG_RATE_LIMIT_MAX_BLOCK_MS.
     */
    async block({ scopeKey, policy, until }) {
        const requested = until?.getTime?.();
        if (!Number.isFinite(requested)) return;
        const at = Math.min(requested, this.now() + maxBlockMs(this.env));
        const scope = this._scope(scopeKey);
        if (at > scope.localBlockedUntil) {
            scope.localBlockedUntil = at;
            scope.localBlockSetAt = this.now();
        }

        const store = this._shared(policy, scopeKey);
        if (
            !store ||
            at - scope.sharedWrittenUntil < MIN_SHARED_BLOCK_STEP_MS
        ) {
            return;
        }
        scope.sharedWrittenUntil = at;
        if (at > scope.sharedBlockedUntil) {
            scope.sharedBlockedUntil = at;
            scope.sharedBlockSetAt = this.now();
        }
        await this._storeCall('block', scopeKey, () =>
            store.block({ scopeKey }, new Date(at))
        );
    }

    /** The end of the block this process holds on the key (epoch ms). */
    localBlockedUntil(scopeKey) {
        return this.scopes.get(scopeKey)?.localBlockedUntil ?? 0;
    }

    /** The time one request uses, from `windows` or a learned header quota. */
    intervalMs({ scopeKey, policy }) {
        return (
            intervalFromWindows(policy) ??
            this.scopes.get(scopeKey)?.learnedIntervalMs
        );
    }

    /**
     * The time a deferred message comes back. With a known rate, each message
     * takes the next slot of the key (shared when the policy is shared) and a
     * random point inside it, so a backlog drains at the provider's rate.
     * Without one, a random point in [notBefore, notBefore + spread], where
     * spread is max(waitMs, 1 s), but never more than
     * FRIGG_QUEUE_DEFERRAL_JITTER_MAX_MS.
     *
     * Slots exist only inside the SQS delay range (900 s from now):
     * - A retry that cannot come back inside it (a long quota wait) takes no
     *   slot, so it never moves the sequence past the range. It comes back at
     *   a random point after notBefore, like a retry without a known rate.
     * - When every slot up to the end of the range is taken, the message
     *   takes no slot and comes back at a random point in the rest of the
     *   range. The sequence moves back inside the range as time passes.
     * So a burst backlog stays in the delay tier, never spends receives, and
     * never writes a user message. Slots go in arrival order and are never
     * given back, so under a long overload a message that is paced again
     * waits behind newer ones; the deferral caps bound that wait.
     *
     * @returns {Promise<Date>}
     */
    async reserveRetry({ scopeKey, policy, notBefore, waitMs = 0 }) {
        const nb = notBefore.getTime();
        const delayEnd = this.now() + MAX_PACED_RETRY_MS;
        const intervalMs = scopeKey
            ? this.intervalMs({ scopeKey, policy })
            : undefined;
        if (!intervalMs || nb > delayEnd) {
            let spread = Math.min(
                Math.max(waitMs, MIN_RETRY_SPREAD_MS),
                jitterMaxMs(this.env)
            );
            if (nb <= delayEnd) spread = Math.min(spread, delayEnd - nb);
            return new Date(nb + Math.floor(this.random() * spread));
        }

        const options = { notBefore, intervalMs, notAfter: new Date(delayEnd) };
        let slot;
        const store = this._shared(policy, scopeKey);
        if (store) {
            slot = await this._storeCall('reserveSlot', scopeKey, () =>
                store.reserveSlot({ scopeKey }, options)
            );
        }
        slot ??= await this.localStore.reserveSlot({ scopeKey }, options);
        if (slot === SLOTS_FULL) {
            return new Date(nb + Math.floor(this.random() * (delayEnd - nb)));
        }
        const at = slot.getTime() + Math.floor(this.random() * intervalMs);
        return new Date(Math.min(at, delayEnd));
    }
}

const PACER_KEY = Symbol.for('@friggframework/core.rate-limit-pacer');

/** The pacer of this process. Every requester shares it. */
function getRateLimitPacer() {
    globalThis[PACER_KEY] ??= new RateLimitPacer();
    return globalThis[PACER_KEY];
}

/** Replace the pacer of this process, for example with a custom store. */
function setRateLimitPacer(pacer) {
    globalThis[PACER_KEY] = pacer ?? undefined;
}

module.exports = {
    DEFAULT_MAX_BLOCK_MS,
    DEFAULT_MAX_PACING_WAIT_MS,
    DEFAULT_MAX_SLOT_HORIZON_MS,
    DEFAULT_SHARED_CACHE_MS,
    DEFAULT_SHARED_TIMEOUT_MS,
    MAX_BLOCK_MS_ENV,
    MAX_PACING_WAIT_MS_ENV,
    MAX_SLOT_HORIZON_MS_ENV,
    PACING_ENV,
    RateLimitPacer,
    SCOPE_SECRET_ENV,
    SHARED_CACHE_MS_ENV,
    SHARED_TIMEOUT_MS_ENV,
    TokenBucket,
    bucketWindows,
    getRateLimitPacer,
    hashRateLimitScope,
    intervalFromPolicyHeader,
    maxPacingWaitMs,
    pacingEnabled,
    setRateLimitPacer,
};
