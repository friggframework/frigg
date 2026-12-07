/**
 * The shared rate-limit store (the RateLimitState table) against real
 * databases, with parallel workers. Each worker is its own Prisma client,
 * like a separate Lambda container.
 *
 * Skipped unless a database URL is set:
 * - RATE_LIMIT_STATE_PARITY_MONGO_URL (a replica set) runs the Mongo adapter,
 *   which MongoDB and DocumentDB both use.
 * - RATE_LIMIT_STATE_PARITY_POSTGRES_URL (prisma-postgresql migrations
 *   applied) runs the PostgreSQL adapter.
 */
const {
    RateLimitStateRepositoryMongo,
} = require('./rate-limit-state-repository-mongo');
const {
    RateLimitStateRepositoryPostgres,
} = require('./rate-limit-state-repository-postgres');

const { SLOTS_FULL } = require('./rate-limit-state-repository-interface');

const MONGO_URL = process.env.RATE_LIMIT_STATE_PARITY_MONGO_URL;
const POSTGRES_URL = process.env.RATE_LIMIT_STATE_PARITY_POSTGRES_URL;

const WORKERS = 10;
const PER_WORKER = 5;
const INTERVAL = 100;
const PREFIX = `dbtest-${process.pid}-${Date.now()}`;

const numberOrNull = (value) =>
    value === null || value === undefined ? null : Number(value);

const adapters = [
    MONGO_URL && {
        name: 'mongo',
        client: () => {
            const {
                PrismaClient,
            } = require('../../../../generated/prisma-mongodb');
            return new PrismaClient({ datasourceUrl: MONGO_URL });
        },
        Repository: RateLimitStateRepositoryMongo,
        state: async (prisma, scopeKey) => {
            const result = await prisma.$runCommandRaw({
                find: 'RateLimitState',
                filter: { _id: scopeKey },
                limit: 1,
            });
            const doc = result?.cursor?.firstBatch?.[0];
            if (!doc) return null;
            const { toNumber } = require('./rate-limit-state-repository-mongo');
            return {
                blockedUntil: toNumber(doc.blockedUntil),
                nextSlotMs: toNumber(doc.nextSlotMs),
                nextCallMs: toNumber(doc.nextCallMs),
            };
        },
        cleanup: (prisma) =>
            prisma.$runCommandRaw({
                delete: 'RateLimitState',
                deletes: [{ q: { _id: { $regex: `^${PREFIX}` } }, limit: 0 }],
            }),
    },
    POSTGRES_URL && {
        name: 'postgres',
        client: () => {
            const {
                PrismaClient,
            } = require('../../../../generated/prisma-postgresql');
            return new PrismaClient({ datasourceUrl: POSTGRES_URL });
        },
        Repository: RateLimitStateRepositoryPostgres,
        state: async (prisma, scopeKey) => {
            const rows = await prisma.$queryRaw`
                SELECT "blockedUntil", "nextSlotMs", "nextCallMs"
                FROM "RateLimitState" WHERE "scopeKey" = ${scopeKey}`;
            if (rows.length === 0) return null;
            return {
                blockedUntil: numberOrNull(rows[0].blockedUntil),
                nextSlotMs: numberOrNull(rows[0].nextSlotMs),
                nextCallMs: numberOrNull(rows[0].nextCallMs),
            };
        },
        cleanup: (prisma) =>
            prisma.$executeRaw`
                DELETE FROM "RateLimitState"
                WHERE "scopeKey" LIKE ${`${PREFIX}%`}`,
    },
].filter(Boolean);

const run =
    adapters.length > 0
        ? describe.each(adapters)
        : describe.skip.each([{ name: 'no database URL set' }]);

