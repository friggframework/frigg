const { toPositiveInteger } = require('./queue-delivery');

const MAX_DEFERRALS = 30;
const MAX_DEFERRED_MS = 26 * 60 * 60 * 1000;
const RATE_LIMIT_PROBE_MS = 60 * 60 * 1000;
// The first probe for a rate limit with no retry time. Each later probe of
// the same message waits twice as long, up to RATE_LIMIT_PROBE_MS.
const RATE_LIMIT_PROBE_START_MS = 60 * 1000;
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
const RATE_LIMIT_PROBE_START_MS_ENV = 'FRIGG_QUEUE_RATE_LIMIT_PROBE_START_MS';
// Full jitter for a deferral the requester did not spread, so a backlog does
// not return at once.
const DEFERRAL_JITTER_MAX_MS = 5 * 60 * 1000;
const DEFERRAL_JITTER_MAX_MS_ENV = 'FRIGG_QUEUE_DEFERRAL_JITTER_MAX_MS';
// Pacer deferrals past this count as normal ones, so a busy key cannot hold a
// message forever.
const MAX_PACED_DEFERRALS = 100;
const MAX_PACED_DEFERRALS_ENV = 'FRIGG_QUEUE_MAX_PACED_DEFERRALS';

const readDeferralLimits = (env = process.env) => {
    const probeMs =
        toPositiveInteger(env[RATE_LIMIT_PROBE_MS_ENV]) ?? RATE_LIMIT_PROBE_MS;
    const probeStartMs =
        toPositiveInteger(env[RATE_LIMIT_PROBE_START_MS_ENV]) ??
        RATE_LIMIT_PROBE_START_MS;
    return {
        maxDeferrals:
            toPositiveInteger(env[MAX_DEFERRALS_ENV]) ?? MAX_DEFERRALS,
        maxDeferredMs:
            toPositiveInteger(env[MAX_DEFERRED_MS_ENV]) ?? MAX_DEFERRED_MS,
        probeMs,
        probeStartMs: Math.min(probeStartMs, probeMs),
        jitterMaxMs: readJitterMaxMs(env),
        maxPacedDeferrals:
            toPositiveInteger(env[MAX_PACED_DEFERRALS_ENV]) ??
            MAX_PACED_DEFERRALS,
    };
};

/**
 * The wait of a probe: a rate limit with no retry time. It starts at
 * probeStartMs and doubles with each probe of the message, up to probeMs.
 * A module's minRetryAfterMs is the floor.
 */
const probeWaitMs = ({ probes = 0, probeStartMs, probeMs, floorMs }) => {
    const stepMs = Math.min(probeMs, probeStartMs * 2 ** probes);
    return Math.max(
        Number.isFinite(floorMs) && floorMs > 0 ? floorMs : 0,
        stepMs
    );
};

function readJitterMaxMs(env) {
    const raw = env[DEFERRAL_JITTER_MAX_MS_ENV];
    if (raw === '0') return 0;
    return toPositiveInteger(raw) ?? DEFERRAL_JITTER_MAX_MS;
}

/** Keeps a retry that is in the SQS delay range inside it. */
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
    const probes =
        Number.isInteger(frigg?.probes) && frigg.probes > 0
            ? frigg.probes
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
        ...(probes && { probes }),
    };
};

/**
 * A pacer deferral (`preempted`, no call sent) does not count against
 * maxDeferrals. A probe (no retry time) counts in `deferrals` and in
 * `probes`; isDeferralCapped caps probes by time only.
 */
const nextDeferral = (
    body,
    now = Date.now(),
    messageId,
    {
        preempted = false,
        probe = false,
        maxPacedDeferrals = MAX_PACED_DEFERRALS,
    } = {}
) => {
    const current = readDeferral(body);
    const pacedBefore = current.pacedDeferrals ?? 0;
    const free = preempted && pacedBefore < maxPacedDeferrals;
    const paced = pacedBefore + (free ? 1 : 0);
    const probes = (current.probes ?? 0) + (probe && !free ? 1 : 0);
    return {
        deferrals: current.deferrals + (free ? 0 : 1),
        ...(paced > 0 && { pacedDeferrals: paced }),
        ...(probes > 0 && { probes }),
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

// Probes double until they reach the probe interval, so a count cap would end
// a message long before a daily limit resets. maxDeferredMs bounds them.
const isDeferralCapped = (deferral, { maxDeferrals, maxDeferredMs }) =>
    deferral.deferrals - (deferral.probes ?? 0) > maxDeferrals ||
    deferredMs(deferral) > maxDeferredMs;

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
    RATE_LIMIT_PROBE_START_MS,
    RATE_LIMIT_PROBE_START_MS_ENV,
    deferredMs,
    isDeferralCapped,
    jitteredRetryAt,
    nextDeferral,
    probeWaitMs,
    readDeferral,
    readDeferralLimits,
    withDeferral,
};
