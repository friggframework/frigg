const {
    BUILT_IN_PARSERS,
    definedOnly,
    hintFromRetryAt,
    hintFromWait,
} = require('./parsers');

const DEFAULT_PARSERS = ['retryAfter', 'resetHeaders', 'ietf'];
const RESET_DELTA_UNITS = ['s', 'ms'];
const MIN_HINTED_WAIT_MS = 1_000;
const JITTER_MAX_MS = 1_000;
const JITTER_RATIO = 0.1;

const REASONS = new Set([
    'burst',
    'daily',
    'monthly',
    'concurrency',
    'unknown',
]);
const CLASSIFY_SOURCES = new Set(['header', 'body', 'static']);
const SCOPES = new Set(['credential', 'entity', 'app']);

const normalizedPolicies = new WeakSet();
const policiesByClass = new WeakMap();

const isObject = (value) => value !== null && typeof value === 'object';
const isThenable = (value) => typeof value?.then === 'function';

function isPlainObject(value) {
    if (!isObject(value) || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function readParsers(raw, owner) {
    if (!Array.isArray(raw.parsers)) return [...DEFAULT_PARSERS];
    for (const name of raw.parsers) {
        if (!Object.hasOwn(BUILT_IN_PARSERS, name)) {
            throw new TypeError(
                `${owner}.rateLimit.parsers: unknown parser "${String(
                    name
                )}"; known: ${Object.keys(BUILT_IN_PARSERS).join(', ')}`
            );
        }
    }
    return [...raw.parsers];
}

const HEADER_NAME_KEYS = ['remaining', 'reset', 'resetAfter', 'window'];

// A provider's own rate-limit header names, for the resetHeaders parser.
function readHeaderNames(raw, owner) {
    if (raw.headerNames === undefined) return undefined;
    const fail = (message) => {
        throw new TypeError(`${owner}.rateLimit.headerNames: ${message}`);
    };
    if (!isPlainObject(raw.headerNames)) fail('must be an object');
    const names = {};
    for (const [key, value] of Object.entries(raw.headerNames)) {
        if (!HEADER_NAME_KEYS.includes(key)) {
            fail(`unknown key "${key}"; known: ${HEADER_NAME_KEYS.join(', ')}`);
        }
        const list = Array.isArray(value) ? value : [value];
        if (!list.every((name) => typeof name === 'string' && name.trim())) {
            fail(`"${key}" must be a header name or a list of them`);
        }
        names[key] = list.map((name) => name.trim());
    }
    return names;
}

function readResetDeltaUnit(raw, owner) {
    const unit = raw.resetDeltaUnit;
    if (unit === undefined || RESET_DELTA_UNITS.includes(unit)) return unit;
    throw new TypeError(
        `${owner}.rateLimit.resetDeltaUnit: unknown unit "${String(
            unit
        )}"; known: ${RESET_DELTA_UNITS.join(', ')}`
    );
}

function normalizePolicy(raw, owner) {
    if (!isPlainObject(raw)) return undefined;

    const policy = {
        scope:
            SCOPES.has(raw.scope) || typeof raw.scope === 'function'
                ? raw.scope
                : 'entity',
        parsers: readParsers(raw, owner),
    };
    if (typeof raw.classify === 'function') {
        policy.classify = (signal) => raw.classify(signal);
    }
    const resetDeltaUnit = readResetDeltaUnit(raw, owner);
    if (resetDeltaUnit) policy.resetDeltaUnit = resetDeltaUnit;
    const headerNames = readHeaderNames(raw, owner);
    if (headerNames) policy.headerNames = headerNames;
    if (Number.isFinite(raw.minRetryAfterMs) && raw.minRetryAfterMs >= 0) {
        policy.minRetryAfterMs = raw.minRetryAfterMs;
    }
    if (Number.isInteger(raw.maxConcurrency) && raw.maxConcurrency > 0) {
        policy.maxConcurrency = raw.maxConcurrency;
    }
    if (Array.isArray(raw.windows)) policy.windows = raw.windows;
    // Pacing (ADR-049 section 6) is on for every module that declares a
    // policy. `pacing: false` turns it off. `shared: true` keeps the block
    // and the retry slots in the app database, for parallel workers.
    if (raw.pacing === false) policy.pacing = false;
    if (raw.shared === true) policy.shared = true;
    // With `shared: true`, every call takes a shared call slot when the
    // shortest window is short (see the pacer). `sharedCalls: false` keeps
    // only the shared block and retry slots; `true` forces call slots for a
    // longer window too.
    if (typeof raw.sharedCalls === 'boolean') {
        policy.sharedCalls = raw.sharedCalls;
    }
    if (isPlainObject(raw.userHints)) policy.userHints = raw.userHints;

    normalizedPolicies.add(policy);
    return policy;
}

function readRateLimitPolicy(ctor) {
    if (typeof ctor !== 'function') return undefined;
    if (policiesByClass.has(ctor)) return policiesByClass.get(ctor);
    const policy = normalizePolicy(ctor.rateLimit, ctor.name || 'Requester');
    policiesByClass.set(ctor, policy);
    return policy;
}

function asPolicy(value) {
    if (!isObject(value)) return undefined;
    if (normalizedPolicies.has(value)) return value;
    return normalizePolicy(value, 'policy');
}

function computeScopeKey(policy, requester) {
    const label = requester?._telemetryModuleLabel?.() ?? 'unknown';
    const scope = policy?.scope ?? 'entity';
    const delegate = requester?.delegate;

    if (scope === 'app') return `${label}:app`;
    if (scope === 'entity') {
        const id = delegate?.entity?.id;
        return id === undefined || id === null
            ? undefined
            : `${label}:entity:${id}`;
    }
    if (scope === 'credential') {
        const credential = delegate?.credential;
        const id =
            credential?.id ??
            (typeof credential === 'string' ? credential : undefined);
        return id === undefined || id === null
            ? undefined
            : `${label}:credential:${id}`;
    }
    if (typeof scope === 'function') {
        try {
            const value = scope(requester);
            return typeof value === 'string' || Number.isFinite(value)
                ? `${label}:custom:${value}`
                : undefined;
        } catch {
            return undefined;
        }
    }
    return undefined;
}

function toDate(value) {
    if (value === undefined || value === null) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

function normalizeClassified(raw, now) {
    if (!isObject(raw)) return null;
    const retryAt = toDate(raw.retryAt);
    if (!REASONS.has(raw.reason) && !Number.isFinite(raw.waitMs) && !retryAt) {
        return null;
    }

    const extra = {
        reason: REASONS.has(raw.reason) ? raw.reason : 'unknown',
        policy: typeof raw.policy === 'string' ? raw.policy : undefined,
        remaining: Number.isFinite(raw.remaining) ? raw.remaining : undefined,
        source: CLASSIFY_SOURCES.has(raw.source) ? raw.source : 'body',
    };

    let hint = retryAt ? hintFromRetryAt(retryAt, now, extra) : null;
    if (!hint && Number.isFinite(raw.waitMs)) {
        hint = hintFromWait(raw.waitMs, now, extra);
    }
    return {
        reason: extra.reason,
        policy: extra.policy,
        remaining: extra.remaining,
        hint,
    };
}

function runClassify(policy, signal, now, onClassifyError) {
    if (typeof policy?.classify !== 'function') return null;
    let raw;
    try {
        raw = policy.classify({
            status: signal.status,
            headers: signal.headers,
            body: signal.body,
        });
        if (isThenable(raw)) {
            Promise.resolve(raw).catch(() => {});
            throw new TypeError(
                'classify() must return a hint or null, not a Promise'
            );
        }
    } catch (error) {
        if (!onClassifyError) throw error;
        onClassifyError(error);
        return null;
    }
    return normalizeClassified(raw, now);
}

function parsedHint(policy, headers, now) {
    for (const name of policy?.parsers ?? DEFAULT_PARSERS) {
        const hint = BUILT_IN_PARSERS[name](headers, {
            now,
            resetDeltaUnit: policy?.resetDeltaUnit,
            headerNames: policy?.headerNames,
        });
        if (hint) return hint;
    }
    return null;
}

function staticHint(policy, reason, now) {
    const window = policy?.windows?.find(
        (candidate) =>
            candidate &&
            candidate.name === reason &&
            Number.isFinite(candidate.perMs) &&
            candidate.perMs > 0
    );
    const waitMs = Math.max(window?.perMs ?? 0, policy?.minRetryAfterMs ?? 0);
    return waitMs > 0 ? hintFromWait(waitMs, now, { source: 'static' }) : null;
}

/**
 * How long a throttle blocks the whole scope key: the provider's time only.
 * A parsed or classified hint gives it directly. A static hint is
 * `max(window.perMs, minRetryAfterMs)`; only the named window is the
 * provider's, so `minRetryAfterMs` delays the one message, not the key.
 * Returns 0 when the provider gave no time.
 */
function scopeBlockMs(hint, policy) {
    if (!hint || !Number.isFinite(hint.waitMs)) return 0;
    if (hint.source !== 'static') return Math.max(0, hint.waitMs);
    const window = policy?.windows?.find(
        (candidate) =>
            candidate &&
            candidate.name === hint.reason &&
            Number.isFinite(candidate.perMs) &&
            candidate.perMs > 0
    );
    return window?.perMs ?? 0;
}

function withClassified(hint, classified) {
    return {
        ...hint,
        reason: classified?.reason ?? 'unknown',
        ...definedOnly({
            policy: classified?.policy ?? hint.policy,
            remaining: classified?.remaining ?? hint.remaining,
        }),
    };
}

function resolveCandidates(policy, signal, { now, onClassifyError }) {
    const classified = runClassify(policy, signal, now, onClassifyError);
    if (signal.status !== 429 && !classified) return { hint: null, classified };
    if (classified?.hint) return { hint: classified.hint, classified };

    const parsed = parsedHint(policy, signal.headers, now);
    if (parsed) return { hint: withClassified(parsed, classified), classified };

    const fromPolicy = staticHint(policy, classified?.reason, now);
    if (fromPolicy) {
        return { hint: withClassified(fromPolicy, classified), classified };
    }
    return { hint: null, classified };
}

function classifyRateLimit(policy, signal, options = {}) {
    const { now = Date.now(), onClassifyError } = options;
    return resolveCandidates(asPolicy(policy), signal, { now, onClassifyError })
        .hint;
}

function resolveRateLimitHint(policy, signal, options = {}) {
    const {
        attempt = 0,
        backOff = [],
        now = Date.now(),
        onClassifyError,
    } = options;
    const { hint, classified } = resolveCandidates(asPolicy(policy), signal, {
        now,
        onClassifyError,
    });
    if (hint) return hint;
    if (signal.status !== 429 && !classified) return null;
    if (signal.status !== 429) {
        return {
            reason: classified.reason,
            ...definedOnly({
                policy: classified.policy,
                remaining: classified.remaining,
            }),
        };
    }

    const waitMs =
        attempt < backOff.length ? Number(backOff[attempt]) * 1000 || 0 : 0;
    return {
        waitMs,
        retryAt: new Date(now + waitMs),
        reason: classified?.reason ?? 'unknown',
        ...definedOnly({
            policy: classified?.policy,
            remaining: classified?.remaining,
        }),
        source: 'backoff',
    };
}

function computeWaitMs({ hint, policy, budgetMs, random = Math.random }) {
    const base = Math.max(
        hint.waitMs,
        policy?.minRetryAfterMs ?? 0,
        MIN_HINTED_WAIT_MS
    );
    if (base > budgetMs) return { waitMs: base, fits: false };

    const jitter = Math.floor(
        random() * Math.min(JITTER_MAX_MS, base * JITTER_RATIO)
    );
    return { waitMs: Math.min(base + jitter, budgetMs), fits: true };
}

function inProcessBudgetMs({
    maxInProcessWaitMs,
    requestTimeoutMs,
    remainingMs = Infinity,
    waitedMs = 0,
} = {}) {
    const halfLeftMs = remainingMs / 2;
    const sleepableMs =
        requestTimeoutMs > 0
            ? Math.max(remainingMs - requestTimeoutMs, halfLeftMs)
            : halfLeftMs;
    return Math.max(0, Math.min(maxInProcessWaitMs - waitedMs, sleepableMs));
}

module.exports = {
    scopeBlockMs,
    DEFAULT_PARSERS,
    JITTER_MAX_MS,
    MIN_HINTED_WAIT_MS,
    classifyRateLimit,
    computeScopeKey,
    computeWaitMs,
    inProcessBudgetMs,
    readRateLimitPolicy,
    resolveRateLimitHint,
};
