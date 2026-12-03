/**
 * The shared rate-limit store against real databases, with parallel workers.
 * Each worker is its own Prisma client, like a separate Lambda container.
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

const MONGO_URL = process.env.RATE_LIMIT_STATE_PARITY_MONGO_URL;
const POSTGRES_URL = process.env.RATE_LIMIT_STATE_PARITY_POSTGRES_URL;

const WORKERS = 10;
const PER_WORKER = 5;
const INTERVAL = 100;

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
    },
].filter(Boolean);

const run =
    adapters.length > 0
        ? describe.each(adapters)
        : describe.skip.each([{ name: 'no database URL set' }]);

run(
    'rate-limit state on a real database ($name)',
    ({ name, client, Repository }) => {
        let clients;
        let repos;
        let key;
        let keyCount = 0;

        beforeAll(async () => {
            clients = Array.from({ length: WORKERS }, () => client());
            await Promise.all(clients.map((c) => c.$connect()));
            repos = clients.map((prisma) => new Repository({ prisma }));
        });

        afterAll(async () => {
            await clients[0].rateLimitScope.deleteMany({
                where: { scopeKey: { startsWith: 'dbtest:' } },
            });
            await Promise.all(clients.map((c) => c.$disconnect()));
        });

        beforeEach(() => {
            keyCount += 1;
            key = `dbtest:${Date.now()}:${keyCount}`;
        });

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

        const contiguous = (count) =>
            Array.from({ length: count }, (_, i) => i * INTERVAL);

        it('reads nothing for an unknown key', async () => {
            expect(await repos[0].read(key)).toBeNull();
        });

        it('gives every parallel reservation on a new key its own slot', async () => {
            const notBefore = new Date(Date.now() + 5_000);
            const slots = await fanOut((repo) =>
                repo.reserveSlot(key, { notBefore, intervalMs: INTERVAL })
            );
            expect(offsets(slots, notBefore)).toEqual(
                contiguous(WORKERS * PER_WORKER)
            );
        });

        it('gives every parallel reservation its own slot after the sequence went stale', async () => {
            await repos[0].reserveSlot(key, {
                notBefore: new Date(Date.now() - 600_000),
                intervalMs: INTERVAL,
            });
            const notBefore = new Date(Date.now() + 5_000);
            const slots = await fanOut((repo) =>
                repo.reserveSlot(key, { notBefore, intervalMs: INTERVAL })
            );
            expect(offsets(slots, notBefore)).toEqual(
                contiguous(WORKERS * PER_WORKER)
            );
        });

        it('gives every parallel reservation its own slot on a row that a block made', async () => {
            await repos[0].block(key, new Date(Date.now() + 1_000));
            const notBefore = new Date(Date.now() + 5_000);
            const slots = await fanOut((repo) =>
                repo.reserveSlot(key, { notBefore, intervalMs: INTERVAL })
            );
            expect(offsets(slots, notBefore)).toEqual(
                contiguous(WORKERS * PER_WORKER)
            );
        });

        it('never hands out the same slot in a long parallel stream', async () => {
            const notBefore = new Date(Date.now() + 5_000);
            const slots = [];
            for (let round = 0; round < 10; round++) {
                slots.push(
                    ...(await fanOut((repo) =>
                        repo.reserveSlot(key, {
                            notBefore,
                            intervalMs: INTERVAL,
                        })
                    ))
                );
            }
            const ms = slots.map((d) => d.getTime());
            expect(new Set(ms).size).toBe(ms.length);
        });

        it('keeps the latest of parallel blocks, in one row', async () => {
            const base = Date.now() + 10_000;
            await fanOut((repo) =>
                repo.block(
                    key,
                    new Date(base + Math.floor(Math.random() * 1_000))
                )
            );
            const latest = new Date(base + 5_000);
            await repos[3].block(key, latest);
            await repos[4].block(key, new Date(base));

            expect(await repos[0].read(key)).toEqual({ blockedUntil: latest });
            expect(
                await clients[0].rateLimitScope.count({
                    where: { scopeKey: key },
                })
            ).toBe(1);
        });

        // DocumentDB deploys may not run `prisma db push`. The key is the _id,
        // so a collection with no index still holds one document per key.
        (name === 'mongo' ? it : it.skip)(
            'keeps one document per key in a collection with no index',
            async () => {
                await clients[0]
                    .$runCommandRaw({ drop: 'RateLimitScope' })
                    .catch(() => {});
                const notBefore = new Date(Date.now() + 5_000);
                const slots = await fanOut((repo) =>
                    repo.reserveSlot(key, { notBefore, intervalMs: INTERVAL })
                );
                await fanOut((repo) =>
                    repo.block(key, new Date(Date.now() + 1_000))
                );
                expect(offsets(slots, notBefore)).toEqual(
                    contiguous(WORKERS * PER_WORKER)
                );
                const count = await clients[0].$runCommandRaw({
                    count: 'RateLimitScope',
                    query: { _id: key },
                });
                expect(count.n).toBe(1);
            }
        );

        it('writes rows that the Prisma model can read', async () => {
            await repos[0].reserveSlot(key, {
                notBefore: new Date(),
                intervalMs: INTERVAL,
            });
            await repos[1].block(key, new Date(Date.now() + 1_000));

            const row = await clients[0].rateLimitScope.findUnique({
                where: { scopeKey: key },
            });

            expect(row).toMatchObject({ scopeKey: key });
            expect(row.updatedAt).toBeInstanceOf(Date);
            expect(row.createdAt).toBeInstanceOf(Date);
            expect(row.blockedUntil).toBeInstanceOf(Date);
        });
    }
);
