const {
    RateLimitStateRepositoryInterface,
    SLOTS_FULL,
    STATE_FIELD,
    stateMemberName,
} = require('./rate-limit-state-repository-interface');
const { slotStepMs } = require('./rate-limit-state-repository-memory');
const { computeCallSlot } = require('./rate-limit-state-repository-interface');

const COLLECTION = 'Entity';
const MAX_ATTEMPTS = 5;
// Compare-and-set rounds for a call slot. Under heavy contention the caller
// gets "full" (a free deferral), never an error.
const MAX_CALL_SLOT_ATTEMPTS = 8;
const OBJECT_ID = /^[0-9a-f]{24}$/i;

function toNumber(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'object') {
        const raw =
            value.$numberDouble ?? value.$numberLong ?? value.$numberInt;
        return raw === undefined ? null : Number(raw);
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

// An entity whose `data` is a string (an encrypted value) holds no state.
const entityFilter = (entityId) =>
    typeof entityId === 'string' && OBJECT_ID.test(entityId)
        ? { _id: { $oid: entityId }, data: { $not: { $type: 'string' } } }
        : undefined;

/**
 * MongoDB and DocumentDB: the state is in the `data` document of the Entity
 * collection, written with raw commands (DocumentDB does not accept every
 * command shape that Prisma's Mongo engine sends). No upsert: an entity that
 * does not exist has no state. Every write is one atomic command:
 *
 * - block: one conditional update ($lt) of `blockedUntil`.
 * - reserveSlot: a findAndModify that $inc's a slot sequence that is still
 *   ahead, else one that restarts a stale or missing one at notBefore. Each
 *   successful command hands out one distinct slot. When both miss, another
 *   worker moved the sequence between them: try again.
 */
class RateLimitStateRepositoryMongo extends RateLimitStateRepositoryInterface {
    /**
     * @param {Object} [options]
     * @param {Object} [options.prisma]
     * @param {boolean} [options.callSlots=true] false when the app encrypts
     *   an Entity field (see the PostgreSQL store).
     */
    constructor({ prisma, callSlots = true } = {}) {
        super();
        this.prisma = prisma ?? require('../../../../database/prisma').prisma;
        this.callSlots = callSlots;
    }

    async _command(command) {
        const result = await this.prisma.$runCommandRaw(command);
        const writeError = result?.writeErrors?.[0];
        if (writeError) {
            throw Object.assign(new Error(writeError.errmsg), {
                code: writeError.code,
            });
        }
        return result;
    }

    _path(scopeKey, field) {
        return `data.${STATE_FIELD}.${stateMemberName(scopeKey)}.${field}`;
    }

    async read({ entityId, scopeKey }) {
        const filter = entityFilter(entityId);
        if (!filter) return null;
        const path = this._path(scopeKey, 'blockedUntil');
        const result = await this._command({
            find: COLLECTION,
            filter,
            projection: { [path]: 1 },
            limit: 1,
        });
        const doc = result?.cursor?.firstBatch?.[0];
        if (!doc) return null;
        const ms = toNumber(
            doc.data?.[STATE_FIELD]?.[stateMemberName(scopeKey)]?.blockedUntil
        );
        return { blockedUntil: ms === null ? null : new Date(ms) };
    }

    async block({ entityId, scopeKey }, until) {
        const filter = entityFilter(entityId);
        if (!filter) return;
        const path = this._path(scopeKey, 'blockedUntil');
        const untilMs = until.getTime();
        await this._command({
            update: COLLECTION,
            updates: [
                {
                    q: {
                        ...filter,
                        $or: [{ [path]: null }, { [path]: { $lt: untilMs } }],
                    },
                    u: { $set: { [path]: untilMs } },
                },
            ],
        });
    }

    async reserveSlot(
        { entityId, scopeKey },
        { notBefore, notAfter, intervalMs }
    ) {
        const filter = entityFilter(entityId);
        if (!filter) return null;
        const path = this._path(scopeKey, 'nextSlotMs');
        const step = slotStepMs(intervalMs);
        const notBeforeMs = notBefore.getTime();
        const notAfterMs = notAfter ? notAfter.getTime() : undefined;
        const ahead =
            notAfterMs === undefined
                ? { $gte: notBeforeMs }
                : { $gte: notBeforeMs, $lte: notAfterMs };
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            const advanced = await this._command({
                findAndModify: COLLECTION,
                query: { ...filter, [path]: ahead },
                update: { $inc: { [path]: step } },
                fields: { [path]: 1 },
                new: false,
            });
            const before =
                advanced?.value?.data?.[STATE_FIELD]?.[
                    stateMemberName(scopeKey)
                ]?.nextSlotMs;
            const slot = toNumber(before);
            if (slot !== null) return new Date(slot);

            const restarted = await this._command({
                findAndModify: COLLECTION,
                query: {
                    ...filter,
                    $or: [{ [path]: null }, { [path]: { $lt: notBeforeMs } }],
                },
                update: { $set: { [path]: notBeforeMs + step } },
                fields: { _id: 1 },
                new: false,
            });
            if (restarted?.value) return new Date(notBeforeMs);

            // Neither matched: the entity is gone, or another worker moved
            // the sequence between the two commands.
            if (attempt === MAX_ATTEMPTS) break;
            const exists = await this._command({
                find: COLLECTION,
                filter,
                projection: { [path]: 1 },
                limit: 1,
            });
            const doc = exists?.cursor?.firstBatch?.[0];
            if (!doc) return null;
            const next = toNumber(
                doc.data?.[STATE_FIELD]?.[stateMemberName(scopeKey)]?.nextSlotMs
            );
            if (
                notAfterMs !== undefined &&
                next !== null &&
                next > notAfterMs
            ) {
                return SLOTS_FULL;
            }
        }
        throw new Error(
            `rate-limit slot for ${scopeKey} not reserved after ${MAX_ATTEMPTS} attempts`
        );
    }

    /**
     * Compare-and-set: read `nextCallMs` and `blockedUntil`, compute the
     * slot with the caller's clock, then write the new `nextCallMs` only if
     * both fields still hold what was read. One successful write hands out
     * one slot. Works on MongoDB and DocumentDB (no update pipeline, no
     * $$NOW).
     */
    async reserveCallSlot({ entityId, scopeKey }, options) {
        if (!this.callSlots) return null;
        const filter = entityFilter(entityId);
        if (!filter) return null;
        const member = stateMemberName(scopeKey);
        const callPath = this._path(scopeKey, 'nextCallMs');
        const blockPath = this._path(scopeKey, 'blockedUntil');
        let call;
        for (let attempt = 1; attempt <= MAX_CALL_SLOT_ATTEMPTS; attempt++) {
            const found = await this._command({
                find: COLLECTION,
                filter,
                projection: { [callPath]: 1, [blockPath]: 1 },
                limit: 1,
            });
            const doc = found?.cursor?.firstBatch?.[0];
            if (!doc) return null;
            const state = doc.data?.[STATE_FIELD]?.[member] ?? {};
            const nextCallMs = toNumber(state.nextCallMs);
            const blockedUntil = toNumber(state.blockedUntil);
            call = computeCallSlot({ nextCallMs, blockedUntil }, options);
            if (!call.fits) return { full: true, nextAtMs: call.slotMs };
            const written = await this._command({
                findAndModify: COLLECTION,
                query: {
                    ...filter,
                    [callPath]: nextCallMs,
                    [blockPath]: blockedUntil,
                },
                update: { $set: { [callPath]: call.nextCallMs } },
                fields: { _id: 1 },
                new: false,
            });
            if (written?.value) return { slotMs: call.slotMs };
        }
        // Lost every round to other workers: the key is busy. Defer.
        return { full: true, nextAtMs: call.slotMs + 1 };
    }
}

module.exports = { RateLimitStateRepositoryMongo, toNumber };
