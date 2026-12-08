const { createHash, createHmac } = require('node:crypto');
const { BUILT_IN_PARSERS, headerValue } = require('./parsers');
const {
    RateLimitStateRepositoryMemory,
} = require('../../../rate-limit/repositories/rate-limit-state-repository-memory');
const {
    SLOTS_FULL,
} = require('../../../rate-limit/repositories/rate-limit-state-repository-interface');

// ADR-049 section 6: local pacing (2a) and shared state per scope key (2b).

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
const DEFAULT_MAX_SLOT_HORIZON_MS = 5_000;
// Longer windows get no call slots unless `sharedCalls: true`.
const MAX_CALL_WINDOW_MS = 60_000;
// Degraded rate while the shared store fails: limit / this.
const DEFAULT_DEGRADED_SHARE = 10;
// Longer limits (daily quotas) are left to the 429 path.
const DEFAULT_MAX_BLOCK_MS = 15 * 60 * 1000;
const DEFAULT_JITTER_MAX_MS = 5 * 60 * 1000;
const SHARED_FAILURE_PAUSE_MS = 5_000;
const MIN_SHARED_BLOCK_STEP_MS = 250;
// The SQS delay range.
const MAX_PACED_RETRY_MS = 900 * 1000;
const MAX_RELEASE_JITTER_MS = 1_000;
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
 * One-way id for a secret scope value, such as an API key: an HMAC keyed by
 * FRIGG_RATE_LIMIT_SCOPE_SECRET or AES_KEY, else a plain SHA-256.
 */
function hashRateLimitScope(value, { secret, env = process.env } = {}) {
    if (value === undefined || value === null || value === '') return undefined;
    const appSecret = secret || env[SCOPE_SECRET_ENV] || env.AES_KEY;
    const hash = appSecret
        ? createHmac('sha256', scopeHashKey(String(appSecret)))
        : createHash('sha256');
    return hash.update(String(value)).digest('hex').slice(0, 32);
}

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
 * Time per request of the shortest `RateLimit-Policy` quota:
 * q=10; w=1 gives 100 ms.
 */
function intervalFromPolicyHeader(headers) {
    return quotaFromPolicyHeader(headers)?.intervalMs;
}

// A learned quota is provider input: values out of range are ignored.
const MAX_LEARNED_QUOTA = 1_000_000;
const MAX_LEARNED_WINDOW_S = 24 * 60 * 60;
const MIN_LEARNED_INTERVAL_MS = 1;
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

function intervalFromWindows(policy) {
    const shortest = shortestWindow(policy);
    return shortest ? shortest.perMs / shortest.limit : undefined;
}

/** Calls allowed at once (GCRA tolerance), 1 to `limit`. */
function windowBurst(window) {
    const burst = window?.burst;
    if (!Number.isInteger(burst) || burst < 1) return 1;
    return Math.min(burst, window.limit);
}

// Holds `burst` tokens and refills so that no window of `perMs` gets more than
// `limit` calls.
class TokenBucket {
    constructor({ limit, perMs, ratePerMs, burst }, now) {
        this.capacity = windowBurst({ limit, burst });
        this.ratePerMs = ratePerMs ?? (limit - this.capacity + 1) / perMs;
        this.tokens = this.capacity;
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

    take() {
        this.tokens -= 1;
    }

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
     * `sharedStore` is a store or a factory; default: the RateLimitState table.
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
                // A 2xx ends only blocks set before its request was sent.
                localBlockSetAt: -Infinity,
                sharedBlockedUntil: 0,
                sharedBlockSetAt: -Infinity,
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
                } = require('../../../rate-limit/repositories/rate-limit-state-repository-factory');
                this._sharedStore = createRateLimitStateRepository();
            }
        } catch (error) {
            // Retry later: a cold start can fail its first connection.
            this._sharedStore = undefined;
            this._sharedPausedUntil = this.now() + SHARED_FAILURE_PAUSE_MS;
            this._reportFailure('create', error);
            return null;
        }
        return this._sharedStore;
    }

    // Bounded by a timeout; a failure pauses the store for this key only.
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
        } catch {}
        try {
            (this._telemetry ?? defaultTelemetry())?.count?.(
                FAILURE_METRIC,
                1,
                {
                    operation,
                }
            );
        } catch {}
    }

    _warn(message, error) {
        try {
            this.logger?.warn?.(message, {
                eventName: 'frigg.rate_limit.headers_failed',
                error,
            });
        } catch {}
    }

    async _sharedBlockedUntil(location, scope, policy, now) {
        const store = this._shared(policy, location.scopeKey);
        if (!store) return scope.sharedBlockedUntil;
        if (now - scope.sharedCheckedAt < sharedCacheMs(this.env)) {
            return scope.sharedBlockedUntil;
        }
        scope.sharedRead ??= this._storeCall('read', location.scopeKey, () =>
            store.read(location)
        )
            .then((row) => {
                if (row !== undefined) {
                    let until = Math.max(
                        0,
                        row?.blockedUntil?.getTime?.() ?? 0
                    );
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
     * Grants a call when the wait fits `budgetMs`; otherwise takes nothing.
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

    /** Shared GCRA call slots for `shared: true` with a short window. */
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
        if (intervalMs > maxSlotHorizonMs(this.env)) return null;
        return { intervalMs, toleranceMs };
    }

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
        // Take local tokens first, so a parallel acquire sees them gone.
        for (const bucket of local.buckets) bucket.take();
        const giveBack = () => {
            for (const bucket of local.buckets) bucket.give();
        };

        const paused = this._sharedPaused(scopeKey, now);
        const store = paused ? null : this._shared(policy, scopeKey);
        if (!store) {
            giveBack();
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
        // Spread callers that wait for the same block end.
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
     * Reads rate-limit headers of every response: `remaining` 0 blocks the key;
     * a 2xx with calls left ends local blocks older than `sentAt`.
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

            const parsers = (policy?.parsers ?? HEADER_PARSERS).filter((name) =>
                HEADER_PARSERS.includes(name)
            );
            for (const name of parsers) {
                const hint = BUILT_IN_PARSERS[name](headers, {
                    now,
                    resetDeltaUnit: policy?.resetDeltaUnit,
                    headerNames: policy?.headerNames,
                });
                if (!hint || !(hint.remaining >= 0)) continue;
                if (hint.remaining === 0 && hint.waitMs > 0) {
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

    // Shared blocks stay in the store; this process ignores the ended one.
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
     * Blocks the key until `until`, capped by FRIGG_RATE_LIMIT_MAX_BLOCK_MS.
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

    localBlockedUntil(scopeKey) {
        return this.scopes.get(scopeKey)?.localBlockedUntil ?? 0;
    }

    intervalMs({ scopeKey, policy }) {
        return (
            intervalFromWindows(policy) ??
            this.scopes.get(scopeKey)?.learnedIntervalMs
        );
    }

    /**
     * Retry time of a deferred message: the next slot of the key plus jitter,
     * so a backlog drains at the provider's rate. Slots exist only inside the
     * SQS delay range; outside it, or when full, the retry gets random jitter.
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

function getRateLimitPacer() {
    globalThis[PACER_KEY] ??= new RateLimitPacer();
    return globalThis[PACER_KEY];
}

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
