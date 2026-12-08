/**
 * Port for the shared rate-limit state of one scope key (ADR-049 section 6,
 * pacing 2b). The state lives in its own small table (collection),
 * `RateLimitState`, with one row for each scope key. Every worker (Lambda
 * container) that calls with the same scope key shares the row, whatever
 * entity it calls for: two entities on one credential or API key share it.
 *
 * Each row holds:
 * - `blockedUntil` (epoch ms): no call on the key before this time. It only
 *   moves later.
 * - `nextSlotMs` (epoch ms): the next free retry slot. Each deferred message
 *   takes one slot, so a backlog drains at the provider's rate and not all in
 *   the same second.
 * - `nextCallMs` (epoch ms): the theoretical arrival time (GCRA) of the next
 *   call. Every call of a policy with shared call admission takes one call
 *   slot, so all workers together stay at the provider's rate. It is apart
 *   from `nextSlotMs`: retry slots can run 900 s ahead and must not hold live
 *   calls.
 * - `expiresAt`: one hour after the latest time above. After it the row
 *   holds nothing that changes a decision, and the store deletes it.
 *
 * Every method is one atomic database operation (or, on MongoDB, a short
 * sequence of atomic operations that each hand out at most one slot), safe
 * under concurrent callers: no read-then-write. A key with no row has no
 * block and free slots. The pacer treats every error as "no shared state"
 * and goes on (fail open).
 *
 * @typedef {{ scopeKey: string }} RateLimitLocation
 */
class RateLimitStateRepositoryInterface {
    /**
     * @param {RateLimitLocation} location
     * @returns {Promise<{ blockedUntil: Date|null }>}
     */
    async read(/* location */) {
        throw new Error('read must be implemented by subclass');
    }

    /**
     * Move `blockedUntil` to `until`, unless it is already later.
     * @param {RateLimitLocation} location
     * @param {Date} until
     */
    async block(/* location, until */) {
        throw new Error('block must be implemented by subclass');
    }

    /**
     * Take the next retry slot of the key, in one atomic step:
     * `slot = max(nextSlotMs, notBefore)`, then `nextSlotMs = slot + intervalMs`.
     * Two callers never get the same slot. When `slot` would be after
     * `notAfter`, nothing changes and the result is SLOTS_FULL: the sequence
     * never runs further ahead than the caller can wait.
     * @param {RateLimitLocation} location
     * @param {{ notBefore: Date, notAfter?: Date, intervalMs: number }} options
     * @returns {Promise<Date|typeof SLOTS_FULL>} the start of the slot
     */
    async reserveSlot(/* location, { notBefore, intervalMs } */) {
        throw new Error('reserveSlot must be implemented by subclass');
    }

    /**
     * Take the next call slot of the key (GCRA), in one atomic step. With
     * `tat = max(nextCallMs, blockedUntil)`:
     * `slot = max(nowMs, blockedUntil, tat - toleranceMs)`. When
     * `slot <= nowMs + horizonMs`, `nextCallMs = max(tat, nowMs) + intervalMs`
     * and the result is `{ slotMs }`. Otherwise nothing changes and the
     * result is `{ full: true, nextAtMs: slot }`: the caller does not call.
     * Two callers never get the same slot.
     * @param {RateLimitLocation} location
     * @param {{ nowMs: number, intervalMs: number, toleranceMs?: number,
     *   horizonMs: number }} options
     * @returns {Promise<{ slotMs: number }|{ full: true, nextAtMs: number }>}
     */
    async reserveCallSlot(/* location, options */) {
        throw new Error('reserveCallSlot must be implemented by subclass');
    }
}

/**
 * The call slot of a GCRA state, in plain numbers. Shared by the stores that
 * compute it in the process (memory, MongoDB).
 * @returns {{ slotMs: number, nextCallMs: number, fits: boolean }}
 */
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

/** Whole milliseconds, at least 1. */
function callStepMs(intervalMs) {
    return Math.max(1, Math.ceil(intervalMs));
}

/** Whole milliseconds, at least 1, so retry slots stay apart. */
function slotStepMs(intervalMs) {
    return Math.max(1, Math.ceil(intervalMs));
}

/** reserveSlot result: every slot up to `notAfter` is taken. */
const SLOTS_FULL = Symbol.for('@friggframework/core.rate-limit-slots-full');

/** The table (collection) that holds the state. */
const STATE_TABLE = 'RateLimitState';

/** A row expires this long after the latest time it holds. */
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
