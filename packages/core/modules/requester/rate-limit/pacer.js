const { BUILT_IN_PARSERS, headerValue } = require('./parsers');
const {
    RateLimitStateRepositoryMemory,
} = require('./state/rate-limit-state-repository-memory');

// ADR-049 section 6: pacing. 2a is the in-process part (token buckets from
// `windows`, a block from the headers). 2b is the shared part: the block and
// the retry slots of one scope key, in the app database, for parallel workers.

const PACING_ENV = 'FRIGG_RATE_LIMIT_PACING';
const SHARED_CACHE_MS_ENV = 'FRIGG_RATE_LIMIT_SHARED_CACHE_MS';
const MAX_PACING_WAIT_MS_ENV = 'FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS';
const DEFAULT_SHARED_CACHE_MS = 1_000;
const DEFAULT_MAX_PACING_WAIT_MS = 2_000;
const SHARED_FAILURE_PAUSE_MS = 30_000;
// A block that moves by less than this is not written again to the store.
const MIN_SHARED_BLOCK_STEP_MS = 250;
// A retry without a known rate spreads over at least this time.
const MIN_RETRY_SPREAD_MS = 1_000;
const HEADER_PARSERS = ['ietf', 'resetHeaders'];
const MAX_SCOPES = 10_000;

const toNonNegativeInteger = (value) => {
    const number = Number(value);
    return Number.isInteger(number) && number >= 0 ? number : undefined;
};

function pacingEnabled(env = process.env) {
    const value = String(env[PACING_ENV] ?? '').toLowerCase();
    return !['off', 'false', '0', 'disabled'].includes(value);
}

function maxPacingWaitMs(env = process.env) {
    return (
        toNonNegativeInteger(env[MAX_PACING_WAIT_MS_ENV]) ??
        DEFAULT_MAX_PACING_WAIT_MS
    );
}

