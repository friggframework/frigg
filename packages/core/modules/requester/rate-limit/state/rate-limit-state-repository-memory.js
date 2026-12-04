const {
    RateLimitStateRepositoryInterface,
    SLOTS_FULL,
    computeCallSlot,
} = require('./rate-limit-state-repository-interface');

const MAX_KEYS = 10_000;

/**
 * In-process state. It is shared by every requester in one process (one
 * Lambda container), but not across containers. It is the reference for the
 * semantics of the shared stores. The entity id is optional here.
 */
class RateLimitStateRepositoryMemory extends RateLimitStateRepositoryInterface {
    constructor({ maxKeys = MAX_KEYS } = {}) {
        super();
        this.maxKeys = maxKeys;
        this.rows = new Map();
    }

    _key({ entityId, scopeKey }) {
        return `${entityId ?? ''}\u0000${scopeKey}`;
    }

    _row(location) {
        const key = this._key(location);
        let row = this.rows.get(key);
        if (!row) {
            // A long-lived process can see many keys. Drop the oldest one.
            if (this.rows.size >= this.maxKeys) {
                this.rows.delete(this.rows.keys().next().value);
            }
            row = { blockedUntil: null, nextSlotMs: null, nextCallMs: null };
            this.rows.set(key, row);
        }
        return row;
    }

    async read(location) {
        const row = this.rows.get(this._key(location));
        return row ? { blockedUntil: row.blockedUntil } : null;
    }

    async block(location, until) {
        const row = this._row(location);
        if (!row.blockedUntil || row.blockedUntil < until) {
            row.blockedUntil = new Date(until.getTime());
        }
    }

    async reserveSlot(location, { notBefore, notAfter, intervalMs }) {
        const row = this._row(location);
        const slot = Math.max(row.nextSlotMs ?? 0, notBefore.getTime());
        if (notAfter && slot > notAfter.getTime()) return SLOTS_FULL;
        row.nextSlotMs = slot + slotStepMs(intervalMs);
        return new Date(slot);
    }

    async reserveCallSlot(location, options) {
        const row = this._row(location);
        const call = computeCallSlot(
            {
                nextCallMs: row.nextCallMs,
                blockedUntil: row.blockedUntil?.getTime(),
            },
            options
        );
        if (!call.fits) return { full: true, nextAtMs: call.slotMs };
        row.nextCallMs = call.nextCallMs;
        return { slotMs: call.slotMs };
    }
}

/** Whole milliseconds, at least 1, so slots stay apart. */
function slotStepMs(intervalMs) {
    return Math.max(1, Math.ceil(intervalMs));
}

module.exports = { RateLimitStateRepositoryMemory, slotStepMs };
