const {
    RateLimitStateRepositoryInterface,
    SLOTS_FULL,
    STATE_RETENTION_MS,
    callStepMs,
    slotStepMs,
} = require('./rate-limit-state-repository-interface');

const PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const PRUNE_BATCH = 1_000;
const NO_LIMIT = 9223372036854775807n;

/**
 * PostgreSQL adapter: each write is one `INSERT ... ON CONFLICT DO UPDATE`, so
 * concurrent workers never share a slot. The table has fillfactor 50 and no
 * secondary index, so updates stay HOT.
 */
class RateLimitStateRepositoryPostgres extends RateLimitStateRepositoryInterface {
    constructor({ prisma, now = Date.now } = {}) {
        super();
        this.prisma = prisma ?? require('../../database/prisma').prisma;
        this.now = now;
        this._prunedAt = -Infinity;
    }

    async read({ scopeKey }) {
        const rows = await this.prisma.$queryRaw`
            SELECT "blockedUntil" FROM "RateLimitState"
            WHERE "scopeKey" = ${String(scopeKey)}`;
        const value = rows[0]?.blockedUntil;
        return {
            blockedUntil:
                value === null || value === undefined
                    ? null
                    : new Date(Number(value)),
        };
    }

    async block({ scopeKey }, until) {
        const untilMs = BigInt(until.getTime());
        const retention = BigInt(STATE_RETENTION_MS);
        await this.prisma.$executeRaw`
            INSERT INTO "RateLimitState" AS t
                ("scopeKey", "blockedUntil", "expiresAt")
            VALUES (${String(scopeKey)}, ${untilMs}, ${untilMs + retention})
            ON CONFLICT ("scopeKey") DO UPDATE SET
                "blockedUntil" = EXCLUDED."blockedUntil",
                "expiresAt" = GREATEST(t."expiresAt", EXCLUDED."expiresAt")
            WHERE t."blockedUntil" IS NULL
               OR t."blockedUntil" < EXCLUDED."blockedUntil"`;
        this._maybePrune();
    }

    async reserveSlot({ scopeKey }, { notBefore, notAfter, intervalMs }) {
        const step = BigInt(slotStepMs(intervalMs));
        const notBeforeMs = BigInt(notBefore.getTime());
        const notAfterMs = notAfter ? BigInt(notAfter.getTime()) : NO_LIMIT;
        if (notBeforeMs > notAfterMs) return SLOTS_FULL;
        const retention = BigInt(STATE_RETENTION_MS);
        const rows = await this.prisma.$queryRaw`
            INSERT INTO "RateLimitState" AS t
                ("scopeKey", "nextSlotMs", "expiresAt")
            VALUES (
                ${String(scopeKey)},
                ${notBeforeMs + step},
                ${notBeforeMs + step + retention}
            )
            ON CONFLICT ("scopeKey") DO UPDATE SET
                "nextSlotMs" =
                    GREATEST(COALESCE(t."nextSlotMs", 0), ${notBeforeMs}::bigint)
                    + ${step}::bigint,
                "expiresAt" = GREATEST(
                    t."expiresAt",
                    GREATEST(COALESCE(t."nextSlotMs", 0), ${notBeforeMs}::bigint)
                        + ${step}::bigint + ${retention}::bigint
                )
            WHERE GREATEST(COALESCE(t."nextSlotMs", 0), ${notBeforeMs}::bigint)
                  <= ${notAfterMs}::bigint
            RETURNING "nextSlotMs"`;
        this._maybePrune();
        if (rows.length === 0) return SLOTS_FULL;
        return new Date(Number(rows[0].nextSlotMs) - Number(step));
    }

    async reserveCallSlot(
        { scopeKey },
        { nowMs, intervalMs, toleranceMs = 0, horizonMs }
    ) {
        const key = String(scopeKey);
        const now = BigInt(Math.floor(nowMs));
        const step = BigInt(callStepMs(intervalMs));
        const tolerance = BigInt(Math.max(0, Math.floor(toleranceMs)));
        const horizon = BigInt(Math.max(0, Math.floor(horizonMs)));
        const retention = BigInt(STATE_RETENTION_MS);
        // RETURNING gives the new nextCallMs; the slot is derived from it.
        const rows = await this.prisma.$queryRaw`
            INSERT INTO "RateLimitState" AS t
                ("scopeKey", "nextCallMs", "expiresAt")
            VALUES (${key}, ${now + step}, ${now + step + retention})
            ON CONFLICT ("scopeKey") DO UPDATE SET
                "nextCallMs" = GREATEST(
                    COALESCE(t."nextCallMs", 0),
                    COALESCE(t."blockedUntil", 0),
                    ${now}::bigint
                ) + ${step}::bigint,
                "expiresAt" = GREATEST(
                    t."expiresAt",
                    GREATEST(
                        COALESCE(t."nextCallMs", 0),
                        COALESCE(t."blockedUntil", 0),
                        ${now}::bigint
                    ) + ${step}::bigint + ${retention}::bigint
                )
            WHERE GREATEST(
                    ${now}::bigint,
                    COALESCE(t."blockedUntil", 0),
                    GREATEST(
                        COALESCE(t."nextCallMs", 0),
                        COALESCE(t."blockedUntil", 0)
                    ) - ${tolerance}::bigint
                  ) <= ${now}::bigint + ${horizon}::bigint
            RETURNING GREATEST(
                    ${now}::bigint,
                    COALESCE("blockedUntil", 0),
                    "nextCallMs" - ${step}::bigint - ${tolerance}::bigint
                ) AS "slotMs"`;
        this._maybePrune();
        if (rows.length > 0) return { slotMs: Number(rows[0].slotMs) };
        // Past the horizon: nothing was written; read the next slot.
        const state = await this.prisma.$queryRaw`
            SELECT COALESCE("blockedUntil", 0) AS "blocked",
                   COALESCE("nextCallMs", 0) AS "tat"
            FROM "RateLimitState" WHERE "scopeKey" = ${key}`;
        const blocked = Number(state[0]?.blocked ?? 0);
        const tat = Math.max(Number(state[0]?.tat ?? 0), blocked);
        return {
            full: true,
            nextAtMs: Math.max(Number(now), blocked, tat - Number(tolerance)),
        };
    }

    /** Deletes expired rows at most every ten minutes; errors are ignored. */
    _maybePrune() {
        const now = this.now();
        if (now - this._prunedAt < PRUNE_INTERVAL_MS) return;
        this._prunedAt = now;
        Promise.resolve()
            .then(() => this.prune(now))
            .catch(() => {});
    }

    async prune(nowMs = this.now()) {
        const cutoff = BigInt(Math.floor(nowMs));
        // Re-check expiresAt: a row refreshed after the subquery must stay.
        return this.prisma.$executeRaw`
            DELETE FROM "RateLimitState" WHERE "scopeKey" IN (
                SELECT "scopeKey" FROM "RateLimitState"
                WHERE "expiresAt" < ${cutoff}
                LIMIT ${PRUNE_BATCH}
            ) AND "expiresAt" < ${cutoff}`;
    }
}

module.exports = { RateLimitStateRepositoryPostgres, PRUNE_INTERVAL_MS };
