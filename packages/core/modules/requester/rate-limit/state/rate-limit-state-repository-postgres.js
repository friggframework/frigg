const {
    RateLimitStateRepositoryInterface,
    SLOTS_FULL,
    STATE_RETENTION_MS,
    callStepMs,
    slotStepMs,
} = require('./rate-limit-state-repository-interface');

// Each process deletes expired rows at most this often.
const PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const PRUNE_BATCH = 1_000;
// No limit: the largest bigint, so a WHERE on it always passes.
const NO_LIMIT = 9223372036854775807n;

/**
 * PostgreSQL: one row of "RateLimitState" for each scope key. The table is
 * narrow, has no secondary index and a fillfactor of 50 (see its migration),
 * so the frequent updates stay HOT and vacuum has little to do. It is apart
 * from the business tables: a lock or a migration on "Entity" never stops a
 * paced call.
 *
 * Each write is one `INSERT ... ON CONFLICT DO UPDATE` statement. PostgreSQL
 * locks the row and evaluates the SET and the WHERE on the newest row
 * version, so concurrent workers each get their own slot and a block only
 * moves later. A conflict WHERE that is false writes nothing.
 */
class RateLimitStateRepositoryPostgres extends RateLimitStateRepositoryInterface {
    /**
     * @param {Object} [options]
     * @param {Object} [options.prisma]
     * @param {() => number} [options.now] the clock for the expiry delete
     */
    constructor({ prisma, now = Date.now } = {}) {
        super();
        this.prisma = prisma ?? require('../../../../database/prisma').prisma;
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
        // slot = max(nextSlotMs, notBefore); the row stores slot + step and
        // RETURNING gives it back. A new row starts at notBefore.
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
        // No row: every slot up to notAfter is taken.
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
        // tat = max(nextCallMs, blockedUntil); slot = max(now, blocked,
        // tat - tolerance). A new row has no block and no tat: slot = now.
        // RETURNING sees the new nextCallMs = max(tat, now) + step, so
        // slot = max(now, blocked, new - step - tolerance).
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
        // No row: the next slot is past the horizon. Read it for the retry
        // time; nothing was written.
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

    /**
     * Delete rows whose times all passed an hour ago, at most once every ten
     * minutes in each process. It never holds the caller: errors are ignored,
     * the next prune tries again.
     */
    _maybePrune() {
        const now = this.now();
        if (now - this._prunedAt < PRUNE_INTERVAL_MS) return;
        this._prunedAt = now;
        Promise.resolve()
            .then(() => this.prune(now))
            .catch(() => {});
    }

    /** Delete expired rows, up to one batch. @returns {Promise<number>} */
    async prune(nowMs = this.now()) {
        const cutoff = BigInt(Math.floor(nowMs));
        // The outer test is not redundant: when a worker refreshes a row
        // after the subquery picked it, PostgreSQL waits for that worker and
        // then tests the new row version again, so a live row stays.
        return this.prisma.$executeRaw`
            DELETE FROM "RateLimitState" WHERE "scopeKey" IN (
                SELECT "scopeKey" FROM "RateLimitState"
                WHERE "expiresAt" < ${cutoff}
                LIMIT ${PRUNE_BATCH}
            ) AND "expiresAt" < ${cutoff}`;
    }
}

module.exports = { RateLimitStateRepositoryPostgres, PRUNE_INTERVAL_MS };
