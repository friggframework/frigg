const { Requester } = require('./requester');
const { RateLimitError } = require('../../errors');
const { runWithInvocationDeadline } = require('../../core/invocation-deadline');
const { runMessageScope } = require('../../core/invocation-scope');
const { RateLimitPacer, setRateLimitPacer } = require('./rate-limit/pacer');
const {
    RateLimitStateRepositoryMemory,
} = require('../../rate-limit/repositories/rate-limit-state-repository-memory');

const url = 'https://api.example.com/contacts';

class IetfApi extends Requester {
    static rateLimit = { scope: 'credential' };
    async addAuthHeaders(headers) {
        return headers;
    }
}

function response(status, headers = {}) {
    return {
        status,
        bodyUsed: false,
        headers: new Map(
            Object.entries({ 'content-type': 'application/json', ...headers })
        ),
        json: async () => ({ ok: status < 400 }),
        text: async () => '{}',
    };
}

const ietfHeaders = (remaining) => ({
    ratelimit: `"per-second"; r=${remaining}; t=1`,
    'ratelimit-policy': '"per-second"; q=10; w=1; pk=:abc:',
});

function make(fetch, RequesterClass = IetfApi, credentialId = 'c1') {
    return new RequesterClass({
        fetch,
        requestTimeoutMs: 0,
        random: () => 0,
        delegate: {
            name: 'acme',
            entity: { id: 'e1' },
            credential: { id: credentialId },
        },
    });
}

// The queue worker gives a hinted-wait budget of 0.
const inQueueWorker = (fn) =>
    runWithInvocationDeadline(
        { deadlineAt: Date.now() + 600_000, maxInProcessWaitMs: 0 },
        fn
    );

