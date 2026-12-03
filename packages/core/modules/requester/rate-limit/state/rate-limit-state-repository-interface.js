/**
 * Port for the shared rate-limit state of one scope key (ADR-049 section 6,
 * pacing 2b). The state lives on the Entity row of the module that makes the
 * call, in `data.friggRateLimit[<scope key>]`: no table of its own and no
 * migration. Parallel workers (Lambda containers) that call for the same
 * entity share it.
 *
 * Each scope key holds:
 * - `blockedUntil` (epoch ms): no call on the key before this time. It only
 *   moves later.
 * - `nextSlotMs` (epoch ms): the next free retry slot. Each deferred message
 *   takes one slot, so a backlog drains at the provider's rate and not all in
 *   the same second.
 *
 * Every method is one atomic database operation, safe under concurrent
 * callers: no read-then-write. A location without an entity, or an entity
 * that does not exist, has no shared state: `read` and `reserveSlot` return
 * null and `block` does nothing. The pacer treats every error as "no shared
 * state" and goes on (fail open).
 *
 * @typedef {{ entityId?: string|number, scopeKey: string }} RateLimitLocation
 */
class RateLimitStateRepositoryInterface {
    /**
     * @param {RateLimitLocation} location
     * @returns {Promise<{ blockedUntil: Date|null }|null>}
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
     * @returns {Promise<Date|null|typeof SLOTS_FULL>} the start of the slot
     */
    async reserveSlot(/* location, { notBefore, intervalMs } */) {
        throw new Error('reserveSlot must be implemented by subclass');
    }
}

/** reserveSlot result: every slot up to `notAfter` is taken. */
const SLOTS_FULL = Symbol.for('@friggframework/core.rate-limit-slots-full');

/** The JSON field in Entity.data that holds the state. */
const STATE_FIELD = 'friggRateLimit';

/**
 * The scope key as a JSON member name that MongoDB accepts in a dotted path:
 * no '.', and no leading '$'.
 */
function stateMemberName(scopeKey) {
    return String(scopeKey).replace(/[.$]/g, '_');
}

module.exports = {
    RateLimitStateRepositoryInterface,
    SLOTS_FULL,
    STATE_FIELD,
    stateMemberName,
};
