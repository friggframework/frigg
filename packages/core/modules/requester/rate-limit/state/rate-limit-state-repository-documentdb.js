const { findOne, updateOne } = require('../../../../database/documentdb-utils');
const {
    RateLimitStateRepositoryPrisma,
    slotOf,
    toMs,
} = require('./rate-limit-state-repository-prisma');

const COLLECTION = 'RateLimitScope';
const MAX_ATTEMPTS = 3;
const DUPLICATE_KEY = 11000;

const asDate = (date) => ({ $date: date.toISOString() });
const modified = (result) => Number(result?.nModified ?? result?.n ?? 0);
const isDuplicateKey = (error) =>
    error?.code === DUPLICATE_KEY ||
    /E11000|duplicate key/i.test(error?.message);

/**
 * Raw commands for MongoDB and DocumentDB. A slot is one findAndModify with
 * $inc and new: true, so concurrent workers each get their own ticket. A
 * block is a conditional update ($lt), so it only moves later. DocumentDB
 * also does not accept every command shape that Prisma's Mongo engine sends.
 */
class RateLimitStateRepositoryDocumentDB extends RateLimitStateRepositoryPrisma {
    async read(scopeKey) {
        const doc = await findOne(this.prisma, COLLECTION, { scopeKey });
        if (!doc) return null;
        const ms = toMs(doc.blockedUntil);
        return { blockedUntil: ms === null ? null : new Date(ms) };
    }

    async block(scopeKey, until) {
        const now = asDate(new Date());
        await updateOne(
            this.prisma,
            COLLECTION,
            { scopeKey },
            {
                $setOnInsert: {
                    scopeKey,
                    blockedUntil: null,
                    slotEpoch: null,
                    slotCount: 0,
                    createdAt: now,
                },
            },
            { upsert: true }
        ).catch((error) => {
            if (!isDuplicateKey(error)) throw error;
        });
        await updateOne(
            this.prisma,
            COLLECTION,
            {
                scopeKey,
                $or: [
                    { blockedUntil: null },
                    { blockedUntil: { $lt: asDate(until) } },
                ],
            },
            { $set: { blockedUntil: asDate(until), updatedAt: now } }
        );
    }

    async reserveSlot(scopeKey, { notBefore, intervalMs }) {
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            let row;
            try {
                const result = await this.prisma.$runCommandRaw({
                    findAndModify: COLLECTION,
                    query: { scopeKey },
                    update: {
                        $inc: { slotCount: 1 },
                        $setOnInsert: {
                            scopeKey,
                            blockedUntil: null,
                            slotEpoch: asDate(notBefore),
                            createdAt: asDate(new Date()),
                        },
                    },
                    upsert: true,
                    new: true,
                });
                row = result?.value;
            } catch (error) {
                if (isDuplicateKey(error) && attempt < MAX_ATTEMPTS) continue;
                throw error;
            }
            if (!row) continue;

            const slot = slotOf(row, intervalMs);
            if (slot !== null && slot >= notBefore.getTime()) {
                return new Date(slot);
            }

            const epochMs = toMs(row.slotEpoch);
            const result = await updateOne(
                this.prisma,
                COLLECTION,
                {
                    scopeKey,
                    slotEpoch:
                        epochMs === null ? null : asDate(new Date(epochMs)),
                    slotCount: row.slotCount,
                },
                { $set: { slotEpoch: asDate(notBefore), slotCount: 1 } }
            );
            if (modified(result) === 1) return new Date(notBefore.getTime());
        }
        return new Date(notBefore.getTime());
    }
}

module.exports = { RateLimitStateRepositoryDocumentDB };
