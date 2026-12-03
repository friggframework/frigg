const {
    RateLimitStateRepositoryInterface,
    SLOTS_FULL,
    STATE_FIELD,
    stateMemberName,
} = require('./rate-limit-state-repository-interface');
const { slotStepMs } = require('./rate-limit-state-repository-memory');

const toEntityId = (entityId) => {
    const id = Number(entityId);
    return Number.isSafeInteger(id) && id > 0 ? id : undefined;
};

/**
 * PostgreSQL: the state is in the `data` JSONB column of "Entity". Each write
 * is one UPDATE statement. PostgreSQL locks the row and evaluates the SET on
 * the newest row version, so concurrent workers each get their own slot and a
 * block only moves later. The UPDATE writes only `data`; it does not touch
 * `updatedAt`.
 */
class RateLimitStateRepositoryPostgres extends RateLimitStateRepositoryInterface {
    constructor({ prisma } = {}) {
        super();
        this.prisma = prisma ?? require('../../../../database/prisma').prisma;
    }

    async read({ entityId, scopeKey }) {
        const id = toEntityId(entityId);
        if (id === undefined) return null;
        const member = stateMemberName(scopeKey);
        const rows = await this.prisma.$queryRaw`
            SELECT ("data" -> ${STATE_FIELD}::text -> ${member}::text
                    ->> 'blockedUntil')::bigint AS "blockedUntil"
            FROM "Entity" WHERE "id" = ${id}`;
        if (rows.length === 0) return null;
        const value = rows[0].blockedUntil;
        return {
            blockedUntil: value === null ? null : new Date(Number(value)),
        };
    }

    async block({ entityId, scopeKey }, until) {
        const id = toEntityId(entityId);
        if (id === undefined) return;
        const member = stateMemberName(scopeKey);
        const untilMs = BigInt(until.getTime());
        await this.prisma.$executeRaw`
            UPDATE "Entity" SET "data" =
                COALESCE("data", '{}'::jsonb) || jsonb_build_object(
                    ${STATE_FIELD}::text,
                    COALESCE("data" -> ${STATE_FIELD}::text, '{}'::jsonb)
                    || jsonb_build_object(
                        ${member}::text,
                        COALESCE("data" -> ${STATE_FIELD}::text -> ${member}::text, '{}'::jsonb)
                        || jsonb_build_object('blockedUntil', GREATEST(
                            COALESCE(("data" -> ${STATE_FIELD}::text -> ${member}::text
                                      ->> 'blockedUntil')::bigint, 0),
                            ${untilMs}::bigint
                        ))
                    )
                )
            WHERE "id" = ${id}
              AND ("data" IS NULL OR jsonb_typeof("data") = 'object')`;
    }

    async reserveSlot(
        { entityId, scopeKey },
        { notBefore, notAfter, intervalMs }
    ) {
        const id = toEntityId(entityId);
        if (id === undefined) return null;
        const member = stateMemberName(scopeKey);
        const step = BigInt(slotStepMs(intervalMs));
        const notBeforeMs = BigInt(notBefore.getTime());
        // No limit: the largest bigint, so the WHERE always passes.
        const notAfterMs = notAfter
            ? BigInt(notAfter.getTime())
            : 9223372036854775807n;
        const rows = await this.prisma.$queryRaw`
            UPDATE "Entity" SET "data" =
                COALESCE("data", '{}'::jsonb) || jsonb_build_object(
                    ${STATE_FIELD}::text,
                    COALESCE("data" -> ${STATE_FIELD}::text, '{}'::jsonb)
                    || jsonb_build_object(
                        ${member}::text,
                        COALESCE("data" -> ${STATE_FIELD}::text -> ${member}::text, '{}'::jsonb)
                        || jsonb_build_object('nextSlotMs', GREATEST(
                            COALESCE(("data" -> ${STATE_FIELD}::text -> ${member}::text
                                      ->> 'nextSlotMs')::bigint, 0),
                            ${notBeforeMs}::bigint
                        ) + ${step}::bigint)
                    )
                )
            WHERE "id" = ${id}
              AND ("data" IS NULL OR jsonb_typeof("data") = 'object')
              AND GREATEST(
                    COALESCE(("data" -> ${STATE_FIELD}::text -> ${member}::text
                              ->> 'nextSlotMs')::bigint, 0),
                    ${notBeforeMs}::bigint
                  ) <= ${notAfterMs}::bigint
            RETURNING ("data" -> ${STATE_FIELD}::text -> ${member}::text
                       ->> 'nextSlotMs')::bigint AS "nextSlotMs"`;
        if (rows.length > 0) {
            return new Date(Number(rows[0].nextSlotMs) - Number(step));
        }
        // No row: the entity is gone, its data is not a JSON object (an
        // encrypted value), or every slot up to notAfter is taken.
        const exists = await this.prisma.$queryRaw`
            SELECT 1 AS "found" FROM "Entity" WHERE "id" = ${id}
              AND ("data" IS NULL OR jsonb_typeof("data") = 'object')`;
        return exists.length > 0 ? SLOTS_FULL : null;
    }
}

module.exports = { RateLimitStateRepositoryPostgres };
