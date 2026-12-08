// Several workers (own pacer and client each) share one key through the real
// RateLimitState table. Needs RATE_LIMIT_STATE_PARITY_{MONGO,POSTGRES}_URL.
const { RateLimitPacer } = require('./pacer');
const {
    RateLimitStateRepositoryMongo,
} = require('../../../rate-limit/repositories/rate-limit-state-repository-mongo');
const {
    RateLimitStateRepositoryPostgres,
} = require('../../../rate-limit/repositories/rate-limit-state-repository-postgres');

const MONGO_URL = process.env.RATE_LIMIT_STATE_PARITY_MONGO_URL;
const POSTGRES_URL = process.env.RATE_LIMIT_STATE_PARITY_POSTGRES_URL;

const WORKERS = 4;
const CALLS_PER_WORKER = 5;
const LIMIT = 5;
const PER_MS = 1_000;

const adapters = [
    MONGO_URL && {
        name: 'mongo',
        client: () => {
            const {
                PrismaClient,
            } = require('../../../generated/prisma-mongodb');
            return new PrismaClient({ datasourceUrl: MONGO_URL });
        },
        Repository: RateLimitStateRepositoryMongo,
    },
    POSTGRES_URL && {
        name: 'postgres',
        client: () => {
            const {
                PrismaClient,
            } = require('../../../generated/prisma-postgresql');
            return new PrismaClient({ datasourceUrl: POSTGRES_URL });
        },
        Repository: RateLimitStateRepositoryPostgres,
    },
].filter(Boolean);

const run =
    adapters.length > 0
        ? describe.each(adapters)
        : describe.skip.each([{ name: 'no database URL set' }]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

run('shared pacing end to end ($name)', ({ client, Repository }) => {
    let clients;

    beforeAll(async () => {
        clients = Array.from({ length: WORKERS }, () => client());
        await Promise.all(clients.map((c) => c.$connect()));
    });

    afterAll(async () => {
        await Promise.all(clients.map((c) => c.$disconnect()));
    });

    // Each worker keeps the last call slot its store handed out.
    const workers = () =>
        clients.map((prisma) => {
            const store = new Repository({ prisma });
            const reserve = store.reserveCallSlot.bind(store);
            const worker = { lastSlotMs: undefined };
            store.reserveCallSlot = async (...args) => {
                const result = await reserve(...args);
                worker.lastSlotMs = result?.full ? undefined : result?.slotMs;
                return result;
            };
            worker.pacer = new RateLimitPacer({
                sharedStore: store,
                env: {},
                logger: { warn: jest.fn() },
                telemetry: { count: jest.fn() },
            });
            return worker;
        });

    // Asserts on the slots and waits the store hands out, not on timers.
    it('keeps all workers together inside the window', async () => {
        const scopeKey = `e2e-${process.pid}-${Date.now()}:credential:c1`;
        const policy = {
            shared: true,
            windows: [{ name: 'burst', limit: LIMIT, perMs: PER_MS }],
        };
        const grants = [];
        const deferred = [];

        // Each worker sends its calls one after another, like a Lambda
        // that works through its SQS batch.
        await Promise.all(
            workers().map(async (worker) => {
                for (let i = 0; i < CALLS_PER_WORKER; i += 1) {
                    worker.lastSlotMs = undefined;
                    const gate = await worker.pacer.acquire({
                        scopeKey,
                        policy,
                        budgetMs: 5_000,
                    });
                    if (!gate.granted) {
                        deferred.push(gate);
                        continue;
                    }
                    grants.push({
                        slotMs: worker.lastSlotMs,
                        sendAtMs: Date.now() + gate.waitMs,
                    });
                    await sleep(gate.waitMs);
                }
            })
        );

        expect(deferred).toEqual([]);
        expect(grants).toHaveLength(WORKERS * CALLS_PER_WORKER);
        // Every call waits for its own slot.
        for (const { slotMs, sendAtMs } of grants) {
            expect(slotMs).toEqual(expect.any(Number));
            expect(sendAtMs).toBeGreaterThanOrEqual(slotMs);
        }
        // The store gives one slot every PER_MS / LIMIT ms (no burst), across
        // all workers, so no window of PER_MS holds more than LIMIT slots.
        const slots = grants.map((g) => g.slotMs).sort((x, y) => x - y);
        for (let i = 1; i < slots.length; i += 1) {
            expect(slots[i] - slots[i - 1]).toBeGreaterThanOrEqual(
                PER_MS / LIMIT
            );
        }
    }, 30_000);

    it('stops every worker after one of them is blocked', async () => {
        const scopeKey = `e2e-block-${process.pid}-${Date.now()}:credential:c1`;
        const policy = { shared: true };
        const [first, ...others] = workers().map((w) => w.pacer);

        // One worker gets a 429 with Retry-After: 30.
        await first.block({
            scopeKey,
            policy,
            until: new Date(Date.now() + 30_000),
        });

        const gates = await Promise.all(
            others.map((pacer) =>
                pacer.acquire({ scopeKey, policy, budgetMs: 1_000 })
            )
        );
        for (const gate of gates) {
            expect(gate.granted).toBe(false);
            expect(gate.waitMs).toBeGreaterThan(29_000);
        }
    });
});
