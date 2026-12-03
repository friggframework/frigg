/**
 * The shared rate-limit store (Entity.data) against real databases, with
 * parallel workers. Each worker is its own Prisma client, like a separate
 * Lambda container.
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
const SCOPE = 'acme:credential:1';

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
        missingId: '0123456789abcdef01234567',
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
        missingId: '2147483000',
    },
].filter(Boolean);

const run =
    adapters.length > 0
        ? describe.each(adapters)
        : describe.skip.each([{ name: 'no database URL set' }]);

run(
    'rate-limit state in Entity.data on a real database ($name)',
    ({ client, Repository, missingId }) => {
        let clients;
        let repos;
        let entity;
        let loc;
        const created = [];

        beforeAll(async () => {
            clients = Array.from({ length: WORKERS }, () => client());
            await Promise.all(clients.map((c) => c.$connect()));
            repos = clients.map((prisma) => new Repository({ prisma }));
        });

        afterAll(async () => {
            await clients[0].entity.deleteMany({
                where: { id: { in: created } },
            });
            await Promise.all(clients.map((c) => c.$disconnect()));
        });

        beforeEach(async () => {
            entity = await clients[0].entity.create({
                data: {
                    name: 'dbtest',
                    moduleName: 'acme',
                    data: { other: 'kept' },
                },
            });
            created.push(entity.id);
            loc = { entityId: String(entity.id), scopeKey: SCOPE };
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

        const reserveAll = (notBefore) =>
            fanOut((repo) =>
                repo.reserveSlot(loc, { notBefore, intervalMs: INTERVAL })
            );

        it('reads no block for an entity without state', async () => {
            expect(await repos[0].read(loc)).toEqual({ blockedUntil: null });
        });

        it('has no state for an entity that does not exist', async () => {
            const gone = { entityId: missingId, scopeKey: SCOPE };
            expect(await repos[0].read(gone)).toBeNull();
            await repos[0].block(gone, new Date(Date.now() + 1_000));
            expect(
                await repos[0].reserveSlot(gone, {
                    notBefore: new Date(),
                    intervalMs: INTERVAL,
                })
            ).toBeNull();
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

        it('keeps scope keys apart, and accepts dots in a key', async () => {
            const other = { entityId: loc.entityId, scopeKey: 'acme.v2:app' };
            const until = new Date(Date.now() + 3_000);
            await repos[0].block(other, until);
            expect(await repos[1].read(other)).toEqual({ blockedUntil: until });
            expect(await repos[1].read(loc)).toEqual({ blockedUntil: null });
        });

        it('keeps the other fields of Entity.data, and does not touch updatedAt', async () => {
            await repos[0].reserveSlot(loc, {
                notBefore: new Date(),
                intervalMs: INTERVAL,
            });
            await repos[1].block(loc, new Date(Date.now() + 1_000));

            const row = await clients[0].entity.findUnique({
                where: { id: entity.id },
            });

            expect(row.data.other).toBe('kept');
            expect(Object.keys(row.data.friggRateLimit)).toEqual([
                'acme:credential:1',
            ]);
            expect(row.data.friggRateLimit['acme:credential:1']).toEqual({
                blockedUntil: expect.any(Number),
                nextSlotMs: expect.any(Number),
            });
            expect(row.updatedAt).toEqual(entity.updatedAt);
        });
    }
);
