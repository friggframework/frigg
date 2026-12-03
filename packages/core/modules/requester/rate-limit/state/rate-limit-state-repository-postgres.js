const {
    RateLimitStateRepositoryInterface,
} = require('./rate-limit-state-repository-interface');
const { slotStepMs } = require('./rate-limit-state-repository-memory');

/**
 * PostgreSQL. Each write is one INSERT ... ON CONFLICT DO UPDATE statement.
 * PostgreSQL locks the row for the update and evaluates the SET on the
 * newest row version, so concurrent workers each get their own slot and a
 * block only moves later. `scopeKey` is the primary key, so there is no id
 * sequence to spend and no unique-violation retry.
 */
class RateLimitStateRepositoryPostgres extends RateLimitStateRepositoryInterface {
    constructor({ prisma } = {}) {
        super();
        this.prisma = prisma ?? require('../../../../database/prisma').prisma;
    }

    async read(scopeKey) {
        const rows = await this.prisma.$queryRaw`
            SELECT "blockedUntil" FROM "RateLimitScope"
            WHERE "scopeKey" = ${scopeKey}`;
        if (rows.length === 0) return null;
        const value = rows[0].blockedUntil;
        return { blockedUntil: value ? new Date(value) : null };
    }

    async block(scopeKey, until) {
        await this.prisma.$executeRaw`
            INSERT INTO "RateLimitScope"
                ("scopeKey", "blockedUntil", "createdAt", "updatedAt")
            VALUES (${scopeKey}, ${until}, NOW(), NOW())
            ON CONFLICT ("scopeKey") DO UPDATE SET
                "blockedUntil" = GREATEST(
                    "RateLimitScope"."blockedUntil",
                    EXCLUDED."blockedUntil"
                ),
                "updatedAt" = NOW()`;
    }

    async reserveSlot(scopeKey, { notBefore, intervalMs }) {
        const step = BigInt(slotStepMs(intervalMs));
        const notBeforeMs = BigInt(notBefore.getTime());
        const rows = await this.prisma.$queryRaw`
            INSERT INTO "RateLimitScope"
                ("scopeKey", "nextSlotMs", "createdAt", "updatedAt")
            VALUES (${scopeKey}, ${notBeforeMs + step}, NOW(), NOW())
            ON CONFLICT ("scopeKey") DO UPDATE SET
                "nextSlotMs" = GREATEST(
                    COALESCE("RateLimitScope"."nextSlotMs", 0),
                    ${notBeforeMs}
                ) + ${step},
                "updatedAt" = NOW()
            RETURNING "nextSlotMs"`;
        return new Date(Number(rows[0].nextSlotMs) - Number(step));
    }
}

module.exports = { RateLimitStateRepositoryPostgres };
