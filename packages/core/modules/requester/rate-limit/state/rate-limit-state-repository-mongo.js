const {
    RateLimitStateRepositoryInterface,
    SLOTS_FULL,
    STATE_RETENTION_MS,
    STATE_TABLE,
    callStepMs,
    computeCallSlot,
    slotStepMs,
} = require('./rate-limit-state-repository-interface');

// Rounds of the two atomic commands below. A round only fails when another
// worker moved the state between them, and then that worker got a slot.
const MAX_ATTEMPTS = 5;
const DUPLICATE_KEY = 11000;
const TTL_INDEX = 'RateLimitState_expiresAt_ttl';
const INDEX_OPTIONS_CONFLICT = 85;
// After a failed index command, wait this long before the next try, so a
// user without the index privilege does not send one command per write.
const TTL_INDEX_RETRY_MS = 10 * 60 * 1000;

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

const asDate = (ms) => ({ $date: new Date(ms).toISOString() });

// No block now: the field is missing, null, or not later than `nowMs`.
const notBlockedAt = (nowMs) => ({
    $or: [{ blockedUntil: null }, { blockedUntil: { $lte: nowMs } }],
});

/**
 * MongoDB and DocumentDB: one document of the `RateLimitState` collection for
 * each scope key, `_id` = the scope key. Raw commands only (DocumentDB does
 * not accept every command shape that Prisma's Mongo engine sends), and only
 * classic update operators (`$inc`, `$set`, `$max`): no update pipeline, no
 * `$expr`, no `$$NOW`.
 *
 * - block: one update with `$max`, upsert.
 * - reserveSlot and reserveCallSlot: a findAndModify that `$inc`s a sequence
 *   that is still ahead, else one that restarts a stale or missing one
 *   (upsert). Each successful command hands out one distinct slot. Under
 *   load the sequence stays ahead, so every caller takes the `$inc` path and
 *   none loses its slot to another. Only when both miss (another worker
 *   moved the sequence between them) does the caller try again.
 *
 * A TTL index on `expiresAt` deletes old documents. The Prisma schema
 * declares the index by name (so `prisma db push` keeps it), but Prisma
 * cannot set `expireAfterSeconds`. So on its first write in each process the
 * store creates the TTL index, or, when `db push` already made a plain index
 * with that name, makes it a TTL index with `collMod`.
 */
class RateLimitStateRepositoryMongo extends RateLimitStateRepositoryInterface {
    /**
     * @param {Object} [options]
     * @param {Object} [options.prisma]
     */
    constructor({ prisma, now = Date.now } = {}) {
        super();
        this.prisma = prisma ?? require('../../../../database/prisma').prisma;
        this.now = now;
        this._ttlIndex = null;
        this._ttlIndexRetryAt = 0;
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

    // An upsert that races another upsert on the same _id can fail with a
    // duplicate key error: the document now exists, and the filter did not
    // match it. That is a miss, not an error.
    async _upsert(command) {
        try {
            return await this._command(command);
        } catch (error) {
            if (isDuplicateKey(error)) return null;
            throw error;
        }
    }

    _ensureTtlIndex() {
        if (this._ttlIndex || this.now() < this._ttlIndexRetryAt) return;
        this._ttlIndex = this._createTtlIndex().catch(() => {
            // Try again later; old documents only take space until then.
            this._ttlIndex = null;
            this._ttlIndexRetryAt = this.now() + TTL_INDEX_RETRY_MS;
        });
    }

    async _createTtlIndex() {
        try {
            await this._command({
                createIndexes: STATE_TABLE,
                indexes: [
                    {
                        key: { expiresAt: 1 },
                        name: TTL_INDEX,
                        expireAfterSeconds: 0,
                        // DocumentDB builds in the foreground unless told
                        // otherwise, which blocks writes to the collection.
                        background: true,
                    },
                ],
            });
        } catch (error) {
            if (!isIndexOptionsConflict(error)) throw error;
            // `prisma db push` made the index without a TTL.
            await this._command({
                collMod: STATE_TABLE,
                index: { name: TTL_INDEX, expireAfterSeconds: 0 },
            });
        }
    }

    async read({ scopeKey }) {
        const result = await this._command({
            find: STATE_TABLE,
            filter: { _id: String(scopeKey) },
            projection: { blockedUntil: 1 },
            limit: 1,
        });
        const ms = toNumber(result?.cursor?.firstBatch?.[0]?.blockedUntil);
        return { blockedUntil: ms === null ? null : new Date(ms) };
    }

    async block({ scopeKey }, until) {
        this._ensureTtlIndex();
        const untilMs = until.getTime();
        const update = {
            update: STATE_TABLE,
            updates: [
                {
                    q: { _id: String(scopeKey) },
                    u: {
                        $max: {
                            blockedUntil: untilMs,
                            expiresAt: asDate(untilMs + STATE_RETENTION_MS),
                        },
                    },
                    upsert: true,
                },
            ],
        };
        // A raced first insert: the document exists now, so the second try
        // updates it.
        if ((await this._upsert(update)) === null) await this._command(update);
    }

    async reserveSlot({ scopeKey }, { notBefore, notAfter, intervalMs }) {
        this._ensureTtlIndex();
        const _id = String(scopeKey);
        const step = slotStepMs(intervalMs);
        const notBeforeMs = notBefore.getTime();
        const notAfterMs = notAfter ? notAfter.getTime() : undefined;
        if (notAfterMs !== undefined && notBeforeMs > notAfterMs) {
            return SLOTS_FULL;
        }
        const ahead =
            notAfterMs === undefined
                ? { $gte: notBeforeMs }
                : { $gte: notBeforeMs, $lte: notAfterMs };
        const expiresAt = asDate(
            Math.max(notBeforeMs, notAfterMs ?? 0) + step + STATE_RETENTION_MS
        );
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            const advanced = await this._command({
                findAndModify: STATE_TABLE,
                query: { _id, nextSlotMs: ahead },
                update: { $inc: { nextSlotMs: step }, $max: { expiresAt } },
                fields: { nextSlotMs: 1 },
                new: false,
            });
            const slot = toNumber(advanced?.value?.nextSlotMs);
            if (slot !== null) return new Date(slot);

            const restarted = await this._upsert({
                findAndModify: STATE_TABLE,
                query: {
                    _id,
                    $or: [
                        { nextSlotMs: null },
                        { nextSlotMs: { $lt: notBeforeMs } },
                    ],
                },
                update: {
                    $set: { nextSlotMs: notBeforeMs + step },
                    $max: { expiresAt },
                },
                fields: { _id: 1 },
                new: false,
                upsert: true,
            });
            if (matched(restarted)) return new Date(notBeforeMs);

            // Neither matched: the sequence is past notAfter, or another
            // worker moved it between the two commands.
            if (notAfterMs !== undefined) {
                const next = toNumber(
                    (await this._find(_id, { nextSlotMs: 1 }))?.nextSlotMs
                );
                if (next !== null && next > notAfterMs) return SLOTS_FULL;
            }
        }
        throw new Error(
            `rate-limit slot for ${scopeKey} not reserved after ${MAX_ATTEMPTS} attempts`
        );
    }

