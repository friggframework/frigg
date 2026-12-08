/*
 * End to end: several worker processes (one pacer and one database client
 * each) call one provider key through the real RateLimitState table. The
 * provider counts the calls it gets; the test checks that the workers
 * together stay inside the module's window, with real timers.
 *
 * Needs the same URLs as the state repository suite:
 *   RATE_LIMIT_STATE_PARITY_MONGO_URL, RATE_LIMIT_STATE_PARITY_POSTGRES_URL
 */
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
// Timers can fire a little early or late; the store hands out exact slots.
const TIMER_SLACK_MS = 25;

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

    // Every call slot the store hands out, across workers.
    let slots;
    const recorded = (store) => {
        const reserve = store.reserveCallSlot.bind(store);
        store.reserveCallSlot = async (...args) => {
            const result = await reserve(...args);
            if (result && !result.full) slots.push(result.slotMs);
            return result;
        };
        return store;
    };

    const workers = () =>
        clients.map(
            (prisma) =>
                new RateLimitPacer({
                    sharedStore: recorded(new Repository({ prisma })),
                    env: {},
                    logger: { warn: jest.fn() },
                    telemetry: { count: jest.fn() },
                })
        );

    it('keeps all workers together inside the window', async () => {
        const scopeKey = `e2e-${process.pid}-${Date.now()}:credential:c1`;
        const policy = {
            shared: true,
            windows: [{ name: 'burst', limit: LIMIT, perMs: PER_MS }],
        };
        const provider = [];
        slots = [];
        const deferred = [];

        // Each worker sends its calls one after another, like a Lambda
        // that works through its SQS batch.
        await Promise.all(
            workers().map(async (pacer) => {
                for (let i = 0; i < CALLS_PER_WORKER; i += 1) {
                    const gate = await pacer.acquire({
                        scopeKey,
                        policy,
                        budgetMs: 5_000,
                    });
                    if (!gate.granted) {
                        deferred.push(gate);
                        continue;
                    }
                    await sleep(gate.waitMs);
                    provider.push(Date.now());
                }
            })
        );

        expect(deferred).toEqual([]);
        expect(provider).toHaveLength(WORKERS * CALLS_PER_WORKER);
        // The store gives one slot every PER_MS / LIMIT ms (no burst),
        // across all workers.
        const intervalMs = PER_MS / LIMIT;
        expect(slots).toHaveLength(WORKERS * CALLS_PER_WORKER);
        slots.sort((x, y) => x - y);
        for (let i = 1; i < slots.length; i += 1) {
            expect(slots[i] - slots[i - 1]).toBeGreaterThanOrEqual(intervalMs);
        }
        // No call goes before its slot: the k-th call is not earlier than
        // the k-th slot. (A worker whose store call was slow sends late, so
        // two sends can be closer than one interval.)
        const calls = provider.sort((x, y) => x - y);
        calls.forEach((sent, k) => {
            expect(sent).toBeGreaterThanOrEqual(slots[k] - TIMER_SLACK_MS);
        });
        // So a window of PER_MS holds at most LIMIT calls, plus one. Known
        // limit: a slot that starts now (an idle key) is late by the time
        // its store call took (on MongoDB about 100 ms when several workers
        // insert the first document of a key at once). That call then sits
        // closer to the next one. A token-bucket or fixed-window provider
        // accepts that; a strict sliding-log limit can see one call too many.
        for (let i = 0; i < calls.length; i += 1) {
            const inWindow = calls.filter(
                (t) => t >= calls[i] && t < calls[i] + PER_MS - TIMER_SLACK_MS
            ).length;
            expect(inWindow).toBeLessThanOrEqual(LIMIT + 1);
        }
    }, 30_000);

    it('stops every worker after one of them is blocked', async () => {
        const scopeKey = `e2e-block-${process.pid}-${Date.now()}:credential:c1`;
        const policy = { shared: true };
        const [first, ...others] = workers();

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