describe('Requester pacing (ADR-049 section 6)', () => {
    let delays;
    let pacer;

    beforeEach(() => {
        delays = [];
        const realSetTimeout = global.setTimeout;
        jest.spyOn(global, 'setTimeout').mockImplementation(
            (fn, delay, ...args) => {
                delays.push(delay);
                return realSetTimeout(fn, 0, ...args);
            }
        );
        pacer = new RateLimitPacer({ random: () => 0 });
        setRateLimitPacer(pacer);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        setRateLimitPacer(undefined);
        delete process.env.FRIGG_RATE_LIMIT_PACING;
        delete process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS;
    });

    it('defers the next call without sending it after a 2xx says remaining is 0', async () => {
        const fetch = jest
            .fn()
            .mockResolvedValue(response(200, ietfHeaders(0)));
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';

        await inQueueWorker(() => make(fetch)._get({ url }));
        // A new requester, as for the next SQS message, sees the same block.
        const error = await inQueueWorker(() =>
            make(fetch)._get({ url })
        ).catch((e) => e);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(error).toBeInstanceOf(RateLimitError);
        expect(error).toMatchObject({
            statusCode: 429,
            preempted: true,
            paced: true,
            scopeKey: 'acme:credential:c1',
            source: 'pacer',
        });
        expect(error.waitMs).toBeGreaterThan(0);
        expect(error.waitMs).toBeLessThanOrEqual(1_000);
    });

    it('reads the header names that the module declares on a 2xx', async () => {
        class VendorApi extends IetfApi {
            static rateLimit = {
                scope: 'credential',
                parsers: ['resetHeaders'],
                resetDeltaUnit: 'ms',
                headerNames: {
                    remaining: 'X-Vendor-Remaining',
                    window: 'X-Vendor-Window-Ms',
                },
            };
        }
        const fetch = jest.fn().mockResolvedValue(
            response(200, {
                'x-vendor-remaining': '0',
                'x-vendor-window-ms': '10000',
            })
        );
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';

        await inQueueWorker(() => make(fetch, VendorApi)._get({ url }));
        const error = await inQueueWorker(() =>
            make(fetch, VendorApi)._get({ url })
        ).catch((e) => e);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(error).toBeInstanceOf(RateLimitError);
        expect(error).toMatchObject({ preempted: true, source: 'pacer' });
        expect(error.waitMs).toBeGreaterThan(9_000);
        expect(error.waitMs).toBeLessThanOrEqual(11_000);
    });

    it('sleeps a short block instead of deferring', async () => {
        const fetch = jest
            .fn()
            .mockResolvedValueOnce(response(200, ietfHeaders(0)))
            .mockResolvedValue(response(200, ietfHeaders(9)));

        await inQueueWorker(() => make(fetch)._get({ url }));
        await inQueueWorker(() => make(fetch)._get({ url }));

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(delays.some((d) => d > 0 && d <= 1_000)).toBe(true);
    });

    it('keeps keys apart', async () => {
        const fetch = jest
            .fn()
            .mockResolvedValueOnce(response(200, ietfHeaders(0)))
            .mockResolvedValue(response(200, ietfHeaders(9)));
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';

        await inQueueWorker(() => make(fetch, IetfApi, 'c1')._get({ url }));
        await inQueueWorker(() => make(fetch, IetfApi, 'c2')._get({ url }));

        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('spreads 429 retries across slots at the provider rate', async () => {
        const fetch = jest
            .fn()
            .mockResolvedValueOnce(response(200, ietfHeaders(5)))
            .mockResolvedValue(response(429, ietfHeaders(0)));
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';

        await inQueueWorker(() => make(fetch)._get({ url }));
        const errors = [];
        for (let i = 0; i < 3; i++) {
            errors.push(
                await inQueueWorker(() => make(fetch)._get({ url })).catch(
                    (e) => e
                )
            );
        }

        // Only the first of the three is sent: its 429 blocks the key.
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(errors.every((e) => e instanceof RateLimitError)).toBe(true);
        expect(errors.map((e) => e.preempted)).toEqual([undefined, true, true]);
        const retryAts = errors.map((e) => e.retryAt.getTime());
        expect(retryAts[1] - retryAts[0]).toBeGreaterThanOrEqual(90);
        expect(retryAts[2] - retryAts[1]).toBeGreaterThanOrEqual(90);
    });

    it('takes the window of the module as a token bucket', async () => {
        class Windowed extends IetfApi {
            static rateLimit = {
                scope: 'credential',
                windows: [{ name: 'burst', limit: 2, perMs: 1_000, burst: 2 }],
            };
        }
        const fetch = jest.fn().mockResolvedValue(response(200));
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';

        await inQueueWorker(() => make(fetch, Windowed)._get({ url }));
        await inQueueWorker(() => make(fetch, Windowed)._get({ url }));
        const error = await inQueueWorker(() =>
            make(fetch, Windowed)._get({ url })
        ).catch((e) => e);

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(error).toMatchObject({ preempted: true });
    });

    it('uses shared state across processes for a shared policy', async () => {
        class Shared extends IetfApi {
            static rateLimit = { scope: 'credential', shared: true };
        }
        const store = new RateLimitStateRepositoryMemory();
        const other = new RateLimitPacer({
            sharedStore: store,
            random: () => 0,
        });
        await other.block({
            scopeKey: 'acme:credential:c1',
            policy: { shared: true },
            until: new Date(Date.now() + 60_000),
        });
        setRateLimitPacer(
            new RateLimitPacer({ sharedStore: store, random: () => 0 })
        );
        const fetch = jest.fn().mockResolvedValue(response(200));

        const error = await inQueueWorker(() =>
            make(fetch, Shared)._get({ url })
        ).catch((e) => e);

        expect(fetch).not.toHaveBeenCalled();
        expect(error).toMatchObject({ preempted: true });
    });

    it('does not mark a refused retry as unsent: the first attempt was sent', async () => {
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';
        const fetch = jest
            .fn()
            .mockResolvedValue(response(500, ietfHeaders(0)));

        const error = await inQueueWorker(() =>
            make(fetch)._get({ url })
        ).catch((e) => e);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(error).toBeInstanceOf(RateLimitError);
        expect(error.preempted).toBeFalsy();
        expect(error.paced).toBe(true);
        expect(error.message).not.toMatch(/paced: not sent/);
    });

    it('counts a refused retry under its sent status, not as paced', async () => {
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';
        const fetch = jest
            .fn()
            .mockResolvedValue(response(500, ietfHeaders(0)));
        const counts = [];
        const requester = make(fetch);
        requester.telemetry = {
            span: (_name, fn) => fn({ setAttributes() {}, setAttribute() {} }),
            count: (name, _n, attrs) => counts.push([name, attrs.status]),
        };

        await inQueueWorker(() => requester._get({ url })).catch(() => {});

        expect(counts).toContainEqual(['frigg.apimodule.requests', '429']);
        expect(counts).not.toContainEqual([
            'frigg.apimodule.requests',
            'paced',
        ]);
    });

    it('takes one retry slot per message, however many calls it defers', async () => {
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';
        const fetch = jest
            .fn()
            .mockResolvedValue(response(200, ietfHeaders(0)));
        await inQueueWorker(() => make(fetch)._get({ url }));
        const reserveRetry = jest.spyOn(pacer, 'reserveRetry');
        // The clock moves between the calls of one message.
        let clock = Date.now();
        jest.spyOn(Date, 'now').mockImplementation(() => (clock += 1));

        const errors = await runMessageScope({ messageId: 'm-1' }, () =>
            inQueueWorker(() =>
                Promise.all(
                    Array.from({ length: 5 }, () =>
                        make(fetch)
                            ._get({ url })
                            .catch((e) => e)
                    )
                )
            )
        );

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(errors.every((e) => e.preempted)).toBe(true);
        expect(reserveRetry).toHaveBeenCalledTimes(1);
        const retryAts = errors.map((e) => e.retryAt.getTime());
        expect(Math.max(...retryAts) - Math.min(...retryAts)).toBeLessThan(50);
    });

    it('takes a new retry slot for the next message', async () => {
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';
        const fetch = jest
            .fn()
            .mockResolvedValue(response(200, ietfHeaders(0)));
        await inQueueWorker(() => make(fetch)._get({ url }));
        const reserveRetry = jest.spyOn(pacer, 'reserveRetry');

        for (const messageId of ['m-1', 'm-2']) {
            await runMessageScope({ messageId }, () =>
                inQueueWorker(() => make(fetch)._get({ url }))
            ).catch(() => {});
        }

        expect(reserveRetry).toHaveBeenCalledTimes(2);
    });

    it('does nothing for a module with pacing: false', async () => {
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';
        class Off extends IetfApi {
            static rateLimit = { scope: 'credential', pacing: false };
        }
        const fetch = jest
            .fn()
            .mockResolvedValue(response(200, ietfHeaders(0)));

        await inQueueWorker(() => make(fetch, Off)._get({ url }));
        await inQueueWorker(() => make(fetch, Off)._get({ url }));

        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('does nothing when FRIGG_RATE_LIMIT_PACING is off', async () => {
        process.env.FRIGG_RATE_LIMIT_PACING = 'off';
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';
        const fetch = jest
            .fn()
            .mockResolvedValue(response(200, ietfHeaders(0)));

        await inQueueWorker(() => make(fetch)._get({ url }));
        await inQueueWorker(() => make(fetch)._get({ url }));

        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('does nothing for a module that declares no policy', async () => {
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';
        class Plain extends Requester {
            async addAuthHeaders(headers) {
                return headers;
            }
        }
        const fetch = jest
            .fn()
            .mockResolvedValue(response(200, ietfHeaders(0)));

        await inQueueWorker(() => make(fetch, Plain)._get({ url }));
        await inQueueWorker(() => make(fetch, Plain)._get({ url }));

        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('does nothing without a scope key', async () => {
        const fetch = jest
            .fn()
            .mockResolvedValue(response(200, ietfHeaders(0)));
        const requester = new IetfApi({ fetch, requestTimeoutMs: 0 });

        await inQueueWorker(() => requester._get({ url }));
        await inQueueWorker(() => requester._get({ url }));

        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('never paces a token request inside a refresh', async () => {
        const fetch = jest
            .fn()
            .mockResolvedValue(response(200, ietfHeaders(0)));
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';
        const requester = make(fetch);
        await inQueueWorker(() => requester._get({ url }));
        jest.spyOn(requester, '_isInsideRefreshFlow').mockReturnValue(true);

        await inQueueWorker(() => requester._get({ url }));

        expect(fetch).toHaveBeenCalledTimes(2);
    });
    describe('a direct call to the token endpoint', () => {
        const tokenUrl = 'https://api.example.com/oauth/token';
        class TokenApi extends IetfApi {
            _isTokenRequest(u) {
                return typeof u === 'string' && u.split('?')[0] === tokenUrl;
            }
        }

        it('is sent while the key is blocked', async () => {
            const fetch = jest
                .fn()
                .mockResolvedValue(response(200, ietfHeaders(0)));
            process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';
            const requester = make(fetch, TokenApi);
            await inQueueWorker(() => requester._get({ url }));

            // A client-credentials or password grant outside a refresh.
            await inQueueWorker(() =>
                requester._post({ url: tokenUrl, body: {} })
            );

            expect(fetch).toHaveBeenCalledTimes(2);
            // The API call is still deferred.
            const error = await inQueueWorker(() =>
                requester._get({ url })
            ).catch((e) => e);
            expect(error.preempted).toBe(true);
        });

        it('does not block the key with its headers', async () => {
            const fetch = jest
                .fn()
                .mockResolvedValueOnce(response(200, ietfHeaders(0)))
                .mockResolvedValue(response(200));
            process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';
            const requester = make(fetch, TokenApi);
            await inQueueWorker(() =>
                requester._post({ url: `${tokenUrl}?grant=1`, body: {} })
            );

            await inQueueWorker(() => requester._get({ url }));

            expect(fetch).toHaveBeenCalledTimes(2);
        });

        it('does not block the key with its 429', async () => {
            const fetch = jest
                .fn()
                .mockResolvedValueOnce(response(429, { 'retry-after': '30' }))
                .mockResolvedValue(response(200));
            const requester = make(fetch, TokenApi);
            await inQueueWorker(() =>
                requester._post({ url: tokenUrl, body: {} })
            ).catch(() => {});

            const gate = await pacer.acquire({
                scopeKey: 'acme:credential:c1',
                policy: TokenApi.rateLimit,
            });
            expect(gate.granted).toBe(true);
        });

        it('takes no retry slot for its 429 and is not marked paced', async () => {
            const fetch = jest
                .fn()
                .mockResolvedValue(response(429, { 'retry-after': '600' }));
            const reserveRetry = jest.spyOn(pacer, 'reserveRetry');
            const requester = make(fetch, TokenApi);

            const error = await inQueueWorker(() =>
                requester._post({ url: tokenUrl, body: {} })
            ).catch((e) => e);

            expect(error).toBeInstanceOf(RateLimitError);
            expect(error.paced).toBeUndefined();
            expect(reserveRetry).not.toHaveBeenCalled();
        });
    });

    it("blocks the key for the provider's wait, not for minRetryAfterMs", async () => {
        class SlowRetryApi extends IetfApi {
            static rateLimit = {
                scope: 'credential',
                minRetryAfterMs: 120_000,
            };
        }
        const fetch = jest
            .fn()
            .mockResolvedValueOnce(response(429, { 'retry-after': '2' }))
            .mockResolvedValue(response(200));

        const error = await inQueueWorker(() =>
            make(fetch, SlowRetryApi)._get({ url })
        ).catch((e) => e);
        // The 429 message itself waits at least minRetryAfterMs.
        expect(error.waitMs).toBeGreaterThanOrEqual(120_000);

        // The key is blocked for the 2 s of Retry-After only.
        const gate = await pacer.acquire({
            scopeKey: 'acme:credential:c1',
            policy: SlowRetryApi.rateLimit,
        });
        expect(gate.granted).toBe(false);
        expect(gate.waitMs).toBeLessThanOrEqual(2_000);
    });

    it('does not read the headers of a token response inside a refresh', async () => {
        const fetch = jest
            .fn()
            .mockResolvedValue(response(200, ietfHeaders(0)));
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';
        const requester = make(fetch);
        jest.spyOn(requester, '_isInsideRefreshFlow').mockReturnValue(true);
        await inQueueWorker(() => requester._get({ url }));
        requester._isInsideRefreshFlow.mockRestore();

        await inQueueWorker(() => requester._get({ url }));

        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("counts a call the pacer did not send with status 'paced'", async () => {
        const fetch = jest
            .fn()
            .mockResolvedValue(response(200, ietfHeaders(0)));
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';
        const count = jest.fn();
        const telemetry = {
            count,
            span: (_name, fn) => fn({ setAttributes() {}, setAttribute() {} }),
        };
        const requester = make(fetch);
        requester.telemetry = telemetry;

        await inQueueWorker(() => requester._request(url, { method: 'GET' }));
        await inQueueWorker(() =>
            requester._request(url, { method: 'GET' })
        ).catch(() => {});

        const statuses = count.mock.calls
            .filter(([name]) => name === 'frigg.apimodule.requests')
            .map(([, , labels]) => labels.status);
        expect(statuses).toEqual(['ok', 'paced']);
    });
    it('blocks the key for the first probe step of a 429 with no wait header', async () => {
        const fetch = jest
            .fn()
            .mockResolvedValueOnce(response(429))
            .mockResolvedValue(response(200));
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';

        const error = await inQueueWorker(() =>
            make(fetch)._get({ url })
        ).catch((e) => e);

        // A queue worker has no budget for a back-off step: the message is
        // deferred, and the key is blocked for the first probe step, so
        // other messages on it do not send a call into the same limit.
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(error).toMatchObject({ isRateLimited: true, source: 'backoff' });
        expect(error.retryAt).toBeUndefined();
        expect(error.paced).toBeUndefined();
        const gate = await pacer.acquire({
            scopeKey: 'acme:credential:c1',
            policy: IetfApi.rateLimit,
        });
        expect(gate.granted).toBe(false);
        expect(gate.waitMs).toBeGreaterThan(1_000);
        expect(gate.waitMs).toBeLessThanOrEqual(60_000);
    });

    it('a 429 with no wait header does not block the key for minRetryAfterMs', async () => {
        class SlowRetryApi extends IetfApi {
            static rateLimit = {
                scope: 'credential',
                windows: [{ name: 'burst', limit: 10, perMs: 1_000 }],
                minRetryAfterMs: 120_000,
            };
        }
        const fetch = jest
            .fn()
            .mockResolvedValueOnce(response(429))
            .mockResolvedValue(response(200));

        const error = await inQueueWorker(() =>
            make(fetch, SlowRetryApi)._get({ url })
        ).catch((e) => e);
        expect(error.waitMs).toBeGreaterThanOrEqual(120_000);

        const gate = await pacer.acquire({
            scopeKey: 'acme:credential:c1',
            policy: SlowRetryApi.rateLimit,
        });
        expect(gate.waitMs).toBeLessThanOrEqual(1_000);
    });

    it('sleeps out the first short hinted 429 in a queue worker instead of a deferral', async () => {
        const fetch = jest
            .fn()
            .mockResolvedValueOnce(response(429, { 'retry-after': '1' }))
            .mockResolvedValue(response(200));

        await inQueueWorker(() => make(fetch)._get({ url }));

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(delays.some((d) => d >= 900 && d <= 1_000)).toBe(true);
    });

    it('defers the second hinted 429 in a queue worker', async () => {
        const fetch = jest
            .fn()
            .mockResolvedValue(response(429, { 'retry-after': '1' }));

        const error = await inQueueWorker(() =>
            make(fetch)._get({ url })
        ).catch((e) => e);

        expect(error).toBeInstanceOf(RateLimitError);
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('spaces the calls of a shared policy with shared call slots', async () => {
        class Shared extends IetfApi {
            static rateLimit = {
                scope: 'credential',
                shared: true,
                windows: [{ name: 'burst', limit: 10, perMs: 1_000 }],
            };
        }
        const store = new RateLimitStateRepositoryMemory();
        // Another process took the first slot.
        const other = new RateLimitPacer({
            sharedStore: store,
            random: () => 0,
        });
        await other.acquire({
            scopeKey: 'acme:credential:c1',
            policy: Shared.rateLimit,
            budgetMs: 5_000,
        });
        setRateLimitPacer(
            new RateLimitPacer({ sharedStore: store, random: () => 0 })
        );
        const count = jest.fn();
        const requester = make(
            jest.fn().mockResolvedValue(response(200)),
            Shared
        );
        requester.telemetry = {
            count,
            span: (_name, fn) => fn({ setAttributes() {}, setAttribute() {} }),
        };

        await inQueueWorker(() => requester._get({ url }));

        expect(delays.some((d) => d > 50 && d <= 100)).toBe(true);
        expect(count).toHaveBeenCalledWith('frigg.rate_limit.paced', 1, {
            module: expect.any(String),
            outcome: 'slept',
            admission: 'shared',
        });
    });

    it('defers a call when a block came in while it slept for its slot', async () => {
        const fetch = jest.fn().mockResolvedValue(response(200));
        jest.spyOn(pacer, 'acquire').mockResolvedValue({
            granted: true,
            waitMs: 50,
            reason: 'slot',
            shared: true,
        });
        jest.spyOn(pacer, 'localBlockedUntil').mockReturnValue(
            Date.now() + 600_000
        );

        const error = await inQueueWorker(() =>
            make(fetch)._get({ url })
        ).catch((e) => e);

        expect(fetch).not.toHaveBeenCalled();
        expect(error).toMatchObject({ preempted: true, paced: true });
    });

    it('keeps a 429 block when a slow 2xx that was sent before it ends', async () => {
        let finishSlowCall;
        const fetch = jest
            .fn()
            // A slow call, sent first: its 2xx says calls remain.
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        finishSlowCall = () =>
                            resolve(response(200, ietfHeaders(9)));
                    })
            )
            // A second call, sent while the first is in flight, gets a 429.
            .mockResolvedValueOnce(response(429, { 'retry-after': '600' }))
            .mockResolvedValue(response(200, ietfHeaders(9)));

        const slow = inQueueWorker(() => make(fetch)._get({ url }));
        while (!finishSlowCall) await new Promise((r) => setImmediate(r));
        await inQueueWorker(() => make(fetch)._get({ url })).catch(() => {});
        finishSlowCall();
        await slow;

        // The next message must not call while the 429 block holds.
        const error = await inQueueWorker(() =>
            make(fetch)._get({ url })
        ).catch((e) => e);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(error).toMatchObject({ preempted: true, paced: true });
        expect(error.waitMs).toBeGreaterThan(590_000);
    });

    it('marks the errors of a module with a policy for the queue worker', async () => {
        const fetch = jest
            .fn()
            .mockResolvedValue(response(429, { 'retry-after': '600' }));
        const error = await inQueueWorker(() =>
            make(fetch)._get({ url })
        ).catch((e) => e);
        expect(error.declaredPolicy).toBe(true);
    });
});
