const {
    RateLimitPacer,
    TokenBucket,
    getRateLimitPacer,
    intervalFromPolicyHeader,
    maxPacingWaitMs,
    pacingEnabled,
    setRateLimitPacer,
} = require('./pacer');
const {
    RateLimitStateRepositoryMemory,
} = require('./state/rate-limit-state-repository-memory');

const KEY = 'acme:credential:c1';
const ietfHeaders = (remaining) =>
    new Map([
        ['ratelimit', `"per-second"; r=${remaining}; t=1`],
        ['ratelimit-policy', '"per-second"; q=10; w=1; pk=:abc:'],
    ]);

function clock(start = 1_000_000) {
    let now = start;
    const fn = () => now;
    fn.advance = (ms) => {
        now += ms;
    };
    return fn;
}

describe('RateLimitPacer', () => {
    describe('settings', () => {
        it('is on unless FRIGG_RATE_LIMIT_PACING turns it off', () => {
            expect(pacingEnabled({})).toBe(true);
            for (const value of ['off', 'false', '0', 'OFF']) {
                expect(pacingEnabled({ FRIGG_RATE_LIMIT_PACING: value })).toBe(
                    false
                );
            }
        });

        it('reads the pacing wait cap, 2 s by default', () => {
            expect(maxPacingWaitMs({})).toBe(2_000);
            expect(
                maxPacingWaitMs({ FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS: '500' })
            ).toBe(500);
            expect(
                maxPacingWaitMs({ FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS: 'x' })
            ).toBe(2_000);
        });

        it('keeps one pacer per process', () => {
            setRateLimitPacer(undefined);
            expect(getRateLimitPacer()).toBe(getRateLimitPacer());
            const custom = new RateLimitPacer();
            setRateLimitPacer(custom);
            expect(getRateLimitPacer()).toBe(custom);
            setRateLimitPacer(undefined);
        });
    });

    describe('intervalFromPolicyHeader', () => {
        it('reads the IETF quota as the time of one request', () => {
            expect(intervalFromPolicyHeader(ietfHeaders(9))).toBe(100);
        });

        it('takes the slowest of several policies', () => {
            const headers = new Map([
                ['ratelimit-policy', '"s"; q=10; w=1, "h"; q=1000; w=3600'],
            ]);
            expect(intervalFromPolicyHeader(headers)).toBe(3_600);
        });

        it('returns undefined without the header', () => {
            expect(intervalFromPolicyHeader(new Map())).toBeUndefined();
        });
    });

    describe('TokenBucket', () => {
        it('gives the full burst, then one token per interval', () => {
            const bucket = new TokenBucket({ limit: 2, perMs: 1_000 }, 0);
            expect(bucket.waitMs(0)).toBe(0);
            bucket.take();
            expect(bucket.waitMs(0)).toBe(0);
            bucket.take();
            expect(bucket.waitMs(0)).toBe(500);
            expect(bucket.waitMs(500)).toBe(0);
        });
    });

    describe('acquire', () => {
        it('grants calls up to the window, then asks the next one to wait', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({ now });
            const policy = { windows: [{ limit: 2, perMs: 1_000 }] };

            expect(await pacer.acquire({ scopeKey: KEY, policy })).toEqual({
                granted: true,
                waitMs: 0,
            });
            await pacer.acquire({ scopeKey: KEY, policy });
            expect(await pacer.acquire({ scopeKey: KEY, policy })).toEqual({
                granted: false,
                waitMs: 500,
                reason: 'window',
            });
        });

        it('reserves a future token when the wait fits the budget', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({ now });
            const policy = { windows: [{ limit: 1, perMs: 1_000 }] };
            await pacer.acquire({ scopeKey: KEY, policy });

            const first = await pacer.acquire({
                scopeKey: KEY,
                policy,
                budgetMs: 5_000,
            });
            const second = await pacer.acquire({
                scopeKey: KEY,
                policy,
                budgetMs: 5_000,
            });

            expect(first).toMatchObject({ granted: true, waitMs: 1_000 });
            expect(second).toMatchObject({ granted: true, waitMs: 2_000 });
        });

        it('keeps one bucket for each key', async () => {
            const pacer = new RateLimitPacer({ now: clock() });
            const policy = { windows: [{ limit: 1, perMs: 1_000 }] };
            await pacer.acquire({ scopeKey: KEY, policy });
            expect(
                await pacer.acquire({ scopeKey: 'acme:credential:c2', policy })
            ).toEqual({ granted: true, waitMs: 0 });
        });

        it('ignores windows that a bucket cannot enforce', async () => {
            const pacer = new RateLimitPacer({ now: clock() });
            const policy = {
                windows: [{ name: 'daily', resets: { at: '00:00' } }],
            };
            for (let i = 0; i < 5; i++) {
                expect(
                    await pacer.acquire({ scopeKey: KEY, policy })
                ).toMatchObject({ granted: true, waitMs: 0 });
            }
        });
    });

    describe('observe', () => {
        it('blocks the key until the reset when a 2xx says remaining is 0', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({ now });

            await pacer.observe({ scopeKey: KEY, headers: ietfHeaders(0) });

            expect(await pacer.acquire({ scopeKey: KEY })).toEqual({
                granted: false,
                waitMs: 1_000,
                reason: 'blocked',
            });
            now.advance(1_000);
            expect(await pacer.acquire({ scopeKey: KEY })).toEqual({
                granted: true,
                waitMs: 0,
            });
        });

        it('does not block while requests remain', async () => {
            const pacer = new RateLimitPacer({ now: clock() });
            await pacer.observe({ scopeKey: KEY, headers: ietfHeaders(3) });
            expect(await pacer.acquire({ scopeKey: KEY })).toEqual({
                granted: true,
                waitMs: 0,
            });
        });

        it('reads X-RateLimit-* headers too', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({ now });
            await pacer.observe({
                scopeKey: KEY,
                headers: new Map([
                    ['x-ratelimit-remaining', '0'],
                    ['x-ratelimit-reset', '30'],
                ]),
            });
            expect(await pacer.acquire({ scopeKey: KEY })).toMatchObject({
                granted: false,
                waitMs: 30_000,
            });
        });

        it('uses only the header parsers the policy names', async () => {
            const pacer = new RateLimitPacer({ now: clock() });
            await pacer.observe({
                scopeKey: KEY,
                policy: { parsers: ['retryAfter'] },
                headers: ietfHeaders(0),
            });
            expect(await pacer.acquire({ scopeKey: KEY })).toMatchObject({
                granted: true,
            });
        });

        it('never throws on bad headers', async () => {
            const pacer = new RateLimitPacer({ now: clock() });
            const headers = {
                get() {
                    throw new Error('broken');
                },
            };
            await expect(
                pacer.observe({ scopeKey: KEY, headers })
            ).resolves.toBeUndefined();
        });
    });

    describe('reserveRetry', () => {
        it('gives each deferred message its own slot at the learned rate', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({ now, random: () => 0 });
            await pacer.observe({ scopeKey: KEY, headers: ietfHeaders(5) });
            const notBefore = new Date(now() + 1_000);

            const slots = [];
            for (let i = 0; i < 4; i++) {
                slots.push(
                    (
                        await pacer.reserveRetry({ scopeKey: KEY, notBefore })
                    ).getTime() - notBefore.getTime()
                );
            }

            expect(slots).toEqual([0, 100, 200, 300]);
        });

        it('adds jitter inside the slot', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({ now, random: () => 0.5 });
            const policy = { windows: [{ limit: 10, perMs: 1_000 }] };
            const notBefore = new Date(now() + 1_000);

            const retryAt = await pacer.reserveRetry({
                scopeKey: KEY,
                policy,
                notBefore,
            });

            expect(retryAt.getTime() - notBefore.getTime()).toBe(50);
        });

        it('restarts the slots after the backlog drained', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({ now, random: () => 0 });
            const policy = { windows: [{ limit: 10, perMs: 1_000 }] };
            const first = new Date(now() + 1_000);
            await pacer.reserveRetry({
                scopeKey: KEY,
                policy,
                notBefore: first,
            });
            await pacer.reserveRetry({
                scopeKey: KEY,
                policy,
                notBefore: first,
            });

            const later = new Date(now() + 60_000);
            const retryAt = await pacer.reserveRetry({
                scopeKey: KEY,
                policy,
                notBefore: later,
            });

            expect(retryAt).toEqual(later);
        });

        it('uses full jitter over the wait when no rate is known', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({ now, random: () => 0.5 });
            const notBefore = new Date(now() + 120_000);

            const retryAt = await pacer.reserveRetry({
                scopeKey: KEY,
                notBefore,
                waitMs: 120_000,
            });

            expect(retryAt.getTime() - notBefore.getTime()).toBe(60_000);
        });

        it('spreads over at least 1 s', async () => {
            const pacer = new RateLimitPacer({
                now: clock(),
                random: () => 0.5,
            });
            const notBefore = new Date(2_000_000);
            const retryAt = await pacer.reserveRetry({
                scopeKey: undefined,
                notBefore,
                waitMs: 0,
            });
            expect(retryAt.getTime() - notBefore.getTime()).toBe(500);
        });
    });

    describe('shared state', () => {
        const shared = { shared: true };

        function sharedPacer(store, now = clock()) {
            return new RateLimitPacer({
                now,
                random: () => 0,
                sharedStore: store,
                env: {},
                logger: { warn: jest.fn() },
            });
        }

        it('sees a block that another worker wrote', async () => {
            const now = clock();
            const store = new RateLimitStateRepositoryMemory();
            const writer = sharedPacer(store, now);
            const reader = sharedPacer(store, now);

            await writer.block({
                scopeKey: KEY,
                policy: shared,
                until: new Date(now() + 5_000),
            });

            expect(
                await reader.acquire({ scopeKey: KEY, policy: shared })
            ).toMatchObject({ granted: false, waitMs: 5_000 });
        });

        it('shares the retry slots across workers', async () => {
            const now = clock();
            const store = new RateLimitStateRepositoryMemory();
            const policy = {
                shared: true,
                windows: [{ limit: 10, perMs: 1_000 }],
            };
            const a = sharedPacer(store, now);
            const b = sharedPacer(store, now);
            const notBefore = new Date(now() + 1_000);

            const first = await a.reserveRetry({
                scopeKey: KEY,
                policy,
                notBefore,
            });
            const second = await b.reserveRetry({
                scopeKey: KEY,
                policy,
                notBefore,
            });

            expect(second.getTime() - first.getTime()).toBe(100);
        });

        it('reads the store at most once per cache period', async () => {
            const now = clock();
            const store = new RateLimitStateRepositoryMemory();
            const read = jest.spyOn(store, 'read');
            const pacer = sharedPacer(store, now);

            await pacer.acquire({ scopeKey: KEY, policy: shared });
            await pacer.acquire({ scopeKey: KEY, policy: shared });
            expect(read).toHaveBeenCalledTimes(1);

            now.advance(1_000);
            await pacer.acquire({ scopeKey: KEY, policy: shared });
            expect(read).toHaveBeenCalledTimes(2);
        });

        it('does not use the store for a policy that is not shared', async () => {
            const store = new RateLimitStateRepositoryMemory();
            const read = jest.spyOn(store, 'read');
            const pacer = sharedPacer(store);
            await pacer.acquire({ scopeKey: KEY, policy: {} });
            expect(read).not.toHaveBeenCalled();
        });

        it('fails open and pauses the store after an error', async () => {
            const now = clock();
            const store = {
                read: jest.fn().mockRejectedValue(new Error('db down')),
                block: jest.fn(),
                reserveSlot: jest.fn(),
            };
            const pacer = sharedPacer(store, now);

            expect(
                await pacer.acquire({ scopeKey: KEY, policy: shared })
            ).toEqual({ granted: true, waitMs: 0 });
            expect(pacer.logger.warn).toHaveBeenCalled();

            now.advance(5_000);
            await pacer.acquire({ scopeKey: KEY, policy: shared });
            expect(store.read).toHaveBeenCalledTimes(1);
        });

        it('falls back to local slots when the store fails', async () => {
            const now = clock();
            const store = {
                read: jest.fn().mockResolvedValue(null),
                block: jest.fn(),
                reserveSlot: jest.fn().mockRejectedValue(new Error('db down')),
            };
            const pacer = sharedPacer(store, now);
            const notBefore = new Date(now() + 1_000);
            const retryAt = await pacer.reserveRetry({
                scopeKey: KEY,
                policy: {
                    shared: true,
                    windows: [{ limit: 10, perMs: 1_000 }],
                },
                notBefore,
            });
            expect(retryAt).toEqual(notBefore);
        });

        it('does not write a block again for a step under 250 ms', async () => {
            const now = clock();
            const store = new RateLimitStateRepositoryMemory();
            const block = jest.spyOn(store, 'block');
            const pacer = sharedPacer(store, now);

            await pacer.block({
                scopeKey: KEY,
                policy: shared,
                until: new Date(now() + 1_000),
            });
            await pacer.block({
                scopeKey: KEY,
                policy: shared,
                until: new Date(now() + 1_100),
            });
            await pacer.block({
                scopeKey: KEY,
                policy: shared,
                until: new Date(now() + 2_000),
            });

            expect(block).toHaveBeenCalledTimes(2);
        });

        it('disables shared state when the store cannot be made', async () => {
            const pacer = sharedPacer(() => {
                throw new Error('no database');
            });
            expect(
                await pacer.acquire({ scopeKey: KEY, policy: shared })
            ).toEqual({ granted: true, waitMs: 0 });
            expect(pacer.logger.warn).toHaveBeenCalled();
        });
    });
});
