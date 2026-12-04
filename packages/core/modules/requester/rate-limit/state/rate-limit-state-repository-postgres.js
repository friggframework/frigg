const {
    RateLimitStateRepositoryInterface,
    SLOTS_FULL,
    STATE_FIELD,
    stateMemberName,
} = require('./rate-limit-state-repository-interface');
const { slotStepMs } = require('./rate-limit-state-repository-memory');
const { callStepMs } = require('./rate-limit-state-repository-interface');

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
    /**
     * @param {Object} [options]
     * @param {Object} [options.prisma]
     * @param {boolean} [options.callSlots=true] false when the app encrypts
     *   an Entity field: updateEntity then writes `data` back as it read it,
     *   which would move `nextCallMs` back and give a slot twice.
     */
    constructor({ prisma, callSlots = true } = {}) {
        super();
        this.prisma = prisma ?? require('../../../../database/prisma').prisma;
        this.callSlots = callSlots;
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

    async reserveCallSlot(
        { entityId, scopeKey },
        { nowMs, intervalMs, toleranceMs = 0, horizonMs }
    ) {
        if (!this.callSlots) return null;
        const id = toEntityId(entityId);
        if (id === undefined) return null;
        const member = stateMemberName(scopeKey);
        const now = BigInt(Math.floor(nowMs));
        const step = BigInt(callStepMs(intervalMs));
        const tolerance = BigInt(Math.max(0, Math.floor(toleranceMs)));
        const horizon = BigInt(Math.max(0, Math.floor(horizonMs)));
        // tat = max(nextCallMs, blockedUntil); slot = max(now, blocked,
        // tat - tolerance). The SET and the WHERE read the newest row version
        // under the row lock, so each caller gets its own slot. RETURNING
        // sees the new nextCallMs: slot = max(now, blocked, new - step - tol).
        const rows = await this.prisma.$queryRaw`
            UPDATE "Entity" SET "data" =
                COALESCE("data", '{}'::jsonb) || jsonb_build_object(
                    ${STATE_FIELD}::text,
                    COALESCE("data" -> ${STATE_FIELD}::text, '{}'::jsonb)
                    || jsonb_build_object(
                        ${member}::text,
                        COALESCE("data" -> ${STATE_FIELD}::text -> ${member}::text, '{}'::jsonb)
                        || jsonb_build_object('nextCallMs', GREATEST(
                            COALESCE(("data" -> ${STATE_FIELD}::text -> ${member}::text
                                      ->> 'nextCallMs')::bigint, 0),
                            COALESCE(("data" -> ${STATE_FIELD}::text -> ${member}::text
                                      ->> 'blockedUntil')::bigint, 0),
                            ${now}::bigint
                        ) + ${step}::bigint)
                    )
                )
            WHERE "id" = ${id}
              AND ("data" IS NULL OR jsonb_typeof("data") = 'object')
              AND GREATEST(
                    ${now}::bigint,
                    COALESCE(("data" -> ${STATE_FIELD}::text -> ${member}::text
                              ->> 'blockedUntil')::bigint, 0),
                    GREATEST(
                        COALESCE(("data" -> ${STATE_FIELD}::text -> ${member}::text
                                  ->> 'nextCallMs')::bigint, 0),
                        COALESCE(("data" -> ${STATE_FIELD}::text -> ${member}::text
                                  ->> 'blockedUntil')::bigint, 0)
                    ) - ${tolerance}::bigint
                  ) <= ${now}::bigint + ${horizon}::bigint
            RETURNING GREATEST(
                    ${now}::bigint,
                    COALESCE(("data" -> ${STATE_FIELD}::text -> ${member}::text
                              ->> 'blockedUntil')::bigint, 0),
                    ("data" -> ${STATE_FIELD}::text -> ${member}::text
                     ->> 'nextCallMs')::bigint - ${step}::bigint - ${tolerance}::bigint
                ) AS "slotMs"`;
        if (rows.length > 0) return { slotMs: Number(rows[0].slotMs) };
        // No row: the entity is gone, its data is not a JSON object, or the
        // next slot is past the horizon. Read the slot for the retry time.
        const state = await this.prisma.$queryRaw`
            SELECT
                COALESCE(("data" -> ${STATE_FIELD}::text -> ${member}::text
                          ->> 'blockedUntil')::bigint, 0) AS "blocked",
                COALESCE(("data" -> ${STATE_FIELD}::text -> ${member}::text
                          ->> 'nextCallMs')::bigint, 0) AS "tat"
            FROM "Entity" WHERE "id" = ${id}
              AND ("data" IS NULL OR jsonb_typeof("data") = 'object')`;
        if (state.length === 0) return null;
        const blocked = Number(state[0].blocked);
        const tat = Math.max(Number(state[0].tat), blocked);
        return {
            full: true,
            nextAtMs: Math.max(Number(now), blocked, tat - Number(tolerance)),
        };
    }
}

module.exports = { RateLimitStateRepositoryPostgres };
