const { toPositiveInteger } = require('./queue-delivery');

const MAX_DEFERRALS = 30;
const MAX_DEFERRED_MS = 26 * 60 * 60 * 1000;
const RATE_LIMIT_PROBE_MS = 60 * 60 * 1000;
const MAX_DELAY_SECONDS = 900;
const MAX_VISIBILITY_TIMEOUT_SECONDS = 43_200;
const MAX_LAMBDA_RUN_SECONDS = 900;
const MAX_BATCHING_WINDOW_SECONDS = 300;
const MAX_DEFERRED_VISIBILITY_SECONDS =
    MAX_VISIBILITY_TIMEOUT_SECONDS -
    MAX_LAMBDA_RUN_SECONDS -
    MAX_BATCHING_WINDOW_SECONDS;
const MAX_DEFERRALS_ENV = 'FRIGG_QUEUE_MAX_DEFERRALS';
const MAX_DEFERRED_MS_ENV = 'FRIGG_QUEUE_MAX_DEFERRED_MS';
const RATE_LIMIT_PROBE_MS_ENV = 'FRIGG_QUEUE_RATE_LIMIT_PROBE_MS';
// Full jitter on a deferral that the requester did not already spread: the
// retry lands at a random point in [retryAt, retryAt + min(wait, max)]. One
// shared retryAt for a whole backlog made every message come back in the same
// second (a thundering herd).
const DEFERRAL_JITTER_MAX_MS = 5 * 60 * 1000;
const DEFERRAL_JITTER_MAX_MS_ENV = 'FRIGG_QUEUE_DEFERRAL_JITTER_MAX_MS';
// A pacer deferral (no call sent) does not use the deferral count, up to this
// number. Past it, each one counts: a key that never gets free must not hold
// a message for the full time cap with no end.
const MAX_PACED_DEFERRALS = 100;
const MAX_PACED_DEFERRALS_ENV = 'FRIGG_QUEUE_MAX_PACED_DEFERRALS';

const readDeferralLimits = (env = process.env) => ({
    maxDeferrals: toPositiveInteger(env[MAX_DEFERRALS_ENV]) ?? MAX_DEFERRALS,
    maxDeferredMs:
        toPositiveInteger(env[MAX_DEFERRED_MS_ENV]) ?? MAX_DEFERRED_MS,
    probeMs:
        toPositiveInteger(env[RATE_LIMIT_PROBE_MS_ENV]) ?? RATE_LIMIT_PROBE_MS,
    jitterMaxMs: readJitterMaxMs(env),
    maxPacedDeferrals:
        toPositiveInteger(env[MAX_PACED_DEFERRALS_ENV]) ?? MAX_PACED_DEFERRALS,
});

function readJitterMaxMs(env) {
    const raw = env[DEFERRAL_JITTER_MAX_MS_ENV];
    if (raw === '0') return 0;
    return toPositiveInteger(raw) ?? DEFERRAL_JITTER_MAX_MS;
}

/**
 * @param {Date} retryAt the earliest time the provider allows
 * @param {number} waitMs the wait until retryAt
 * @param {Object} limits
 * @param {number} limits.jitterMaxMs
 * @param {number} [limits.now] when retryAt is in the SQS delay range from
 *   `now`, the result stays in it: the jitter must not move a short wait to
 *   the scheduler or to the visibility timeout.
 * @returns {Date} retryAt plus a random part of min(waitMs, jitterMaxMs)
 */
const jitteredRetryAt = (
    retryAt,
    waitMs,
    { jitterMaxMs, now },
    random = Math.random
) => {
    let spread = Math.min(Math.max(0, waitMs), jitterMaxMs);
    if (Number.isFinite(now)) {
        const delayEnd = now + MAX_DELAY_SECONDS * 1000;
        if (retryAt.getTime() <= delayEnd) {
            spread = Math.min(spread, delayEnd - retryAt.getTime());
        }
    }
    return new Date(retryAt.getTime() + Math.floor(random() * spread));
};

const readDeferral = (body) => {
    const frigg = body?._frigg;
    const deferrals =
        Number.isInteger(frigg?.deferrals) && frigg.deferrals > 0
            ? frigg.deferrals
            : 0;
    const firstDeferredAt =
        typeof frigg?.firstDeferredAt === 'string' &&
        !Number.isNaN(Date.parse(frigg.firstDeferredAt))
            ? frigg.firstDeferredAt
            : undefined;
    const pacedDeferrals =
        Number.isInteger(frigg?.pacedDeferrals) && frigg.pacedDeferrals > 0
            ? frigg.pacedDeferrals
            : undefined;
    const deferralId =
        typeof frigg?.deferralId === 'string' && frigg.deferralId !== ''
            ? frigg.deferralId
            : undefined;
    return {
        deferrals,
        firstDeferredAt,
        deferralId,
        ...(pacedDeferrals && { pacedDeferrals }),
    };
};

/**
 * A deferral by the pacer (`preempted`: no call was sent) does not count
 * against maxDeferrals. The key was known to be busy, so the message did not
 * fail. The time cap still applies to it. After `maxPacedDeferrals` of them,
 * a pacer deferral counts as a normal one.
 */
const nextDeferral = (
    body,
    now = Date.now(),
    messageId,
    { preempted = false, maxPacedDeferrals = MAX_PACED_DEFERRALS } = {}
) => {
    const current = readDeferral(body);
    const pacedBefore = current.pacedDeferrals ?? 0;
    const free = preempted && pacedBefore < maxPacedDeferrals;
    const paced = pacedBefore + (free ? 1 : 0);
    return {
        deferrals: current.deferrals + (free ? 0 : 1),
        ...(paced > 0 && { pacedDeferrals: paced }),
        firstDeferredAt: current.firstDeferredAt ?? new Date(now).toISOString(),
        deferralId: current.deferralId ?? messageId,
    };
};

const withDeferral = (body, deferral) => ({
    ...body,
    _frigg: { ...body._frigg, ...deferral },
});

const deferredMs = ({ firstDeferredAt, retryAt }) =>
    retryAt.getTime() - Date.parse(firstDeferredAt);

const isDeferralCapped = (deferral, { maxDeferrals, maxDeferredMs }) =>
    deferral.deferrals > maxDeferrals || deferredMs(deferral) > maxDeferredMs;

module.exports = {
    DEFERRAL_JITTER_MAX_MS,
    DEFERRAL_JITTER_MAX_MS_ENV,
    MAX_DEFERRALS,
    MAX_DEFERRALS_ENV,
    MAX_PACED_DEFERRALS,
    MAX_PACED_DEFERRALS_ENV,
    MAX_DEFERRED_MS,
    MAX_DEFERRED_MS_ENV,
    MAX_DEFERRED_VISIBILITY_SECONDS,
    MAX_DELAY_SECONDS,
    MAX_VISIBILITY_TIMEOUT_SECONDS,
    RATE_LIMIT_PROBE_MS,
    RATE_LIMIT_PROBE_MS_ENV,
    deferredMs,
    isDeferralCapped,
    jitteredRetryAt,
    nextDeferral,
    readDeferral,
    readDeferralLimits,
    withDeferral,
};
