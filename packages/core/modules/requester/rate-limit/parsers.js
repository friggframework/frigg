const MAX_HINT_WAIT_MS = 366 * 24 * 60 * 60 * 1000;

const SECONDS_PATTERN = /^\d+(?:\.\d+)?$/;
const HAS_LETTER = /[A-Za-z]/;
const EPOCH_SECONDS_MIN = 1e9;
const EPOCH_MILLISECONDS_MIN = 1e12;

const RESET_HEADERS = [
    'x-ratelimit-reset',
    'ratelimit-reset',
    'x-rate-limit-reset',
];
const REMAINING_HEADERS = [
    'x-ratelimit-remaining',
    'ratelimit-remaining',
    'x-rate-limit-remaining',
];

const isMissing = (value) => value === undefined || value === null;

function readEntries(headers, wanted) {
    for (const entry of headers) {
        if (Array.isArray(entry) && String(entry[0]).toLowerCase() === wanted) {
            return entry[1];
        }
    }
    return undefined;
}

function readKeys(headers, wanted) {
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === wanted) return headers[key];
    }
    return undefined;
}

function headerValue(headers, name) {
    if (!headers || typeof headers !== 'object') return undefined;
    const wanted = name.toLowerCase();
    const hasGet = typeof headers.get === 'function';

    let value;
    if (hasGet) {
        value = headers.get(name);
        if (isMissing(value)) value = headers.get(wanted);
    }
    if (isMissing(value) && typeof headers[Symbol.iterator] === 'function') {
        value = readEntries(headers, wanted);
    }
    if (isMissing(value) && !hasGet && !Array.isArray(headers)) {
        value = readKeys(headers, wanted);
    }
    if (Array.isArray(value)) value = value[0];
    if (isMissing(value)) return undefined;

    const text = String(value).trim();
    return text === '' ? undefined : text;
}

function definedOnly(fields) {
    const result = {};
    for (const [key, value] of Object.entries(fields)) {
        if (value !== undefined) result[key] = value;
    }
    return result;
}

function hintFromWait(waitMs, now, { source = 'header', ...extra } = {}) {
    if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > MAX_HINT_WAIT_MS) {
        return null;
    }
    return {
        waitMs,
        retryAt: new Date(now + waitMs),
        ...definedOnly(extra),
        source,
    };
}

function hintFromRetryAt(retryAt, now, { source = 'header', ...extra } = {}) {
    const at = retryAt instanceof Date ? retryAt.getTime() : Number.NaN;
    if (Number.isNaN(at)) return null;
    const waitMs = Math.max(0, at - now);
    if (waitMs > MAX_HINT_WAIT_MS) return null;
    return { waitMs, retryAt: new Date(at), ...definedOnly(extra), source };
}

function parseDate(text) {
    if (!HAS_LETTER.test(text)) return null;
    const at = Date.parse(text);
    return Number.isNaN(at) ? null : new Date(at);
}

function parseRetryAfter(value, { now = Date.now() } = {}) {
    if (isMissing(value)) return null;
    const text = String(value).trim();
    if (text === '') return null;
    if (SECONDS_PATTERN.test(text))
        return hintFromWait(Number(text) * 1000, now);
    const date = parseDate(text);
    return date ? hintFromRetryAt(date, now) : null;
}

function numberOrUndefined(text) {
    if (text === undefined) return undefined;
    const number = Number(text);
    return Number.isFinite(number) ? number : undefined;
}

function firstHeader(headers, names) {
    for (const name of names) {
        const value = headerValue(headers, name);
        if (value !== undefined) return value;
    }
    return undefined;
}

function parseResetValue(text, now, deltaToMs, extra) {
    if (SECONDS_PATTERN.test(text)) {
        const number = Number(text);
        if (number >= EPOCH_MILLISECONDS_MIN) {
            return hintFromRetryAt(new Date(number), now, extra);
        }
        if (number >= EPOCH_SECONDS_MIN) {
            return hintFromRetryAt(new Date(number * 1000), now, extra);
        }
        return hintFromWait(number * deltaToMs, now, extra);
    }
    const date = parseDate(text);
    return date ? hintFromRetryAt(date, now, extra) : null;
}

function parseResetHeaders(
    headers,
    { now = Date.now(), resetDeltaUnit = 's' } = {}
) {
    const remaining = numberOrUndefined(
        firstHeader(headers, REMAINING_HEADERS)
    );
    const extra = { remaining };
    const deltaToMs = resetDeltaUnit === 'ms' ? 1 : 1000;

    const after = headerValue(headers, 'x-ratelimit-reset-after');
    if (after !== undefined && SECONDS_PATTERN.test(after)) {
        return hintFromWait(Number(after) * deltaToMs, now, extra);
    }

    for (const name of RESET_HEADERS) {
        const value = headerValue(headers, name);
        if (value === undefined) continue;
        const hint = parseResetValue(value, now, deltaToMs, extra);
        if (hint) return hint;
    }
    return null;
}

