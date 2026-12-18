const {
    MAX_DEFERRALS,
    MAX_DEFERRALS_ENV,
    MAX_DEFERRED_MS,
    MAX_DEFERRED_MS_ENV,
    RATE_LIMIT_PROBE_MS,
    RATE_LIMIT_PROBE_MS_ENV,
    RATE_LIMIT_PROBE_START_MS,
    RATE_LIMIT_PROBE_START_MS_ENV,
    MAX_DELAY_SECONDS,
    MAX_VISIBILITY_TIMEOUT_SECONDS,
    isDeferralCapped,
    jitteredRetryAt,
    nextDeferral,
    probeWaitMs,
    readDeferral,
    readDeferralLimits,
    withDeferral,
} = require('./queue-deferral');

const NOW = Date.parse('2026-09-28T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

describe('queue-deferral', () => {
    it('exposes the SQS limits and the default caps', () => {
        expect(MAX_DELAY_SECONDS).toBe(900);
        expect(MAX_VISIBILITY_TIMEOUT_SECONDS).toBe(43_200);
        expect(MAX_DEFERRALS).toBe(30);
        expect(MAX_DEFERRED_MS).toBe(26 * HOUR);
        expect(MAX_DEFERRALS_ENV).toBe('FRIGG_QUEUE_MAX_DEFERRALS');
        expect(MAX_DEFERRED_MS_ENV).toBe('FRIGG_QUEUE_MAX_DEFERRED_MS');
        expect(RATE_LIMIT_PROBE_MS).toBe(HOUR);
        expect(RATE_LIMIT_PROBE_MS_ENV).toBe('FRIGG_QUEUE_RATE_LIMIT_PROBE_MS');
        expect(RATE_LIMIT_PROBE_START_MS).toBe(60_000);
        expect(RATE_LIMIT_PROBE_START_MS_ENV).toBe(
            'FRIGG_QUEUE_RATE_LIMIT_PROBE_START_MS'
        );
    });

    describe('readDeferralLimits', () => {
        it('returns the defaults when the environment sets nothing', () => {
            expect(readDeferralLimits({})).toEqual({
                maxDeferrals: 30,
                maxDeferredMs: 26 * HOUR,
                probeMs: HOUR,
                probeStartMs: 60_000,
                jitterMaxMs: 5 * 60 * 1000,
                maxPacedDeferrals: 100,
            });
        });

        it('reads every limit from the environment', () => {
            expect(
                readDeferralLimits({
                    [MAX_DEFERRALS_ENV]: '3',
                    [MAX_DEFERRED_MS_ENV]: '7200000',
                    [RATE_LIMIT_PROBE_MS_ENV]: '600000',
                    [RATE_LIMIT_PROBE_START_MS_ENV]: '30000',
                    FRIGG_QUEUE_DEFERRAL_JITTER_MAX_MS: '30000',
                    FRIGG_QUEUE_MAX_PACED_DEFERRALS: '7',
                })
            ).toEqual({
                maxDeferrals: 3,
                maxDeferredMs: 7_200_000,
                probeMs: 600_000,
                probeStartMs: 30_000,
                jitterMaxMs: 30_000,
                maxPacedDeferrals: 7,
            });
        });

        it.each(['0', '-1', '1.5', 'many', ''])(
            'ignores the value %j',
            (value) => {
                expect(
                    readDeferralLimits({
                        [MAX_DEFERRALS_ENV]: value,
                        [MAX_DEFERRED_MS_ENV]: value,
                        [RATE_LIMIT_PROBE_MS_ENV]: value,
                        [RATE_LIMIT_PROBE_START_MS_ENV]: value,
                    })
                ).toEqual({
                    maxDeferrals: 30,
                    maxDeferredMs: 26 * HOUR,
                    probeMs: HOUR,
                    probeStartMs: 60_000,
                    jitterMaxMs: 5 * 60 * 1000,
                    maxPacedDeferrals: 100,
                });
            }
        );

        it('keeps the first probe step within the probe interval', () => {
            expect(
                readDeferralLimits({
                    [RATE_LIMIT_PROBE_MS_ENV]: '30000',
                    [RATE_LIMIT_PROBE_START_MS_ENV]: '120000',
                })
            ).toMatchObject({ probeMs: 30_000, probeStartMs: 30_000 });
        });

        it('reads process.env when no environment is given', () => {
            const previous = process.env[MAX_DEFERRALS_ENV];
            process.env[MAX_DEFERRALS_ENV] = '4';
            try {
                expect(readDeferralLimits().maxDeferrals).toBe(4);
            } finally {
                if (previous === undefined)
                    delete process.env[MAX_DEFERRALS_ENV];
                else process.env[MAX_DEFERRALS_ENV] = previous;
            }
        });
    });

    describe('probeWaitMs', () => {
        const limits = { probeStartMs: 60_000, probeMs: HOUR };

        it('doubles from the first step for each probe, up to the probe interval', () => {
            expect(
                [0, 1, 2, 3, 4, 5, 6, 7, 40].map((probes) =>
                    probeWaitMs({ ...limits, probes })
                )
            ).toEqual([
                60_000,
                120_000,
                240_000,
                480_000,
                960_000,
                1_920_000,
                HOUR,
                HOUR,
                HOUR,
            ]);
        });

        it('starts at the first step when the message has no probes', () => {
            expect(probeWaitMs({ ...limits, probes: undefined })).toBe(60_000);
        });

        it("uses the module's minRetryAfterMs as the floor", () => {
            expect(probeWaitMs({ ...limits, floorMs: 120_000 })).toBe(120_000);
            expect(
                probeWaitMs({ ...limits, probes: 3, floorMs: 120_000 })
            ).toBe(480_000);
            expect(probeWaitMs({ ...limits, floorMs: 2 * HOUR })).toBe(
                2 * HOUR
            );
        });

        it.each([undefined, -1, Number.NaN])(
            'ignores a floor of %p',
            (floorMs) => {
                expect(probeWaitMs({ ...limits, floorMs })).toBe(60_000);
            }
        );
    });

    describe('readDeferral', () => {
        it('reads zero deferrals from a body with no _frigg', () => {
            expect(readDeferral({ event: 'X' })).toEqual({
                deferrals: 0,
                firstDeferredAt: undefined,
            });
            expect(readDeferral(undefined)).toEqual({
                deferrals: 0,
                firstDeferredAt: undefined,
            });
        });

        it('reads the counters of a deferred body', () => {
            const firstDeferredAt = new Date(NOW).toISOString();
            expect(
                readDeferral({ _frigg: { deferrals: 2, firstDeferredAt } })
            ).toEqual({ deferrals: 2, firstDeferredAt });
        });

        it.each([
            [{ deferrals: -1 }],
            [{ deferrals: 1.5 }],
            [{ deferrals: 'two' }],
            [{ firstDeferredAt: 'yesterday' }],
            [{ firstDeferredAt: 5 }],
        ])('ignores an invalid counter %j', (frigg) => {
            expect(readDeferral({ _frigg: frigg })).toEqual({
                deferrals: 0,
                firstDeferredAt: undefined,
            });
        });
    });

    describe('nextDeferral', () => {
        it('starts at 1 and stamps the first deferral time', () => {
            expect(nextDeferral({ event: 'X' }, NOW)).toEqual({
                deferrals: 1,
                firstDeferredAt: new Date(NOW).toISOString(),
            });
        });

        it('counts a probe in deferrals and in probes', () => {
            const firstDeferredAt = new Date(NOW - HOUR).toISOString();
            expect(
                nextDeferral(
                    { _frigg: { deferrals: 2, probes: 1, firstDeferredAt } },
                    NOW,
                    'msg-1',
                    { probe: true }
                )
            ).toEqual({
                deferrals: 3,
                probes: 2,
                firstDeferredAt,
                deferralId: 'msg-1',
            });
        });

        it('keeps the probe count on a deferral with a known retry time', () => {
            const firstDeferredAt = new Date(NOW - HOUR).toISOString();
            expect(
                nextDeferral(
                    { _frigg: { deferrals: 2, probes: 1, firstDeferredAt } },
                    NOW,
                    'msg-1'
                )
            ).toMatchObject({ deferrals: 3, probes: 1 });
        });

        it('adds one and keeps the first deferral time', () => {
            const firstDeferredAt = new Date(NOW - HOUR).toISOString();
            expect(
                nextDeferral({ _frigg: { deferrals: 2, firstDeferredAt } }, NOW)
            ).toEqual({ deferrals: 3, firstDeferredAt });
        });
    });

    describe('nextDeferral of the pacer (preempted)', () => {
        it('does not count it, and counts it as paced', () => {
            expect(
                nextDeferral({ event: 'X' }, NOW, 'm-1', { preempted: true })
            ).toEqual({
                deferrals: 0,
                pacedDeferrals: 1,
                firstDeferredAt: new Date(NOW).toISOString(),
                deferralId: 'm-1',
            });
        });

        it('counts it as a normal deferral past maxPacedDeferrals', () => {
            const firstDeferredAt = new Date(NOW - HOUR).toISOString();
            expect(
                nextDeferral(
                    {
                        _frigg: {
                            deferrals: 1,
                            pacedDeferrals: 2,
                            firstDeferredAt,
                        },
                    },
                    NOW,
                    'm-1',
                    { preempted: true, maxPacedDeferrals: 2 }
                )
            ).toMatchObject({ deferrals: 2, pacedDeferrals: 2 });
        });
    });

    describe('jitteredRetryAt', () => {
        const retryAt = (ms) => new Date(NOW + ms);

        it('adds a random part of min(wait, jitterMaxMs)', () => {
            expect(
                jitteredRetryAt(
                    retryAt(HOUR),
                    HOUR,
                    { jitterMaxMs: 60_000 },
                    () => 0.5
                )
            ).toEqual(retryAt(HOUR + 30_000));
        });

        it('keeps a retry inside the 900 s delay range in that range', () => {
            expect(
                jitteredRetryAt(
                    retryAt(890_000),
                    890_000,
                    { jitterMaxMs: 300_000, now: NOW },
                    () => 0.999
                ).getTime()
            ).toBeLessThanOrEqual(NOW + 900_000);
        });

        it('does not clamp a retry already past the delay range', () => {
            expect(
                jitteredRetryAt(
                    retryAt(HOUR),
                    HOUR,
                    { jitterMaxMs: 300_000, now: NOW },
                    () => 0.5
                )
            ).toEqual(retryAt(HOUR + 150_000));
        });
    });

    describe('withDeferral', () => {
        it('puts the counters in _frigg and keeps the rest of the body', () => {
            const body = {
                event: 'X',
                data: { processId: 4 },
                _frigg: { other: true },
            };
            const deferral = {
                deferrals: 1,
                firstDeferredAt: new Date(NOW).toISOString(),
            };
            expect(withDeferral(body, deferral)).toEqual({
                event: 'X',
                data: { processId: 4 },
                _frigg: { other: true, ...deferral },
            });
            expect(body._frigg).toEqual({ other: true });
        });
    });

    describe('isDeferralCapped', () => {
        const limits = { maxDeferrals: 3, maxDeferredMs: 2 * HOUR };
        const first = new Date(NOW).toISOString();

        it('does not cap a deferral inside both limits', () => {
            expect(
                isDeferralCapped(
                    {
                        deferrals: 3,
                        firstDeferredAt: first,
                        retryAt: new Date(NOW + HOUR),
                    },
                    limits
                )
            ).toBe(false);
        });

        it('caps a deferral past the count', () => {
            expect(
                isDeferralCapped(
                    {
                        deferrals: 4,
                        firstDeferredAt: first,
                        retryAt: new Date(NOW + 1_000),
                    },
                    limits
                )
            ).toBe(true);
        });

        it('caps probes by time only, not by the count', () => {
            const deferral = {
                deferrals: 40,
                probes: 38,
                firstDeferredAt: first,
                retryAt: new Date(NOW + HOUR),
            };
            expect(isDeferralCapped(deferral, limits)).toBe(false);
            expect(
                isDeferralCapped(
                    { ...deferral, retryAt: new Date(NOW + 3 * HOUR) },
                    limits
                )
            ).toBe(true);
            expect(isDeferralCapped({ ...deferral, probes: 36 }, limits)).toBe(
                true
            );
        });

        it('caps a deferral whose retry time is past the total time, counted from the first deferral', () => {
            expect(
                isDeferralCapped(
                    {
                        deferrals: 2,
                        firstDeferredAt: first,
                        retryAt: new Date(NOW + 2 * HOUR + 1),
                    },
                    limits
                )
            ).toBe(true);
            expect(
                isDeferralCapped(
                    {
                        deferrals: 2,
                        firstDeferredAt: first,
                        retryAt: new Date(NOW + 2 * HOUR),
                    },
                    limits
                )
            ).toBe(false);
        });
    });
});