function sharedCacheMs(env = process.env) {
    return (
        toNonNegativeInteger(env[SHARED_CACHE_MS_ENV]) ??
        DEFAULT_SHARED_CACHE_MS
    );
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
 * The provider's quota from an IETF `RateLimit-Policy` header, as the time
 * one request uses: `w` seconds over `q` requests. With several policies the
 * slowest one wins. Example: `"per-second"; q=10; w=1` gives 100 ms.
 */
function intervalFromPolicyHeader(headers) {
    const raw = headerValue(headers, 'ratelimit-policy');
    if (raw === undefined) return undefined;
    let interval;
    for (const item of raw.split(',')) {
        const q = Number(/(?:^|;)\s*q\s*=\s*(\d+(?:\.\d+)?)/.exec(item)?.[1]);
        const w = Number(/(?:^|;)\s*w\s*=\s*(\d+(?:\.\d+)?)/.exec(item)?.[1]);
        if (q > 0 && w > 0) {
            const ms = (w * 1000) / q;
            interval = interval === undefined ? ms : Math.max(interval, ms);
        }
    }
    return interval;
}

class TokenBucket {
    constructor({ limit, perMs }, now) {
        this.capacity = limit;
        this.ratePerMs = limit / perMs;
        this.tokens = limit;
        this.updatedAt = now;
    }

    _refill(now) {
        const elapsed = Math.max(0, now - this.updatedAt);
        this.tokens = Math.min(
            this.capacity,
            this.tokens + elapsed * this.ratePerMs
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
}

class RateLimitPacer {
    /**
     * @param {Object} [options]
     * @param {Object} [options.localStore] in-process state (default: memory)
     * @param {Object|Function} [options.sharedStore] the shared store, or a
     *   factory that makes it on first use. Default: the app database.
     * @param {Function} [options.now]
     * @param {Function} [options.random]
     * @param {Object} [options.logger]
     * @param {Object} [options.env]
     */
    constructor({
        localStore = new RateLimitStateRepositoryMemory(),
        sharedStore,
        now = Date.now,
        random = Math.random,
        logger,
        env = process.env,
    } = {}) {
        this.localStore = localStore;
        this._sharedStoreOption = sharedStore;
        this._sharedStore = undefined;
        this.now = now;
        this.random = random;
        this.logger = logger;
        this.env = env;
        this.scopes = new Map();
        this._sharedPausedUntil = 0;
    }

    _scope(scopeKey) {
        let scope = this.scopes.get(scopeKey);
        if (!scope) {
            if (this.scopes.size >= MAX_SCOPES) {
                this.scopes.delete(this.scopes.keys().next().value);
            }
            scope = {
                buckets: new Map(),
                learnedIntervalMs: undefined,
                localBlockedUntil: 0,
                sharedBlockedUntil: 0,
                sharedCheckedAt: -Infinity,
                sharedRead: null,
                sharedWrittenUntil: 0,
            };
            this.scopes.set(scopeKey, scope);
        }
        return scope;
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

    _shared(policy) {
        if (policy?.shared !== true) return null;
        if (this.now() < this._sharedPausedUntil) return null;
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
            this._sharedStore = null;
            this._warn('Shared rate-limit state not available', error);
        }
        return this._sharedStore;
    }

    _sharedFailed(error) {
        this._sharedPausedUntil = this.now() + SHARED_FAILURE_PAUSE_MS;
        this._warn(
            'Shared rate-limit state failed; pacing goes on in process',
            error
        );
    }

    _warn(message, error) {
        try {
            this.logger?.warn?.(message, {
                eventName: 'frigg.rate_limit.shared_state_failed',
                error,
            });
        } catch {
            // Logging must never stop a request.
        }
    }

    async _sharedBlockedUntil(scopeKey, scope, policy, now) {
        const store = this._shared(policy);
        if (!store) return 0;
        if (now - scope.sharedCheckedAt < sharedCacheMs(this.env)) {
            return scope.sharedBlockedUntil;
        }
        // One read at a time for each key in this process.
        scope.sharedRead ??= store
            .read(scopeKey)
            .then((row) => {
                scope.sharedBlockedUntil = Math.max(
                    0,
                    row?.blockedUntil?.getTime?.() ?? 0
                );
            })
            .catch((error) => this._sharedFailed(error))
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
        const now = this.now();
        const scope = this._scope(scopeKey);
        const sharedUntil = await this._sharedBlockedUntil(
            scopeKey,
            scope,
            policy,
            now
        );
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
        return waitMs > 0
            ? { granted: true, waitMs, reason }
            : { granted: true, waitMs: 0 };
    }

    /**
     * Read the rate-limit headers of any response, a 2xx too. A `remaining`
     * of 0 blocks the key until the reset. A `RateLimit-Policy` quota sets
     * the spacing of retry slots when the module declares no window.
     */
    async observe({ scopeKey, policy, headers }) {
        try {
            const now = this.now();
            const scope = this._scope(scopeKey);
            const interval = intervalFromPolicyHeader(headers);
            if (interval !== undefined) scope.learnedIntervalMs = interval;

            const parsers = (policy?.parsers ?? HEADER_PARSERS).filter((name) =>
                HEADER_PARSERS.includes(name)
            );
            for (const name of parsers) {
                const hint = BUILT_IN_PARSERS[name](headers, {
                    now,
                    resetDeltaUnit: policy?.resetDeltaUnit,
                });
                if (!hint) continue;
                if (
                    Number.isFinite(hint.remaining) &&
                    hint.remaining <= 0 &&
                    hint.waitMs > 0
                ) {
                    await this.block({
                        scopeKey,
                        policy,
                        until: new Date(now + hint.waitMs),
                    });
                }
                return;
            }
        } catch (error) {
            this._warn('Rate-limit headers not read', error);
        }
    }

    /** No call on the key before `until`, in this process and, if shared, in all. */
    async block({ scopeKey, policy, until }) {
        const at = until?.getTime?.();
        if (!Number.isFinite(at)) return;
        const scope = this._scope(scopeKey);
        scope.localBlockedUntil = Math.max(scope.localBlockedUntil, at);

        const store = this._shared(policy);
        if (
            !store ||
            at - scope.sharedWrittenUntil < MIN_SHARED_BLOCK_STEP_MS
        ) {
            return;
        }
        scope.sharedWrittenUntil = at;
        scope.sharedBlockedUntil = Math.max(scope.sharedBlockedUntil, at);
        try {
            await store.block(scopeKey, new Date(at));
        } catch (error) {
            this._sharedFailed(error);
        }
    }

    /** The time one request uses, from `windows` or a learned header quota. */
    intervalMs({ scopeKey, policy }) {
        const fromWindows = bucketWindows(policy).map((w) => w.perMs / w.limit);
        if (fromWindows.length > 0) return Math.max(...fromWindows);
        return this.scopes.get(scopeKey)?.learnedIntervalMs;
    }

    /**
     * The time a deferred message comes back. With a known rate, each message
     * takes the next slot of the key (shared when the policy is shared) and a
     * random point inside it, so a backlog drains at the provider's rate.
     * Without one, full jitter over max(waitMs, 1 s) after `notBefore`.
     *
     * @returns {Promise<Date>}
     */
    async reserveRetry({ scopeKey, policy, notBefore, waitMs = 0 }) {
        const intervalMs = scopeKey
            ? this.intervalMs({ scopeKey, policy })
            : undefined;
        if (!intervalMs) {
            const spread = Math.max(waitMs, MIN_RETRY_SPREAD_MS);
            return new Date(
                notBefore.getTime() + Math.floor(this.random() * spread)
            );
        }

        let slot;
        const store = this._shared(policy);
        if (store) {
            try {
                slot = await store.reserveSlot(scopeKey, {
                    notBefore,
                    intervalMs,
                });
            } catch (error) {
                this._sharedFailed(error);
            }
        }
        slot ??= await this.localStore.reserveSlot(scopeKey, {
            notBefore,
            intervalMs,
        });
        return new Date(
            slot.getTime() + Math.floor(this.random() * intervalMs)
        );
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
    DEFAULT_MAX_PACING_WAIT_MS,
    DEFAULT_SHARED_CACHE_MS,
    MAX_PACING_WAIT_MS_ENV,
    PACING_ENV,
    RateLimitPacer,
    SHARED_CACHE_MS_ENV,
    TokenBucket,
    bucketWindows,
    getRateLimitPacer,
    intervalFromPolicyHeader,
    maxPacingWaitMs,
    pacingEnabled,
    setRateLimitPacer,
};