    /**
     * GCRA without compare-and-set. While the key is not blocked:
     * - the sequence is ahead of now and within the horizon: `$inc` it by one
     *   step. The old value is the caller's slot (less the tolerance).
     * - it is missing or behind now: restart it at now (upsert).
     * A key blocked past now is rare: the caller reads the block and takes a
     * slot on that exact block value, the same two ways.
     */
    async reserveCallSlot(
        { scopeKey },
        { nowMs, intervalMs, toleranceMs = 0, horizonMs }
    ) {
        this._ensureTtlIndex();
        const _id = String(scopeKey);
        const step = callStepMs(intervalMs);
        const tolerance = Math.max(0, toleranceMs);
        const options = {
            nowMs,
            intervalMs,
            toleranceMs: tolerance,
            horizonMs,
        };
        const expiresAt = asDate(
            nowMs + horizonMs + tolerance + step + STATE_RETENTION_MS
        );
        let blockFilter = notBlockedAt(nowMs);
        let startMs = nowMs;
        let call;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            // slot = max(start, next - tolerance) <= now + horizon
            const advanced = await this._command({
                findAndModify: STATE_TABLE,
                query: {
                    _id,
                    ...blockFilter,
                    nextCallMs: {
                        $gte: startMs,
                        $lte: nowMs + horizonMs + tolerance,
                    },
                },
                update: { $inc: { nextCallMs: step }, $max: { expiresAt } },
                fields: { nextCallMs: 1 },
                new: false,
            });
            const next = toNumber(advanced?.value?.nextCallMs);
            if (next !== null) {
                return { slotMs: Math.max(startMs, next - tolerance) };
            }

            if (startMs <= nowMs + horizonMs) {
                const restarted = await this._upsert({
                    findAndModify: STATE_TABLE,
                    query: {
                        _id,
                        ...blockFilter,
                        $and: [
                            {
                                $or: [
                                    { nextCallMs: null },
                                    { nextCallMs: { $lt: startMs } },
                                ],
                            },
                        ],
                    },
                    update: {
                        $set: { nextCallMs: startMs + step },
                        $max: { expiresAt },
                    },
                    fields: { _id: 1 },
                    new: false,
                    // A blocked key has a document: never insert for it.
                    upsert: startMs === nowMs,
                });
                if (matched(restarted)) return { slotMs: startMs };
            }

            // Both missed: past the horizon, blocked, or raced. Read the state.
            const doc = await this._find(_id, {
                nextCallMs: 1,
                blockedUntil: 1,
            });
            const blockedUntil = toNumber(doc?.blockedUntil);
            call = computeCallSlot(
                { nextCallMs: toNumber(doc?.nextCallMs), blockedUntil },
                options
            );
            if (!call.fits) return { full: true, nextAtMs: call.slotMs };
            if (blockedUntil !== null && blockedUntil > nowMs) {
                // Take a slot on this exact block. A new block changes it,
                // and the next round reads that one.
                blockFilter = { blockedUntil };
                startMs = blockedUntil;
            } else {
                blockFilter = notBlockedAt(nowMs);
                startMs = nowMs;
            }
        }
        // Lost every round to other workers: the key is busy. Defer.
        return { full: true, nextAtMs: (call?.slotMs ?? nowMs) + 1 };
    }

    async _find(_id, projection) {
        const result = await this._command({
            find: STATE_TABLE,
            filter: { _id },
            projection,
            limit: 1,
        });
        return result?.cursor?.firstBatch?.[0] ?? null;
    }
}

function isDuplicateKey(error) {
    return (
        error?.code === DUPLICATE_KEY ||
        /E11000|duplicate key/i.test(String(error?.message ?? ''))
    );
}

function isIndexOptionsConflict(error) {
    return (
        error?.code === INDEX_OPTIONS_CONFLICT ||
        /IndexOptionsConflict|same name but different options/i.test(
            String(error?.message ?? '')
        )
    );
}

// A findAndModify matched a document, or inserted one.
function matched(result) {
    if (!result) return false;
    if (result.value) return true;
    const last = result.lastErrorObject;
    return Boolean(last?.updatedExisting || last?.upserted);
}

module.exports = {
    RateLimitStateRepositoryMongo,
    TTL_INDEX,
    TTL_INDEX_RETRY_MS,
    toNumber,
};
