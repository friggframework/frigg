const {
    RateLimitStateRepositoryInterface,
} = require('./rate-limit-state-repository-interface');

const MAX_ATTEMPTS = 3;
const isUniqueConflict = (error) => error?.code === 'P2002';

/**
 * Shared state in the app database, through Prisma (MongoDB and PostgreSQL).
 * One `RateLimitScope` row per scope key. It holds no user data and has no
 * foreign key: a scope key is a module label and an id.
 */
class RateLimitStateRepositoryPrisma extends RateLimitStateRepositoryInterface {
    constructor({ prisma } = {}) {
        super();
        this.prisma = prisma ?? require('../../../../database/prisma').prisma;
    }

    get model() {
        return this.prisma.rateLimitScope;
    }

    async read(scopeKey) {
        const row = await this.model.findUnique({
            where: { scopeKey },
            select: { blockedUntil: true },
        });
        return row ? { blockedUntil: row.blockedUntil ?? null } : null;
    }

    async block(scopeKey, until) {
        const moveLater = () =>
            this.model.updateMany({
                where: {
                    scopeKey,
                    OR: [
                        { blockedUntil: null },
                        { blockedUntil: { lt: until } },
                    ],
                },
                data: { blockedUntil: until },
            });

        const { count } = await moveLater();
        if (count > 0) return;
        try {
            await this.model.create({
                data: {
                    scopeKey,
                    blockedUntil: until,
                    slotEpoch: null,
                    slotCount: 0,
                },
            });
        } catch (error) {
            // The row exists: it is already later, or a parallel writer
            // created it first. One more conditional update settles it.
            if (!isUniqueConflict(error)) throw error;
            await moveLater();
        }
    }

    async reserveSlot(scopeKey, { notBefore, intervalMs }) {
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            let row;
            try {
                row = await this.model.upsert({
                    where: { scopeKey },
                    create: {
                        scopeKey,
                        blockedUntil: null,
                        slotEpoch: notBefore,
                        slotCount: 1,
                    },
                    update: { slotCount: { increment: 1 } },
                });
            } catch (error) {
                if (isUniqueConflict(error) && attempt < MAX_ATTEMPTS) continue;
                throw error;
            }

            const slot = slotOf(row, intervalMs);
            if (slot !== null && slot >= notBefore.getTime()) {
                return new Date(slot);
            }

            // The sequence is stale (the backlog drained). Restart it at
            // notBefore, but only if no other caller took a ticket since.
            const { count } = await this.model.updateMany({
                where: {
                    scopeKey,
                    slotEpoch: row.slotEpoch ?? null,
                    slotCount: row.slotCount,
                },
                data: { slotEpoch: notBefore, slotCount: 1 },
            });
            if (count === 1) return new Date(notBefore.getTime());
        }
        // Heavy contention. The caller still adds jitter.
        return new Date(notBefore.getTime());
    }
}

// The ticket of this caller is slotCount - 1.
function slotOf(row, intervalMs) {
    const epoch = toMs(row?.slotEpoch);
    if (epoch === null) return null;
    return epoch + (Number(row.slotCount) - 1) * intervalMs;
}

function toMs(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'object' && value.$date !== undefined) {
        value =
            typeof value.$date === 'object' && value.$date.$numberLong
                ? Number(value.$date.$numberLong)
                : value.$date;
    }
    const ms = new Date(value).getTime();
    return Number.isNaN(ms) ? null : ms;
}

module.exports = { RateLimitStateRepositoryPrisma, slotOf, toMs };
