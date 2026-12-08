const {
    RateLimitStateRepositoryInterface,
    SLOTS_FULL,
    computeCallSlot,
    slotStepMs,
} = require('./rate-limit-state-repository-interface');

const MAX_KEYS = 10_000;

/** Per-process state; the reference behavior for the shared adapters. */
class RateLimitStateRepositoryMemory extends RateLimitStateRepositoryInterface {
    constructor({ maxKeys = MAX_KEYS } = {}) {
        super();
        this.maxKeys = maxKeys;
        this.rows = new Map();
    }

    _row({ scopeKey }) {
        const key = String(scopeKey);
        let row = this.rows.get(key);
        if (!row) {
            if (this.rows.size >= this.maxKeys) {
                this.rows.delete(this.rows.keys().next().value);
            }
            row = { blockedUntil: null, nextSlotMs: null, nextCallMs: null };
            this.rows.set(key, row);
        }
        return row;
    }

    async read({ scopeKey }) {
        const row = this.rows.get(String(scopeKey));
        return { blockedUntil: row?.blockedUntil ?? null };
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

module.exports = { RateLimitStateRepositoryMemory, slotStepMs };
