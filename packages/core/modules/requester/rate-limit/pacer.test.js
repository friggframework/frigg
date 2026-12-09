const {
    RateLimitPacer,
    TokenBucket,
    getRateLimitPacer,
    hashRateLimitScope,
    intervalFromPolicyHeader,
    maxPacingWaitMs,
    pacingEnabled,
    setRateLimitPacer,
} = require('./pacer');
const {
    RateLimitStateRepositoryMemory,
} = require('../../../rate-limit/repositories/rate-limit-state-repository-memory');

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

        it('reads the pacing wait cap, 5 s by default', () => {
            expect(maxPacingWaitMs({})).toBe(5_000);
            expect(
                maxPacingWaitMs({ FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS: '500' })
            ).toBe(500);
            expect(
                maxPacingWaitMs({ FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS: 'x' })
            ).toBe(5_000);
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

        it('takes the policy with the shortest window (the burst rate)', () => {
            const headers = new Map([
                ['ratelimit-policy', '"h"; q=1000; w=3600, "s"; q=10; w=1'],
            ]);
            expect(intervalFromPolicyHeader(headers)).toBe(100);
        });

        it('returns undefined without the header', () => {
            expect(intervalFromPolicyHeader(new Map())).toBeUndefined();
        });

        it('ignores quota values out of range', () => {
            const policy = (value) =>
                intervalFromPolicyHeader(
                    new Map([['ratelimit-policy', value]])
                );
            // Not finite, less than one request, longer than a day.
            expect(policy(`"x"; q=${'9'.repeat(400)}; w=1`)).toBeUndefined();
            expect(policy(`"x"; q=1; w=${'9'.repeat(400)}`)).toBeUndefined();
            expect(policy('"x"; q=0.5; w=1')).toBeUndefined();
            expect(policy('"x"; q=1; w=172800')).toBeUndefined();
            // A bad item does not hide a good one.
            expect(policy('"x"; q=0.5; w=1, "y"; q=10; w=2')).toBe(200);
        });

        it('keeps the interval between 1 ms and the SQS delay range', () => {
            const policy = (value) =>
                intervalFromPolicyHeader(
                    new Map([['ratelimit-policy', value]])
                );
            expect(policy('"x"; q=1000000; w=1')).toBe(1);
            // One call a day: no retry spacing (slots past 900 s are useless).
            expect(policy('"x"; q=1; w=86400')).toBeUndefined();
            expect(policy('"x"; q=96; w=86400')).toBe(900_000);
        });

        it('keeps a daily learned quota out of shared call slots', async () => {
            const store = new RateLimitStateRepositoryMemory();
            const reserveCallSlot = jest.spyOn(store, 'reserveCallSlot');
            const pacer = new RateLimitPacer({
                now: clock(),
                sharedStore: store,
                env: {},
                logger: { warn: jest.fn() },
            });
            await pacer.observe({
                scopeKey: KEY,
                policy: { shared: true },
                headers: new Map([['ratelimit-policy', '"d"; q=1; w=86400']]),
                status: 200,
            });
            await pacer.acquire({ scopeKey: KEY, policy: { shared: true } });
            expect(reserveCallSlot).not.toHaveBeenCalled();
        });
    });

    describe('TokenBucket', () => {
        // Grants every call as soon as the bucket allows, for `ms`, and
        // returns the most calls seen in any window of `perMs`.
        function busiestWindow(window, ms) {
            const bucket = new TokenBucket(window, 0);
            const sent = [];
            for (let now = 0; now < ms; now += 1) {
                while (bucket.waitMs(now) === 0) {
                    bucket.take();
                    sent.push(now);
                }
            }
            let most = 0;
            for (let i = 0, j = 0; i < sent.length; i += 1) {
                while (sent[i] - sent[j] >= window.perMs) j += 1;
                most = Math.max(most, i - j + 1);
            }
            return most;
        }

        it('gives one call at once by default, then one per interval', () => {
            const bucket = new TokenBucket({ limit: 2, perMs: 1_000 }, 0);
            expect(bucket.waitMs(0)).toBe(0);
            bucket.take();
            expect(bucket.waitMs(0)).toBe(500);
            expect(bucket.waitMs(500)).toBe(0);
        });

        it('gives `burst` calls at once', () => {
            const bucket = new TokenBucket(
                { limit: 10, perMs: 1_000, burst: 3 },
                0
            );
            for (let i = 0; i < 3; i += 1) {
                expect(bucket.waitMs(0)).toBe(0);
                bucket.take();
            }
            expect(bucket.waitMs(0)).toBeGreaterThan(0);
        });

        it.each([
            [{ limit: 110, perMs: 10_000 }],
            [{ limit: 110, perMs: 10_000, burst: 20 }],
            [{ limit: 10, perMs: 1_000, burst: 10 }],
        ])('never grants more than the limit in a window: %o', (window) => {
            expect(busiestWindow(window, 5 * window.perMs)).toBeLessThanOrEqual(
                window.limit
            );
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
                    await pacer.acquire({
                        scopeKey: KEY,
                        policy,
                    })
                ).toMatchObject({ granted: true, waitMs: 0 });
            }
        });
    });

    describe('observe', () => {
        it('blocks the key until the reset when a 2xx says remaining is 0', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({ now });

            await pacer.observe({
                scopeKey: KEY,
                headers: ietfHeaders(0),
            });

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
            await pacer.observe({
                scopeKey: KEY,
                headers: ietfHeaders(3),
            });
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

        it('ignores a negative remaining count', async () => {
            const pacer = new RateLimitPacer({ now: clock() });
            await pacer.observe({
                scopeKey: KEY,
                status: 200,
                headers: new Map([
                    ['x-ratelimit-remaining', '-1'],
                    ['x-ratelimit-reset', '600'],
                ]),
            });
            expect(await pacer.acquire({ scopeKey: KEY })).toMatchObject({
                granted: true,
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

        it('reads the header names of the provider', async () => {
            const pacer = new RateLimitPacer({ now: clock() });
            const policy = {
                parsers: ['retryAfter', 'resetHeaders'],
                resetDeltaUnit: 'ms',
                headerNames: {
                    remaining: ['X-Vendor-Remaining'],
                    window: ['X-Vendor-Window-Ms'],
                },
            };
            await pacer.observe({
                scopeKey: KEY,
                policy,
                headers: new Map([
                    ['x-vendor-remaining', '0'],
                    ['x-vendor-window-ms', '10000'],
                ]),
                status: 200,
            });
            expect(
                await pacer.acquire({ scopeKey: KEY, policy })
            ).toMatchObject({
                granted: false,
                waitMs: 10_000,
                reason: 'blocked',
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
            await pacer.observe({
                scopeKey: KEY,
                headers: ietfHeaders(5),
            });
            const notBefore = new Date(now() + 1_000);

            const slots = [];
            for (let i = 0; i < 4; i++) {
                slots.push(
                    (
                        await pacer.reserveRetry({
                            scopeKey: KEY,
                            notBefore,
                        })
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
                await reader.acquire({
                    scopeKey: KEY,
                    policy: shared,
                })
            ).toMatchObject({ granted: false, waitMs: 5_000 });
        });

        it('does not read back a store block that a 2xx already ended', async () => {
            const now = clock();
            const store = new RateLimitStateRepositoryMemory();
            const writer = sharedPacer(store, now);
            const reader = sharedPacer(store, now);
            await writer.block({
                scopeKey: KEY,
                policy: shared,
                until: new Date(now() + 30_000),
            });
            expect(
                (await reader.acquire({ scopeKey: KEY, policy: shared }))
                    .granted
            ).toBe(false);

            now.advance(100);
            // No quota header: no call slots, only the block read.
            await reader.observe({
                scopeKey: KEY,
                policy: shared,
                headers: new Map([
                    ['x-ratelimit-remaining', '5'],
                    ['x-ratelimit-reset', '1'],
                ]),
                status: 200,
                sentAt: now(),
            });
            // Past the read cache: the store still holds the old block.
            now.advance(10_000);
            expect(
                (await reader.acquire({ scopeKey: KEY, policy: shared }))
                    .granted
            ).toBe(true);

            // A later block in the store applies again.
            await writer.block({
                scopeKey: KEY,
                policy: shared,
                until: new Date(now() + 60_000),
            });
            now.advance(10_000);
            expect(
                (await reader.acquire({ scopeKey: KEY, policy: shared }))
                    .granted
            ).toBe(false);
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

            await pacer.acquire({
                scopeKey: KEY,
                policy: shared,
            });
            await pacer.acquire({
                scopeKey: KEY,
                policy: shared,
            });
            expect(read).toHaveBeenCalledTimes(1);

            now.advance(1_000);
            await pacer.acquire({
                scopeKey: KEY,
                policy: shared,
            });
            expect(read).toHaveBeenCalledTimes(2);
        });

        it('shares the state of a scope key across entities', async () => {
            const now = clock();
            const store = new RateLimitStateRepositoryMemory();
            await sharedPacer(store, now).block({
                scopeKey: KEY,
                policy: shared,
                until: new Date(now() + 5_000),
            });
            expect(
                await sharedPacer(store, now).acquire({
                    scopeKey: KEY,
                    policy: shared,
                })
            ).toMatchObject({ granted: false, waitMs: 5_000 });
        });

        it('keeps scope keys apart', async () => {
            const now = clock();
            const store = new RateLimitStateRepositoryMemory();
            await sharedPacer(store, now).block({
                scopeKey: KEY,
                policy: shared,
                until: new Date(now() + 5_000),
            });
            expect(
                await sharedPacer(store, now).acquire({
                    scopeKey: 'other:app',
                    policy: shared,
                })
            ).toEqual({ granted: true, waitMs: 0 });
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
                await pacer.acquire({
                    scopeKey: KEY,
                    policy: shared,
                })
            ).toEqual({ granted: true, waitMs: 0 });
            expect(pacer.logger.warn).toHaveBeenCalled();

            now.advance(4_000);
            await pacer.acquire({
                scopeKey: KEY,
                policy: shared,
            });
            expect(store.read).toHaveBeenCalledTimes(1);
        });

        it('pauses the store only for the key that failed', async () => {
            const now = clock();
            const store = {
                read: jest.fn(async ({ scopeKey }) => {
                    if (scopeKey === KEY) throw new Error('row locked');
                    return { blockedUntil: null };
                }),
                block: jest.fn(),
                reserveSlot: jest.fn(),
            };
            const pacer = sharedPacer(store, now);

            await pacer.acquire({ scopeKey: KEY, policy: shared });
            await pacer.acquire({ scopeKey: 'other:app', policy: shared });
            now.advance(2_000);
            await pacer.acquire({ scopeKey: KEY, policy: shared });
            await pacer.acquire({ scopeKey: 'other:app', policy: shared });

            const keys = store.read.mock.calls.map(([loc]) => loc.scopeKey);
            expect(keys.filter((k) => k === KEY)).toHaveLength(1);
            expect(keys.filter((k) => k === 'other:app')).toHaveLength(2);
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
                await pacer.acquire({
                    scopeKey: KEY,
                    policy: shared,
                })
            ).toEqual({ granted: true, waitMs: 0 });
            expect(pacer.logger.warn).toHaveBeenCalled();
        });
    });
    describe('review fixes', () => {
        it('caps a spread without a known rate at the deferral jitter maximum', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({
                now,
                random: () => 0.5,
                env: { FRIGG_QUEUE_DEFERRAL_JITTER_MAX_MS: '60000' },
            });
            const notBefore = new Date(now() + 26 * 3_600_000);
            const retryAt = await pacer.reserveRetry({
                scopeKey: KEY,
                notBefore,
                waitMs: 26 * 3_600_000,
            });
            expect(retryAt.getTime() - notBefore.getTime()).toBe(30_000);
        });

        it('caps a block at FRIGG_RATE_LIMIT_MAX_BLOCK_MS', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({
                now,
                env: { FRIGG_RATE_LIMIT_MAX_BLOCK_MS: '60000' },
            });
            await pacer.block({
                scopeKey: KEY,
                until: new Date(now() + 366 * 24 * 3_600_000),
            });
            expect(await pacer.acquire({ scopeKey: KEY })).toMatchObject({
                granted: false,
                waitMs: 60_000,
            });
        });

        it('caps a block at 15 minutes by default', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({ now, env: {} });
            await pacer.block({
                scopeKey: KEY,
                until: new Date(now() + 24 * 3_600_000),
            });
            expect((await pacer.acquire({ scopeKey: KEY })).waitMs).toBe(
                15 * 60_000
            );
        });

        it('ends a block when a 2xx says requests remain', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({ now, env: {} });
            await pacer.observe({
                scopeKey: KEY,
                headers: ietfHeaders(0),
                status: 200,
            });
            expect((await pacer.acquire({ scopeKey: KEY })).granted).toBe(
                false
            );

            await pacer.observe({
                scopeKey: KEY,
                headers: ietfHeaders(5),
                status: 200,
            });
            expect(await pacer.acquire({ scopeKey: KEY })).toEqual({
                granted: true,
                waitMs: 0,
            });
        });

        it('keeps a block that a 429 set while a slow 2xx was in flight', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({ now, env: {} });
            const sentAt = now();
            now.advance(100);
            // Another call got a 429 after the slow call was sent.
            await pacer.block({
                scopeKey: KEY,
                until: new Date(now() + 5_000),
            });
            now.advance(100);
            await pacer.observe({
                scopeKey: KEY,
                headers: ietfHeaders(5),
                status: 200,
                sentAt,
            });
            expect(await pacer.acquire({ scopeKey: KEY })).toMatchObject({
                granted: false,
                waitMs: 4_900,
            });
        });

        it('ends a block that was set before the 2xx was sent', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({ now, env: {} });
            await pacer.block({
                scopeKey: KEY,
                until: new Date(now() + 5_000),
            });
            now.advance(100);
            const sentAt = now();
            now.advance(100);
            await pacer.observe({
                scopeKey: KEY,
                headers: ietfHeaders(5),
                status: 200,
                sentAt,
            });
            expect((await pacer.acquire({ scopeKey: KEY })).granted).toBe(true);
        });

        it('keeps a block when an error response says requests remain', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({ now, env: {} });
            await pacer.block({
                scopeKey: KEY,
                until: new Date(now() + 5_000),
            });
            await pacer.observe({
                scopeKey: KEY,
                headers: ietfHeaders(5),
                status: 503,
            });
            expect((await pacer.acquire({ scopeKey: KEY })).granted).toBe(
                false
            );
        });

        it('spaces retry slots by the window with the shortest period', () => {
            const pacer = new RateLimitPacer({ env: {} });
            expect(
                pacer.intervalMs({
                    scopeKey: KEY,
                    policy: {
                        windows: [
                            { limit: 1_000, perMs: 3_600_000 },
                            { limit: 10, perMs: 1_000 },
                        ],
                    },
                })
            ).toBe(100);
        });

        it('logs and counts a store failure with the default logger names', async () => {
            const logger = { warn: jest.fn() };
            const telemetry = { count: jest.fn() };
            const pacer = new RateLimitPacer({
                sharedStore: {
                    read: jest.fn().mockRejectedValue(new Error('db down')),
                },
                logger,
                telemetry,
                env: {},
            });
            await pacer.acquire({
                scopeKey: KEY,
                policy: { shared: true },
            });
            expect(logger.warn).toHaveBeenCalledWith(
                expect.any(String),
                expect.objectContaining({
                    eventName: 'frigg.rate_limit.shared_state_failed',
                    operation: 'read',
                })
            );
            expect(telemetry.count).toHaveBeenCalledWith(
                'frigg.rate_limit.shared_state_failures',
                1,
                { operation: 'read' }
            );
        });

        it('uses the frigg.rate_limit logger when none is given', () => {
            expect(new RateLimitPacer().logger.name).toBe('frigg.rate_limit');
        });

        it('fails open when the store is slower than FRIGG_RATE_LIMIT_SHARED_TIMEOUT_MS', async () => {
            const logger = { warn: jest.fn() };
            const pacer = new RateLimitPacer({
                sharedStore: { read: () => new Promise(() => {}) },
                logger,
                telemetry: { count: jest.fn() },
                env: { FRIGG_RATE_LIMIT_SHARED_TIMEOUT_MS: '20' },
            });
            expect(
                await pacer.acquire({
                    scopeKey: KEY,
                    policy: { shared: true },
                })
            ).toEqual({ granted: true, waitMs: 0 });
            expect(logger.warn.mock.calls[0][1].error.name).toBe(
                'StoreTimeoutError'
            );
        });

        it('keeps honouring a shared block it read while the store is paused', async () => {
            const now = clock();
            const store = new RateLimitStateRepositoryMemory();
            await store.block({ scopeKey: KEY }, new Date(now() + 10_000));
            const read = jest.spyOn(store, 'read');
            const pacer = new RateLimitPacer({
                now,
                sharedStore: store,
                logger: { warn: jest.fn() },
                telemetry: { count: jest.fn() },
                env: {},
            });
            const policy = { shared: true };
            await pacer.acquire({ scopeKey: KEY, policy });
            read.mockRejectedValue(new Error('db down'));
            now.advance(2_000);
            await pacer.acquire({ scopeKey: KEY, policy });

            now.advance(1_000);
            expect(
                await pacer.acquire({ scopeKey: KEY, policy })
            ).toMatchObject({ granted: false, waitMs: 7_000 });
        });

        it('makes a short one-way scope id from an API key', () => {
            const id = hashRateLimitScope('sk_live_secret');
            expect(id).toMatch(/^[0-9a-f]{32}$/);
            expect(id).toBe(hashRateLimitScope('sk_live_secret'));
            expect(id).not.toBe(hashRateLimitScope('sk_live_other'));
            expect(hashRateLimitScope(undefined)).toBeUndefined();
            expect(hashRateLimitScope('')).toBeUndefined();
        });

        it('keys the scope id with the app secret (HMAC)', () => {
            const { createHash } = require('node:crypto');
            const plain = createHash('sha256')
                .update('sk_live_secret')
                .digest('hex')
                .slice(0, 32);
            const env = (vars) => ({ env: vars });
            const a = hashRateLimitScope('sk_live_secret', env({}));
            expect(a).toBe(plain);
            const keyed = hashRateLimitScope(
                'sk_live_secret',
                env({ FRIGG_RATE_LIMIT_SCOPE_SECRET: 's1' })
            );
            expect(keyed).toMatch(/^[0-9a-f]{32}$/);
            expect(keyed).not.toBe(plain);
            expect(
                hashRateLimitScope(
                    'sk_live_secret',
                    env({ FRIGG_RATE_LIMIT_SCOPE_SECRET: 's2' })
                )
            ).not.toBe(keyed);
            // AES_KEY is the fallback secret.
            expect(
                hashRateLimitScope('sk_live_secret', env({ AES_KEY: 'k' }))
            ).not.toBe(plain);
            expect(
                hashRateLimitScope('sk_live_secret', { secret: 's1', env: {} })
            ).toBe(keyed);
        });
    });
    describe('the end of a block', () => {
        it('spreads the callers that wait for it', async () => {
            let r = 0;
            const values = [0, 0.5, 0.999];
            const pacer = new RateLimitPacer({
                now: () => 1_000_000,
                random: () => values[r++ % values.length],
                env: {},
            });
            await pacer.block({
                scopeKey: KEY,
                until: new Date(1_000_000 + 1_000),
            });
            const waits = [];
            for (let i = 0; i < 3; i++) {
                const gate = await pacer.acquire({
                    scopeKey: KEY,
                    budgetMs: 5_000,
                });
                waits.push(gate.waitMs);
            }
            expect(waits).toEqual([1_000, 1_500, 1_999]);
        });

        it('keeps the spread inside the budget', async () => {
            const pacer = new RateLimitPacer({
                now: () => 1_000_000,
                random: () => 0.999,
                env: {},
            });
            await pacer.block({
                scopeKey: KEY,
                until: new Date(1_000_000 + 1_000),
            });
            const gate = await pacer.acquire({
                scopeKey: KEY,
                budgetMs: 1_200,
            });
            expect(gate).toEqual({
                granted: true,
                waitMs: 1_200,
                reason: 'blocked',
            });
        });
    });

    describe('paced retries stay in the SQS delay range', () => {
        const policy = { windows: [{ limit: 1, perMs: 60_000 }] };

        it('never gives a retry past now + 900 s while the slots fill', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({
                now,
                random: () => 0.5,
                env: {},
            });
            const notBefore = new Date(now() + 1_000);
            const retries = [];
            for (let i = 0; i < 25; i++) {
                retries.push(
                    await pacer.reserveRetry({
                        scopeKey: KEY,
                        policy,
                        notBefore,
                    })
                );
            }
            const cap = now() + 900_000;
            expect(retries.every((d) => d.getTime() <= cap)).toBe(true);
            // 15 slots of 60 s fit; the rest take no slot and land at a
            // random point between notBefore and the end of the range.
            expect(retries[3].getTime()).toBe(notBefore.getTime() + 210_000);
            const middle =
                notBefore.getTime() +
                Math.floor((cap - notBefore.getTime()) / 2);
            for (const late of retries.slice(15)) {
                expect(late.getTime()).toBe(middle);
            }
        });

        it('takes no slot for a retry past the range, so short retries keep their slots', async () => {
            const now = clock();
            const store = new RateLimitStateRepositoryMemory();
            const reserve = jest.spyOn(store, 'reserveSlot');
            const pacer = new RateLimitPacer({
                now,
                random: () => 0,
                localStore: store,
                env: {},
            });
            const hourly = await pacer.reserveRetry({
                scopeKey: KEY,
                policy,
                notBefore: new Date(now() + 3_600_000),
            });
            expect(hourly).toEqual(new Date(now() + 3_600_000));
            expect(reserve).not.toHaveBeenCalled();

            const notBefore = new Date(now() + 1_000);
            const short = await pacer.reserveRetry({
                scopeKey: KEY,
                policy,
                notBefore,
            });
            expect(short).toEqual(notBefore);
        });

        it('does not move the slot sequence past the range', async () => {
            const now = clock();
            const store = new RateLimitStateRepositoryMemory();
            const reserve = jest.spyOn(store, 'reserveSlot');
            const pacer = new RateLimitPacer({
                now,
                random: () => 0,
                localStore: store,
                env: {},
            });
            const notBefore = new Date(now() + 1_000);
            for (let i = 0; i < 40; i++) {
                await pacer.reserveRetry({ scopeKey: KEY, policy, notBefore });
            }
            expect(reserve.mock.calls[0][1].notAfter).toEqual(
                new Date(now() + 900_000)
            );
            const slots = await Promise.all(
                reserve.mock.results.map((r) => r.value)
            );
            const taken = slots.filter((slot) => slot instanceof Date);
            expect(taken).toHaveLength(15);
        });

        it('keeps a wait that is already past the range', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({ now, random: () => 0, env: {} });
            const notBefore = new Date(now() + 3_600_000);
            const retryAt = await pacer.reserveRetry({
                scopeKey: KEY,
                policy,
                notBefore,
            });
            expect(retryAt).toEqual(notBefore);
        });

        it('keeps a retry with no known rate in the range', async () => {
            const now = clock();
            const pacer = new RateLimitPacer({
                now,
                random: () => 0.999,
                env: {},
            });
            const retryAt = await pacer.reserveRetry({
                scopeKey: KEY,
                notBefore: new Date(now() + 850_000),
                waitMs: 850_000,
            });
            expect(retryAt.getTime()).toBeLessThanOrEqual(now() + 900_000);
        });
    });

    describe('the store factory', () => {
        it('tries to make the store again after the pause', async () => {
            const now = clock();
            const factory = jest
                .fn()
                .mockImplementationOnce(() => {
                    throw new Error('no database yet');
                })
                .mockImplementation(() => new RateLimitStateRepositoryMemory());
            const pacer = new RateLimitPacer({
                now,
                sharedStore: factory,
                logger: { warn: jest.fn() },
                telemetry: { count: jest.fn() },
                env: {},
            });
            const call = () =>
                pacer.acquire({
                    scopeKey: KEY,
                    policy: { shared: true },
                });

            await call();
            await call();
            expect(factory).toHaveBeenCalledTimes(1);

            now.advance(30_000);
            await call();
            expect(factory).toHaveBeenCalledTimes(2);
        });
    });
});