run(
    'rate-limit state table on a real database ($name)',
    ({ name, client, Repository, state, cleanup }) => {
        let clients;
        let repos;
        let loc;
        let count = 0;

        beforeAll(async () => {
            clients = Array.from({ length: WORKERS }, () => client());
            await Promise.all(clients.map((c) => c.$connect()));
            repos = clients.map((prisma) => new Repository({ prisma }));
        });

        afterAll(async () => {
            await cleanup(clients[0]);
            await Promise.all(clients.map((c) => c.$disconnect()));
        });

        beforeEach(() => {
            count += 1;
            loc = { scopeKey: `${PREFIX}:acme:credential:${count}` };
        });

        const rowOf = (location = loc) => state(clients[0], location.scopeKey);

        // Every worker reserves PER_WORKER slots at once.
        const fanOut = (fn) =>
            Promise.all(
                repos.flatMap((repo) =>
                    Array.from({ length: PER_WORKER }, () => fn(repo))
                )
            );

        const offsets = (slots, notBefore) =>
            slots
                .map((d) => d.getTime() - notBefore.getTime())
                .sort((a, b) => a - b);

        const contiguous = (total) =>
            Array.from({ length: total }, (_, i) => i * INTERVAL);

        const reserveAll = (notBefore) =>
            fanOut((repo) =>
                repo.reserveSlot(loc, { notBefore, intervalMs: INTERVAL })
            );

        it('reads no block for a key without state', async () => {
            expect(await repos[0].read(loc)).toEqual({ blockedUntil: null });
        });

        it('gives every parallel reservation on a new key its own slot', async () => {
            const notBefore = new Date(Date.now() + 5_000);
            expect(offsets(await reserveAll(notBefore), notBefore)).toEqual(
                contiguous(WORKERS * PER_WORKER)
            );
        });

        it('gives every parallel reservation its own slot after the sequence went stale', async () => {
            await repos[0].reserveSlot(loc, {
                notBefore: new Date(Date.now() - 600_000),
                intervalMs: INTERVAL,
            });
            const notBefore = new Date(Date.now() + 5_000);
            expect(offsets(await reserveAll(notBefore), notBefore)).toEqual(
                contiguous(WORKERS * PER_WORKER)
            );
        });

        it('gives every parallel reservation its own slot after a block', async () => {
            await repos[0].block(loc, new Date(Date.now() + 1_000));
            const notBefore = new Date(Date.now() + 5_000);
            expect(offsets(await reserveAll(notBefore), notBefore)).toEqual(
                contiguous(WORKERS * PER_WORKER)
            );
        });

        it('never hands out the same slot in a long parallel stream', async () => {
            const notBefore = new Date(Date.now() + 5_000);
            const slots = [];
            for (let round = 0; round < 10; round++) {
                slots.push(...(await reserveAll(notBefore)));
            }
            const ms = slots.map((d) => d.getTime());
            expect(new Set(ms).size).toBe(ms.length);
        });

        it('takes no slot past notAfter, also in parallel', async () => {
            const notBefore = new Date(Date.now() + 5_000);
            const notAfter = new Date(notBefore.getTime() + 9 * INTERVAL);
            const results = await fanOut((repo) =>
                repo.reserveSlot(loc, {
                    notBefore,
                    notAfter,
                    intervalMs: INTERVAL,
                })
            );
            const taken = results.filter((r) => r instanceof Date);
            expect(offsets(taken, notBefore)).toEqual(contiguous(10));
            expect(results.filter((r) => r === SLOTS_FULL)).toHaveLength(
                WORKERS * PER_WORKER - 10
            );
            expect((await rowOf()).nextSlotMs).toBe(
                notBefore.getTime() + 10 * INTERVAL
            );
        });

        it('keeps the latest of parallel blocks', async () => {
            const base = Date.now() + 10_000;
            await fanOut((repo) =>
                repo.block(
                    loc,
                    new Date(base + Math.floor(Math.random() * 1_000))
                )
            );
            const latest = new Date(base + 5_000);
            await repos[3].block(loc, latest);
            await repos[4].block(loc, new Date(base));

            expect(await repos[0].read(loc)).toEqual({ blockedUntil: latest });
        });

        it('keeps scope keys apart, and accepts dots and dollars in a key', async () => {
            const other = { scopeKey: `${loc.scopeKey}.v2:$app` };
            const until = new Date(Date.now() + 3_000);
            await repos[0].block(other, until);
            expect(await repos[1].read(other)).toEqual({ blockedUntil: until });
            expect(await repos[1].read(loc)).toEqual({ blockedUntil: null });
        });

        describe('call slots (reserveCallSlot)', () => {
            const reserveCalls = (nowMs, horizonMs = 60_000) =>
                fanOut((repo) =>
                    repo.reserveCallSlot(loc, {
                        nowMs,
                        intervalMs: INTERVAL,
                        horizonMs,
                    })
                );
            const granted = (results) =>
                results
                    .filter((r) => r && typeof r.slotMs === 'number')
                    .map((r) => r.slotMs)
                    .sort((a, b) => a - b);

            it('gives every parallel caller on a new key a slot, one interval apart', async () => {
                const nowMs = Date.now();
                const results = await reserveCalls(nowMs);
                expect(granted(results)).toEqual(
                    contiguous(WORKERS * PER_WORKER).map((o) => nowMs + o)
                );
                expect((await rowOf()).nextCallMs).toBe(
                    nowMs + WORKERS * PER_WORKER * INTERVAL
                );
            });

            it('gives every parallel caller a slot while the sequence is ahead', async () => {
                const nowMs = Date.now();
                await repos[0].reserveCallSlot(loc, {
                    nowMs,
                    intervalMs: INTERVAL,
                    horizonMs: 60_000,
                });
                const results = await reserveCalls(nowMs);
                expect(granted(results)).toEqual(
                    contiguous(WORKERS * PER_WORKER).map(
                        (o) => nowMs + INTERVAL + o
                    )
                );
            });

            it('gives no slot before a block, and every caller one after it', async () => {
                const nowMs = Date.now();
                const until = nowMs + 2_000;
                await repos[0].block(loc, new Date(until));
                const slots = granted(await reserveCalls(nowMs));
                expect(slots).toEqual(
                    contiguous(WORKERS * PER_WORKER).map((o) => until + o)
                );
            });

            it('writes nothing when the slot is past the horizon', async () => {
                const nowMs = Date.now();
                await repos[0].reserveCallSlot(loc, {
                    nowMs,
                    intervalMs: 10_000,
                    horizonMs: 60_000,
                });
                const before = (await rowOf()).nextCallMs;

                const results = await reserveCalls(nowMs + 1, 1_000);

                expect(results.every((r) => r.full === true)).toBe(true);
                expect(results[0].nextAtMs).toBe(before);
                expect((await rowOf()).nextCallMs).toBe(before);
            });

            it('respects the burst tolerance', async () => {
                const nowMs = Date.now();
                const results = await Promise.all(
                    Array.from({ length: 6 }, (_, i) =>
                        repos[i].reserveCallSlot(loc, {
                            nowMs,
                            intervalMs: INTERVAL,
                            toleranceMs: 2 * INTERVAL,
                            horizonMs: 0,
                        })
                    )
                );
                // burst 3: three calls now, the rest past a zero horizon.
                expect(granted(results)).toEqual([nowMs, nowMs, nowMs]);
                expect(results.filter((r) => r.full)).toHaveLength(3);
            });
        });

        if (name === 'postgres') {
            it('keeps the table narrow: fillfactor 50 and only the primary key index', async () => {
                const [table] = await clients[0].$queryRaw`
                    SELECT reloptions FROM pg_class
                    WHERE relname = 'RateLimitState'`;
                expect(table.reloptions).toContain('fillfactor=50');
                const indexes = await clients[0].$queryRaw`
                    SELECT indexname FROM pg_indexes
                    WHERE tablename = 'RateLimitState'`;
                expect(indexes.map((i) => i.indexname)).toEqual([
                    'RateLimitState_pkey',
                ]);
            });

            it('deletes expired rows and keeps live ones', async () => {
                const old = { scopeKey: `${loc.scopeKey}:old` };
                await repos[0].block(old, new Date(Date.now() - 2 * 3_600_000));
                await repos[0].block(loc, new Date(Date.now() + 60_000));

                await repos[0].prune(Date.now());

                expect(await rowOf(old)).toBeNull();
                expect(await rowOf()).not.toBeNull();
            });

            it('keeps a row that a worker refreshes while prune runs', async () => {
                const key = `${loc.scopeKey}:refresh`;
                await repos[0].block(
                    { scopeKey: key },
                    new Date(Date.now() - 2 * 3_600_000)
                );
                let pruning;
                await clients[1].$transaction(async (tx) => {
                    // The worker holds the row lock with a fresh expiry...
                    await tx.$executeRaw`
                        UPDATE "RateLimitState"
                        SET "expiresAt" = ${BigInt(Date.now() + 3_600_000)}
                        WHERE "scopeKey" = ${key}`;
                    // ...while prune already picked the row as expired and
                    // waits for the lock.
                    pruning = repos[0].prune(Date.now());
                    await new Promise((resolve) => setTimeout(resolve, 300));
                });
                await pruning;

                expect(await rowOf({ scopeKey: key })).not.toBeNull();
            });
        }

        if (name === 'mongo') {
            it('has a TTL index on expiresAt after the first write', async () => {
                await repos[0].block(loc, new Date(Date.now() + 1_000));
                await repos[0]._ttlIndex;
                const result = await clients[0].$runCommandRaw({
                    listIndexes: 'RateLimitState',
                });
                const ttl = result.cursor.firstBatch.find(
                    (index) => index.name === 'RateLimitState_expiresAt_ttl'
                );
                expect(ttl).toMatchObject({
                    key: { expiresAt: 1 },
                    expireAfterSeconds: 0,
                });
            });

            it('keeps the TTL index when prisma db push made it plain', async () => {
                // What `prisma db push` makes from the schema: the index
                // with the same name, without expireAfterSeconds.
                await clients[0].$runCommandRaw({
                    dropIndexes: 'RateLimitState',
                    index: 'RateLimitState_expiresAt_ttl',
                });
                await clients[0].$runCommandRaw({
                    createIndexes: 'RateLimitState',
                    indexes: [
                        {
                            key: { expiresAt: 1 },
                            name: 'RateLimitState_expiresAt_ttl',
                        },
                    ],
                });
                const repo = new RateLimitStateRepositoryMongo({
                    prisma: clients[0],
                });
                await repo.block(loc, new Date(Date.now() + 1_000));
                await repo._ttlIndex;
                const result = await clients[0].$runCommandRaw({
                    listIndexes: 'RateLimitState',
                });
                const ttl = result.cursor.firstBatch.find(
                    (index) => index.name === 'RateLimitState_expiresAt_ttl'
                );
                expect(ttl).toMatchObject({
                    key: { expiresAt: 1 },
                    expireAfterSeconds: 0,
                });
            });
        }
    }
);
