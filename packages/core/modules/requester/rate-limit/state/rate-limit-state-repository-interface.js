/**
 * Port for the shared rate-limit state of one scope key (ADR-049 section 6,
 * pacing 2b). A scope key names one provider budget, for example
 * `acme:credential:<id>`. Parallel workers (Lambda containers) that share the
 * key share one row.
 *
 * The row holds:
 * - `blockedUntil`: no call on the key before this time. It only moves later.
 * - `nextSlotMs`: the next free retry slot (epoch ms). Each deferred message
 *   takes one slot, so a backlog drains at the provider's rate and not all in
 *   the same second.
 *
 * Every method is one atomic database operation, safe under concurrent
 * callers: no read-then-write. The pacer treats every error as "no shared
 * state" and goes on (fail open).
 */
class RateLimitStateRepositoryInterface {
    /**
     * @param {string} scopeKey
     * @returns {Promise<{ blockedUntil: Date|null }|null>}
     */
    async read(/* scopeKey */) {
        throw new Error('read must be implemented by subclass');
    }

    /**
     * Move `blockedUntil` to `until`, unless it is already later.
     * @param {string} scopeKey
     * @param {Date} until
     */
    async block(/* scopeKey, until */) {
        throw new Error('block must be implemented by subclass');
    }

    /**
     * Take the next retry slot of the key, in one atomic step:
     * `slot = max(nextSlotMs, notBefore)`, then `nextSlotMs = slot + intervalMs`.
     * Two callers never get the same slot.
     * @param {string} scopeKey
     * @param {{ notBefore: Date, intervalMs: number }} options
     * @returns {Promise<Date>} the start of the slot
     */
    async reserveSlot(/* scopeKey, { notBefore, intervalMs } */) {
        throw new Error('reserveSlot must be implemented by subclass');
    }
}

module.exports = { RateLimitStateRepositoryInterface };
