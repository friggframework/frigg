/**
 * Port for the shared pacing state, one row per scope key in `RateLimitState`.
 * Every method is atomic; callers fail open on errors.
 *
 * @typedef {{ scopeKey: string }} RateLimitLocation
 */
class RateLimitStateRepositoryInterface {
    /** @returns {Promise<{ blockedUntil: Date|null }>} */
    async read(/* location */) {
        throw new Error('read must be implemented by subclass');
    }

    /** Moves `blockedUntil` later, never earlier. */
    async block(/* location, until */) {
        throw new Error('block must be implemented by subclass');
    }

    /**
     * Takes the next retry slot: `max(nextSlotMs, notBefore)`, or SLOTS_FULL
     * past `notAfter`.
     * @returns {Promise<Date|typeof SLOTS_FULL>}
     */
    async reserveSlot(/* location, { notBefore, intervalMs } */) {
        throw new Error('reserveSlot must be implemented by subclass');
    }

    /**
     * Takes the next GCRA call slot, or `{ full: true, nextAtMs }` past the
     * horizon.
     * @returns {Promise<{ slotMs: number }|{ full: true, nextAtMs: number }>}
     */
    async reserveCallSlot(/* location, options */) {
        throw new Error('reserveCallSlot must be implemented by subclass');
    }
}

function computeCallSlot(
    { nextCallMs, blockedUntil },
    { nowMs, intervalMs, toleranceMs = 0, horizonMs }
) {
    const blocked = blockedUntil ?? 0;
    const tat = Math.max(nextCallMs ?? 0, blocked);
    const slotMs = Math.max(nowMs, blocked, tat - toleranceMs);
    return {
        slotMs,
        nextCallMs: Math.max(tat, nowMs) + callStepMs(intervalMs),
        fits: slotMs <= nowMs + horizonMs,
    };
}

function callStepMs(intervalMs) {
    return Math.max(1, Math.ceil(intervalMs));
}

function slotStepMs(intervalMs) {
    return Math.max(1, Math.ceil(intervalMs));
}

const SLOTS_FULL = Symbol.for('@friggframework/core.rate-limit-slots-full');

const STATE_TABLE = 'RateLimitState';

/** Rows expire this long after their latest time. */
const STATE_RETENTION_MS = 60 * 60 * 1000;

module.exports = {
    RateLimitStateRepositoryInterface,
    callStepMs,
    computeCallSlot,
    slotStepMs,
    SLOTS_FULL,
    STATE_RETENTION_MS,
    STATE_TABLE,
};
