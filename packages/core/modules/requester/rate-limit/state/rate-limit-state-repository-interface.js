/**
 * Port for the shared rate-limit state of one scope key (ADR-049 section 6,
 * pacing 2b). A scope key names one provider budget, for example
 * `acme:credential:<id>`. Parallel workers (Lambda containers) that share the
 * key share one row.
 *
 * The row holds:
 * - `blockedUntil`: no call on the key before this time. It only moves later.
 * - `slotEpoch` + `slotCount`: a ticket counter that gives each deferred
 *   message its own retry slot, `slotEpoch + n * intervalMs`, so a backlog
 *   drains at the provider's rate and not all in the same second.
 *
 * Every method must be safe under concurrent callers. The pacer treats every
 * error as "no shared state" and goes on (fail open).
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
     * Take the next retry slot for the key. Slots are `intervalMs` apart. A
     * sequence whose next slot is before `notBefore` restarts at `notBefore`.
     * @param {string} scopeKey
     * @param {{ notBefore: Date, intervalMs: number }} options
     * @returns {Promise<Date>} the start of the slot
     */
    async reserveSlot(/* scopeKey, { notBefore, intervalMs } */) {
        throw new Error('reserveSlot must be implemented by subclass');
    }
}

module.exports = { RateLimitStateRepositoryInterface };
