const {
    RateLimitStateRepositoryInterface,
} = require('./rate-limit-state-repository-interface');
const { slotStepMs } = require('./rate-limit-state-repository-memory');

const COLLECTION = 'RateLimitScope';
const MAX_ATTEMPTS = 5;
const DUPLICATE_KEY = 11000;

const asDate = (date) => ({ $date: date.toISOString() });
const isDuplicateKey = (error) =>
    error?.code === DUPLICATE_KEY ||
    /E11000|duplicate key/i.test(String(error?.message ?? ''));

function toMs(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'object' && value.$date !== undefined) {
        const raw = value.$date;
        value =
            typeof raw === 'object' && raw?.$numberLong !== undefined
                ? Number(raw.$numberLong)
                : raw;
    }
    const ms = new Date(value).getTime();
    return Number.isNaN(ms) ? null : ms;
}

function toNumber(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'object') {
        const raw =
            value.$numberDouble ?? value.$numberLong ?? value.$numberInt;
        return raw === undefined ? null : Number(raw);
    }
    return Number(value);
}

/**
 * MongoDB and DocumentDB, with raw commands (DocumentDB does not accept every
 * command shape that Prisma's Mongo engine sends). The scope key is the
 * document `_id`, so a key has one document even before `prisma db push`
 * builds any index. Every write is one atomic command:
 *
 * - block: one conditional upsert ($lt). When the stored block is later the
 *   filter misses, the insert hits the `_id`, and the duplicate key means
 *   "already later".
 * - reserveSlot: a findAndModify that $inc's a slot sequence that is still
 *   ahead, else one that restarts a stale or missing one at notBefore. Each
 *   successful command hands out one distinct slot. A duplicate key on the
 *   restart means another worker won it: try the $inc again.
 */
class RateLimitStateRepositoryMongo extends RateLimitStateRepositoryInterface {
    constructor({ prisma } = {}) {
        super();
        this.prisma = prisma ?? require('../../../../database/prisma').prisma;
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

    async read(scopeKey) {
        const result = await this._command({
            find: COLLECTION,
            filter: { _id: scopeKey },
            limit: 1,
        });
        const doc = result?.cursor?.firstBatch?.[0];
        if (!doc) return null;
        const ms = toMs(doc.blockedUntil);
        return { blockedUntil: ms === null ? null : new Date(ms) };
    }

    async block(scopeKey, until) {
        const now = asDate(new Date());
        try {
            await this._command({
                update: COLLECTION,
                updates: [
                    {
                        q: {
                            _id: scopeKey,
                            $or: [
                                { blockedUntil: null },
                                { blockedUntil: { $lt: asDate(until) } },
                            ],
                        },
                        u: {
                            $set: {
                                blockedUntil: asDate(until),
                                updatedAt: now,
                            },
                            $setOnInsert: { createdAt: now },
                        },
                        upsert: true,
                    },
                ],
            });
        } catch (error) {
            // The document exists with a later block.
            if (!isDuplicateKey(error)) throw error;
        }
    }

    async reserveSlot(scopeKey, { notBefore, intervalMs }) {
        const step = slotStepMs(intervalMs);
        const notBeforeMs = notBefore.getTime();
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            const now = asDate(new Date());
            const advanced = await this._command({
                findAndModify: COLLECTION,
                query: { _id: scopeKey, nextSlotMs: { $gte: notBeforeMs } },
                update: {
                    $inc: { nextSlotMs: step },
                    $set: { updatedAt: now },
                },
                new: false,
            });
            const slot = toNumber(advanced?.value?.nextSlotMs);
            if (slot !== null) return new Date(slot);

            try {
                await this._command({
                    findAndModify: COLLECTION,
                    query: {
                        _id: scopeKey,
                        $or: [
                            { nextSlotMs: null },
                            { nextSlotMs: { $lt: notBeforeMs } },
                        ],
                    },
                    update: {
                        $set: {
                            nextSlotMs: notBeforeMs + step,
                            updatedAt: now,
                        },
                        $setOnInsert: { createdAt: now },
                    },
                    upsert: true,
                    new: false,
                });
                return new Date(notBeforeMs);
            } catch (error) {
                if (!isDuplicateKey(error)) throw error;
            }
        }
        throw new Error(
            `rate-limit slot for ${scopeKey} not reserved after ${MAX_ATTEMPTS} attempts`
        );
    }
}

module.exports = { RateLimitStateRepositoryMongo, toMs, toNumber };
