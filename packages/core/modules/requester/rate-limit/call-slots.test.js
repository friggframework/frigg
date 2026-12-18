const { RateLimitPacer } = require('./pacer');
const {
    RateLimitStateRepositoryMemory,
} = require('../../../rate-limit/repositories/rate-limit-state-repository-memory');
const {
    computeCallSlot,
} = require('../../../rate-limit/repositories/rate-limit-state-repository-interface');

const KEY = 'acme:custom:k1';
const BUDGET = 5_000;

function clock(start = 1_000_000) {
    let now = start;
    const fn = () => now;
    fn.advance = (ms) => {
        now += ms;
    };
    return fn;
}

// One pacer per worker process, all on one shared store.
function workers(count, store, now, env = {}) {
    return Array.from(
        { length: count },
        () =>
            new RateLimitPacer({
                now,
                random: () => 0,
                sharedStore: store,
                env,
                logger: { warn: jest.fn() },
                telemetry: { count: jest.fn() },
            })
    );
}

const perSecond = (limit, extra = {}) => ({
    shared: true,
    windows: [{ name: 'burst', limit, perMs: 1_000, ...extra }],
});

const acquire = (pacer, policy, budgetMs = BUDGET) =>
    pacer.acquire({ scopeKey: KEY, policy, budgetMs });

describe('computeCallSlot (GCRA)', () => {
    const options = { nowMs: 1_000, intervalMs: 100, horizonMs: 500 };

    it('gives now for an empty state and moves the cursor one interval', () => {
        expect(computeCallSlot({}, options)).toEqual({
            slotMs: 1_000,
            nextCallMs: 1_100,
            fits: true,
        });
    });

    it('queues behind the cursor and never before a block', () => {
        expect(computeCallSlot({ nextCallMs: 1_300 }, options).slotMs).toBe(
            1_300
        );
        expect(
            computeCallSlot({ nextCallMs: 900, blockedUntil: 1_400 }, options)
        ).toEqual({ slotMs: 1_400, nextCallMs: 1_500, fits: true });
    });

    it('allows a burst through the tolerance', () => {
        const call = computeCallSlot(
            { nextCallMs: 1_200 },
            { ...options, toleranceMs: 200 }
        );
        expect(call.slotMs).toBe(1_000);
        expect(call.nextCallMs).toBe(1_300);
    });

    it('does not fit past the horizon', () => {
        expect(computeCallSlot({ nextCallMs: 1_600 }, options).fits).toBe(
            false
        );
    });
});