function splitList(text) {
    const items = [];
    let current = '';
    let quoted = false;
    for (const char of text) {
        if (char === '"') quoted = !quoted;
        if (char === ',' && !quoted) {
            items.push(current);
            current = '';
        } else {
            current += char;
        }
    }
    items.push(current);
    return items.map((item) => item.trim()).filter(Boolean);
}

function parseStructuredItem(item) {
    const [head, ...params] = item.split(';').map((part) => part.trim());
    const values = {};
    for (const param of params) {
        const [key, raw] = param.split('=').map((part) => part.trim());
        if (key) values[key] = numberOrUndefined(raw);
    }
    const name = head.replace(/^"|"$/g, '');
    return {
        name: name || undefined,
        remaining: values.r,
        waitSeconds: values.t,
    };
}

function pickStructured(items) {
    const usable = items.filter(
        (item) => Number.isFinite(item.waitSeconds) && item.waitSeconds >= 0
    );
    usable.sort((a, b) => {
        const byRemaining =
            (a.remaining ?? Infinity) - (b.remaining ?? Infinity);
        if (byRemaining !== 0 && !Number.isNaN(byRemaining)) return byRemaining;
        return b.waitSeconds - a.waitSeconds;
    });
    return usable[0];
}

function readKeyValue(text, key) {
    const match = new RegExp(
        String.raw`(?:^|[,;\s])${key}\s*=\s*([^,;\s]+)`,
        'i'
    ).exec(text);
    return match ? match[1] : undefined;
}

function parseIetfRateLimit(headers, { now = Date.now() } = {}) {
    const raw = headerValue(headers, 'ratelimit');
    if (raw === undefined) return null;
    const policyHeader = headerValue(headers, 'ratelimit-policy');

    if (/;\s*t\s*=/.test(raw)) {
        const chosen = pickStructured(splitList(raw).map(parseStructuredItem));
        if (!chosen) return null;
        return hintFromWait(chosen.waitSeconds * 1000, now, {
            remaining: chosen.remaining,
            policy: chosen.name ?? policyHeader,
        });
    }

    const reset = readKeyValue(raw, 'reset');
    if (reset === undefined || !SECONDS_PATTERN.test(reset)) return null;
    return hintFromWait(Number(reset) * 1000, now, {
        remaining: numberOrUndefined(readKeyValue(raw, 'remaining')),
        policy: policyHeader,
    });
}

const BUILT_IN_PARSERS = {
    retryAfter: (headers, { now } = {}) =>
        parseRetryAfter(headerValue(headers, 'retry-after'), { now }),
    resetHeaders: parseResetHeaders,
    ietf: parseIetfRateLimit,
};

function customHint(raw, now) {
    if (raw === null || typeof raw !== 'object') return null;
    if (typeof raw.then === 'function') {
        Promise.resolve(raw).catch(() => {});
        return null;
    }
    const extra = {
        remaining: Number.isFinite(raw.remaining) ? raw.remaining : undefined,
        policy: typeof raw.policy === 'string' ? raw.policy : undefined,
    };
    if (raw.retryAt !== undefined && raw.retryAt !== null) {
        const retryAt =
            raw.retryAt instanceof Date ? raw.retryAt : new Date(raw.retryAt);
        return hintFromRetryAt(retryAt, now, extra);
    }
    return hintFromWait(raw.waitMs, now, extra);
}

/**
 * Run one parser of a policy: a built-in name, or a module's own function
 * `(headers, { now, resetDeltaUnit }) => { waitMs | retryAt, remaining,
 * policy } | null`. A function that throws, returns a Promise or gives no
 * valid time counts as null, so the next parser reads.
 */
function runParser(parser, headers, { now = Date.now(), resetDeltaUnit } = {}) {
    if (typeof parser !== 'function') {
        return BUILT_IN_PARSERS[parser](headers, { now, resetDeltaUnit });
    }
    try {
        return customHint(parser(headers, { now, resetDeltaUnit }), now);
    } catch {
        return null;
    }
}

module.exports = {
    BUILT_IN_PARSERS,
    runParser,
    MAX_HINT_WAIT_MS,
    definedOnly,
    headerValue,
    hintFromRetryAt,
    hintFromWait,
    parseIetfRateLimit,
    parseResetHeaders,
    parseRetryAfter,
};
