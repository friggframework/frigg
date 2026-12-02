const {
    RateLimitStateRepositoryInterface,
} = require('./rate-limit-state-repository-interface');

const MAX_KEYS = 10_000;

/**
 * In-process state. It is shared by every requester in one process (one
 * Lambda container), but not across containers. It is the reference for the
 * semantics of the shared stores.
 */
class RateLimitStateRepositoryMemory extends RateLimitStateRepositoryInterface {
    constructor({ maxKeys = MAX_KEYS } = {}) {
        super();
        this.maxKeys = maxKeys;
        this.rows = new Map();
    }

    _row(scopeKey) {
        let row = this.rows.get(scopeKey);
        if (!row) {
            // A long-lived process can see many keys. Drop the oldest one.
            if (this.rows.size >= this.maxKeys) {
                this.rows.delete(this.rows.keys().next().value);
            }
            row = { blockedUntil: null, slotEpoch: null, slotCount: 0 };
            this.rows.set(scopeKey, row);
        }
        return row;
    }

    async read(scopeKey) {
        const row = this.rows.get(scopeKey);
        return row ? { blockedUntil: row.blockedUntil } : null;
    }

    async block(scopeKey, until) {
        const row = this._row(scopeKey);
        if (!row.blockedUntil || row.blockedUntil < until) {
            row.blockedUntil = new Date(until.getTime());
        }
    }

    async reserveSlot(scopeKey, { notBefore, intervalMs }) {
        return reserveSlotSync(this._row(scopeKey), { notBefore, intervalMs });
    }
}

function nextSlotMs({ slotEpoch, slotCount }, intervalMs) {
    return slotEpoch === null || slotEpoch === undefined
        ? null
        : slotEpoch.getTime() + slotCount * intervalMs;
}

function reserveSlotSync(row, { notBefore, intervalMs }) {
    const next = nextSlotMs(row, intervalMs);
    if (next === null || next < notBefore.getTime()) {
        row.slotEpoch = new Date(notBefore.getTime());
        row.slotCount = 1;
        return new Date(notBefore.getTime());
    }
    row.slotCount += 1;
    return new Date(next);
}

module.exports = { RateLimitStateRepositoryMemory, nextSlotMs };