describe('RateLimitPacer shared call slots', () => {
    it('holds many workers together at the rate of the key', async () => {
        const now = clock();
        const store = new RateLimitStateRepositoryMemory();
        const fleet = workers(20, store, now);
        const policy = perSecond(10);

        const gates = [];
        for (let round = 0; round < 3; round++) {
            for (const pacer of fleet) gates.push(await acquire(pacer, policy));
        }

        const waits = gates.filter((g) => g.granted).map((g) => g.waitMs);
        // 60 calls at 10/s fit in a 5 s horizon: 51 slots (0 to 5,000 ms).
        expect(waits).toHaveLength(51);
        expect(new Set(waits).size).toBe(51);
        expect(Math.max(...waits)).toBe(5_000);
        // No two calls in the same 100 ms.
        const sorted = [...waits].sort((a, b) => a - b);
        sorted.slice(1).forEach((w, i) => expect(w - sorted[i]).toBe(100));
        // The rest is not sent and is told when the next slot comes.
        const refused = gates.filter((g) => !g.granted);
        expect(refused).toHaveLength(9);
        expect(refused[0]).toMatchObject({ reason: 'window', shared: true });
        expect(refused[0].waitMs).toBeGreaterThan(BUDGET);
    });

    it('takes no slot when the call does not fit', async () => {
        const now = clock();
        const store = new RateLimitStateRepositoryMemory();
        const [pacer] = workers(1, store, now);
        const policy = perSecond(10);
        await acquire(pacer, policy, 0);
        const refused = await acquire(pacer, policy, 0);
        expect(refused.granted).toBe(false);
        now.advance(100);
        expect(await acquire(pacer, policy, 0)).toMatchObject({
            granted: true,
            waitMs: 0,
        });
    });

    it('allows `burst` calls at once', async () => {
        const now = clock();
        const store = new RateLimitStateRepositoryMemory();
        const fleet = workers(4, store, now);
        const policy = perSecond(10, { burst: 3 });
        const waits = [];
        for (const pacer of fleet)
            waits.push((await acquire(pacer, policy)).waitMs);
        expect(waits).toEqual([0, 0, 0, 100]);
    });

    it('starts slots after a block that another worker wrote', async () => {
        const now = clock();
        const store = new RateLimitStateRepositoryMemory();
        const [a, b] = workers(2, store, now);
        const policy = perSecond(10);
        await a.block({
            scopeKey: KEY,
            policy,
            until: new Date(now() + 1_000),
        });
        expect((await acquire(b, policy)).waitMs).toBe(1_000);
        expect((await acquire(b, policy)).waitMs).toBe(1_100);
    });

    it('books no slot further than the horizon cap, whatever the budget', async () => {
        const now = clock();
        const store = new RateLimitStateRepositoryMemory();
        const [pacer] = workers(1, store, now, {
            FRIGG_RATE_LIMIT_MAX_SLOT_HORIZON_MS: '1000',
        });
        const policy = perSecond(10);
        const gates = [];
        for (let i = 0; i < 15; i++)
            gates.push(await acquire(pacer, policy, 300_000));
        expect(gates.filter((g) => g.granted)).toHaveLength(11);
    });

    it('keeps long windows out of call slots', async () => {
        const now = clock();
        const store = new RateLimitStateRepositoryMemory();
        jest.spyOn(store, 'reserveCallSlot');
        const [pacer] = workers(1, store, now);
        await acquire(pacer, {
            shared: true,
            windows: [{ limit: 10_000, perMs: 86_400_000 }],
        });
        await acquire(pacer, { ...perSecond(10), sharedCalls: false });
        expect(store.reserveCallSlot).not.toHaveBeenCalled();
    });

    it('uses a learned header interval when no window is declared', async () => {
        const now = clock();
        const store = new RateLimitStateRepositoryMemory();
        const [pacer] = workers(1, store, now);
        const policy = { shared: true };
        await pacer.observe({
            scopeKey: KEY,
            policy,
            status: 200,
            headers: new Map([['ratelimit-policy', '"s"; q=4; w=1']]),
        });
        expect((await acquire(pacer, policy)).waitMs).toBe(0);
        expect((await acquire(pacer, policy)).waitMs).toBe(250);
    });

    it('keeps a long learned quota out of call slots', async () => {
        const now = clock();
        const store = new RateLimitStateRepositoryMemory();
        jest.spyOn(store, 'reserveCallSlot');
        const [pacer] = workers(1, store, now);
        const policy = { shared: true };
        await pacer.observe({
            scopeKey: KEY,
            policy,
            status: 200,
            headers: new Map([
                ['ratelimit-policy', '"hourly"; q=1000; w=3600'],
            ]),
        });
        expect((await acquire(pacer, policy)).waitMs).toBe(0);
        expect((await acquire(pacer, policy)).waitMs).toBe(0);
        expect(store.reserveCallSlot).not.toHaveBeenCalled();

        // sharedCalls: true uses them also for a long quota.
        await acquire(pacer, { shared: true, sharedCalls: true });
        expect(store.reserveCallSlot).toHaveBeenCalledTimes(1);
    });

    it('runs at a share of the rate while the store fails', async () => {
        const now = clock();
        const store = {
            read: jest.fn(),
            block: jest.fn(),
            reserveSlot: jest.fn(),
            reserveCallSlot: jest.fn().mockRejectedValue(new Error('db down')),
        };
        const [pacer] = workers(1, store, now);
        const policy = { ...perSecond(10), maxConcurrency: 5 };
        const gates = [];
        for (let i = 0; i < 4; i++) gates.push(await acquire(pacer, policy, 0));
        // 10 / 5 = 2 per second in this process (one call per 500 ms), never
        // the full 10.
        expect(gates.map((g) => g.granted)).toEqual([
            true,
            false,
            false,
            false,
        ]);
        expect(gates[0]).toMatchObject({ degraded: true });
        expect(pacer.logger.warn).toHaveBeenCalledTimes(1);
        // The store is paused: no second call while it is down.
        expect(store.reserveCallSlot).toHaveBeenCalledTimes(1);
        now.advance(5_000);
        await acquire(pacer, policy, 0);
        expect(store.reserveCallSlot).toHaveBeenCalledTimes(2);
    });

    it('stays in process when the store keeps no call slots', async () => {
        const now = clock();
        const store = new RateLimitStateRepositoryMemory();
        store.reserveCallSlot = jest.fn().mockResolvedValue(null);
        const [pacer] = workers(1, store, now);
        const gate = await acquire(pacer, perSecond(10));
        expect(gate).toEqual({ granted: true, waitMs: 0 });
        expect(pacer.logger.warn).not.toHaveBeenCalled();
    });

    it('takes shared call slots without an entity', async () => {
        const now = clock();
        const store = new RateLimitStateRepositoryMemory();
        jest.spyOn(store, 'reserveCallSlot');
        const [pacer] = workers(1, store, now);
        await pacer.acquire({
            scopeKey: KEY,
            policy: perSecond(10),
            budgetMs: 0,
        });
        expect(store.reserveCallSlot).toHaveBeenCalledWith(
            { scopeKey: KEY },
            expect.objectContaining({ intervalMs: 100 })
        );
    });
});

describe('local tokens around the store call', () => {
    it('takes the local token before it waits for the store', async () => {
        const now = clock();
        // A slow store that always has a slot now: only the local bucket
        // can stop the second call.
        const pending = [];
        const store = Object.assign(new RateLimitStateRepositoryMemory(), {
            reserveCallSlot: () =>
                new Promise((resolve) => {
                    pending.push(() => resolve({ slotMs: now() }));
                }),
        });
        const [pacer] = workers(1, store, now);
        const policy = perSecond(1);

        const first = acquire(pacer, policy, 0);
        const second = acquire(pacer, policy, 0);
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
        pending.splice(0).forEach((go) => go());

        const results = await Promise.all([first, second]);
        expect(results.filter((r) => r.granted)).toHaveLength(1);
        expect(results.find((r) => !r.granted)).toMatchObject({
            waitMs: 1_000,
        });
    });

    it('gives the local token back when the store has no slot', async () => {
        const now = clock();
        const store = new RateLimitStateRepositoryMemory();
        const [a, b] = workers(2, store, now);
        // One shared slot every 500 ms; two local tokens per worker.
        const policy = perSecond(2);

        expect((await acquire(b, policy, 0)).granted).toBe(true);
        // The store refuses worker a three times...
        for (let i = 0; i < 3; i += 1) {
            expect(await acquire(a, policy, 0)).toMatchObject({
                granted: false,
                waitMs: 500,
            });
        }
        // ...and a still has its local tokens when the next slot opens.
        now.advance(500);
        expect(await acquire(a, policy, 0)).toEqual({
            granted: true,
            waitMs: 0,
            shared: true,
        });
    });
});
