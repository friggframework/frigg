const { mockClient } = require('aws-sdk-client-mock');
const {
    ChangeMessageVisibilityCommand,
    GetQueueUrlCommand,
    SQSClient,
    SendMessageCommand,
} = require('@aws-sdk/client-sqs');
const {
    CreateScheduleCommand,
    SchedulerClient,
} = require('@aws-sdk/client-scheduler');
const { Worker } = require('./Worker');
const { RateLimitError } = require('../errors');
const { createMemorySink } = require('../logs');
const {
    MAX_DEFERRALS_ENV,
    MAX_DEFERRED_MS,
    MAX_DEFERRED_MS_ENV,
    RATE_LIMIT_PROBE_MS_ENV,
} = require('../queues/queue-deferral');

const NOW = Date.parse('2026-09-28T12:00:00.000Z');
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const QUEUE_NAME = 'app--dev-ExampleQueue';
const QUEUE_ARN = `arn:aws:sqs:us-east-1:123456789012:${QUEUE_NAME}`;
const QUEUE_URL = `https://sqs.us-east-1.amazonaws.com/123456789012/${QUEUE_NAME}`;
const SCHEDULER_ROLE_ARN =
    'arn:aws:iam::123456789012:role/app-dev-scheduler-role';
const BODY = { event: 'SYNC_PAGE', data: { processId: 7 } };

const ENV_KEYS = [
    'AWS_ENDPOINT',
    'FRIGG_QUEUE_MAX_RECEIVE_COUNT',
    'IS_OFFLINE',
    'SCHEDULE_GROUP_NAME',
    'SCHEDULER_PROVIDER',
    'SCHEDULER_ROLE_ARN',
    MAX_DEFERRALS_ENV,
    MAX_DEFERRED_MS_ENV,
    RATE_LIMIT_PROBE_MS_ENV,
    'FRIGG_QUEUE_MAX_PACED_DEFERRALS',
];

function rateLimited(waitMs, { reason = 'burst', module = 'hubspot' } = {}) {
    return new RateLimitError({
        resource: 'https://api.example.com/v1/items',
        response: { status: 429, bodyUsed: true },
        hint: { waitMs, reason, source: 'header' },
        waitMs,
        module,
        now: NOW,
    });
}

function sqsRecord(overrides = {}) {
    return {
        messageId: 'msg-1',
        receiptHandle: 'receipt-1',
        eventSourceARN: QUEUE_ARN,
        attributes: { ApproximateReceiveCount: '1' },
        body: JSON.stringify(BODY),
        ...overrides,
    };
}

function deferredBody(
    deferrals,
    firstDeferredAt = new Date(NOW).toISOString(),
    deferralId = 'msg-1'
) {
    return { ...BODY, _frigg: { deferrals, firstDeferredAt, deferralId } };
}

function deferredRecord(deferrals, firstDeferredAt) {
    return sqsRecord({
        body: JSON.stringify(deferredBody(deferrals, firstDeferredAt)),
    });
}

describe('Worker rate-limit deferral (ADR-049)', () => {
    let sqsMock;
    let schedulerMock;
    let sink;
    let worker;
    let savedEnv;

    beforeEach(() => {
        savedEnv = {};
        for (const key of ENV_KEYS) {
            savedEnv[key] = process.env[key];
            delete process.env[key];
        }
        jest.spyOn(Date, 'now').mockReturnValue(NOW);
        jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        sqsMock = mockClient(SQSClient);
        schedulerMock = mockClient(SchedulerClient);
        sqsMock.on(GetQueueUrlCommand).resolves({ QueueUrl: QUEUE_URL });
        sqsMock.on(SendMessageCommand).resolves({ MessageId: 'new-message' });
        sqsMock.on(ChangeMessageVisibilityCommand).resolves({});
        schedulerMock.on(CreateScheduleCommand).resolves({
            ScheduleArn:
                'arn:aws:scheduler:us-east-1:123456789012:schedule/g/n',
        });
        sink = createMemorySink();
        // These tests pin exact delays. The jitter tests turn it back on.
        process.env.FRIGG_QUEUE_DEFERRAL_JITTER_MAX_MS = '0';
        worker = new Worker();
        worker._run = jest.fn();
    });

    afterEach(() => {
        delete process.env.FRIGG_QUEUE_DEFERRAL_JITTER_MAX_MS;
        jest.restoreAllMocks();
        sqsMock.restore();
        schedulerMock.restore();
        for (const key of ENV_KEYS) {
            if (savedEnv[key] === undefined) delete process.env[key];
            else process.env[key] = savedEnv[key];
        }
    });

    const sent = () =>
        sqsMock
            .commandCalls(SendMessageCommand)
            .map((call) => call.args[0].input);
    const sentBody = (index = 0) => JSON.parse(sent()[index].MessageBody);
    const visibility = () =>
        sqsMock
            .commandCalls(ChangeMessageVisibilityCommand)
            .map((call) => call.args[0].input);
    const schedules = () =>
        schedulerMock
            .commandCalls(CreateScheduleCommand)
            .map((call) => call.args[0].input);
    const logged = (name) =>
        sink.records.filter((r) => r.eventName === `frigg.worker.${name}`);
    const run = (record = sqsRecord()) => worker.run({ Records: [record] });
    const failure = (id = 'msg-1') => ({
        batchItemFailures: [{ itemIdentifier: id }],
    });

    describe('a wait of up to 15 minutes', () => {
        it('puts the message back with DelaySeconds and a deferral counter, and reports it handled', async () => {
            worker._run.mockRejectedValue(rateLimited(60 * SECOND));

            const result = await run();

            expect(result).toEqual({ batchItemFailures: [] });
            expect(sent()).toHaveLength(1);
            expect(sent()[0]).toMatchObject({
                QueueUrl: QUEUE_URL,
                DelaySeconds: 60,
            });
            expect(sentBody()).toEqual(deferredBody(1));
            expect(worker._run).toHaveBeenCalledTimes(1);
        });

        it('rounds the delay up to whole seconds', async () => {
            worker._run.mockRejectedValue(rateLimited(1_500));
            await run();
            expect(sent()[0].DelaySeconds).toBe(2);
        });

        it('sends with a delay of 900 seconds for a wait of exactly 15 minutes', async () => {
            worker._run.mockRejectedValue(rateLimited(15 * MINUTE));
            await run();
            expect(sent()[0].DelaySeconds).toBe(900);
            expect(schedules()).toEqual([]);
        });

        it('sends with no delay when the retry time has passed', async () => {
            const error = new RateLimitError({
                resource: 'https://api.example.com/v1/items',
                response: { status: 429, bodyUsed: true },
                hint: { retryAt: new Date(NOW - 5 * SECOND), source: 'header' },
                now: NOW,
            });
            worker._run.mockRejectedValue(error);

            await run();

            expect(sent()[0].DelaySeconds).toBe(0);
        });

        it('marks the new message with the id of the message it replaces', async () => {
            worker._run.mockRejectedValue(rateLimited(60 * SECOND));

            await run();

            expect(sentBody()._frigg.deferralId).toBe('msg-1');
        });

        it('keeps the id of the first message when the message is put back again', async () => {
            worker._run.mockRejectedValue(rateLimited(60 * SECOND));

            await run(
                sqsRecord({
                    messageId: 'msg-2',
                    body: JSON.stringify(deferredBody(1, undefined, 'msg-1')),
                })
            );

            expect(sentBody()._frigg.deferralId).toBe('msg-1');
        });

        it('counts up and keeps the first deferral time on a message that was deferred before', async () => {
            const firstDeferredAt = new Date(NOW - 10 * MINUTE).toISOString();
            worker._run.mockRejectedValue(rateLimited(60 * SECOND));

            await run(deferredRecord(2, firstDeferredAt));

            expect(sentBody()._frigg).toEqual({
                deferrals: 3,
                firstDeferredAt,
                deferralId: 'msg-1',
            });
        });

        it('looks the queue URL up from the event source ARN, once per queue', async () => {
            worker._run.mockRejectedValue(rateLimited(60 * SECOND));

            await worker.run({
                Records: [sqsRecord(), sqsRecord({ messageId: 'msg-2' })],
            });

            const lookups = sqsMock.commandCalls(GetQueueUrlCommand);
            expect(lookups).toHaveLength(1);
            expect(lookups[0].args[0].input).toEqual({ QueueName: QUEUE_NAME });
            expect(sent()).toHaveLength(2);
        });

        it('tries the queue URL lookup again after it failed', async () => {
            sqsMock
                .on(GetQueueUrlCommand)
                .rejectsOnce(new Error('throttled'))
                .resolves({ QueueUrl: QUEUE_URL });
            worker._run.mockRejectedValue(rateLimited(60 * SECOND));

            const result = await worker.run({
                Records: [sqsRecord(), sqsRecord({ messageId: 'msg-2' })],
            });

            expect(result).toEqual(failure('msg-1'));
            expect(sent()).toHaveLength(1);
        });

        it('hands the deferred message to _run with the counters and a fresh delivery', async () => {
            const firstDeferredAt = new Date(NOW - MINUTE).toISOString();
            worker._run.mockResolvedValue(undefined);

            await run(deferredRecord(1, firstDeferredAt));

            expect(worker._run).toHaveBeenCalledWith(
                deferredBody(1, firstDeferredAt),
                {},
                expect.objectContaining({ receiveCount: 1 })
            );
        });
    });

    describe('a wait over 15 minutes', () => {
        beforeEach(() => {
            process.env.SCHEDULER_ROLE_ARN = SCHEDULER_ROLE_ARN;
        });

        it('schedules the message at the retry time with the one-time scheduler', async () => {
            process.env.SCHEDULE_GROUP_NAME = 'app-dev-schedules';
            worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

            const result = await run();

            expect(result).toEqual({ batchItemFailures: [] });
            expect(sent()).toEqual([]);
            expect(schedules()).toHaveLength(1);
            const [schedule] = schedules();
            expect(schedule).toMatchObject({
                Name: 'frigg-defer-msg-1',
                GroupName: 'app-dev-schedules',
                ScheduleExpression: 'at(2026-09-28T12:20:00)',
                ActionAfterCompletion: 'DELETE',
                Target: { Arn: QUEUE_ARN, RoleArn: SCHEDULER_ROLE_ARN },
            });
            expect(JSON.parse(schedule.Target.Input)).toEqual(deferredBody(1));
        });

        it('takes a schedule that exists already as scheduled', async () => {
            schedulerMock.on(CreateScheduleCommand).rejects(
                Object.assign(new Error('exists'), {
                    name: 'ConflictException',
                })
            );
            worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

            const result = await run();

            expect(result).toEqual({ batchItemFailures: [] });
            expect(visibility()).toEqual([]);
        });

        it('extends the visibility timeout when the schedule cannot be created, and reports the record failed', async () => {
            schedulerMock
                .on(CreateScheduleCommand)
                .rejects(new Error('scheduler is down'));
            worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

            const result = await run();

            expect(result).toEqual(failure());
            expect(visibility()).toEqual([
                {
                    QueueUrl: QUEUE_URL,
                    ReceiptHandle: 'receipt-1',
                    VisibilityTimeout: 1200,
                },
            ]);
            expect(logged('record_visibility_extended')).toEqual([
                expect.objectContaining({
                    scheduleError: expect.objectContaining({
                        message: 'scheduler is down',
                    }),
                }),
            ]);
        });

        it('extends the visibility timeout when the scheduler cannot be built, and tries to build it again', async () => {
            const factory = require('../infrastructure/scheduler/scheduler-service-factory');
            jest.spyOn(factory, 'createSchedulerService').mockImplementation(
                () => {
                    throw new Error('bad scheduler config');
                }
            );
            worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

            const first = await run();
            const second = await run(sqsRecord({ messageId: 'msg-2' }));

            expect(first).toEqual(failure());
            expect(second).toEqual(failure('msg-2'));
            expect(visibility()).toHaveLength(2);
            expect(logged('record_visibility_extended')).toEqual([
                expect.objectContaining({
                    scheduleError: expect.objectContaining({
                        message: 'bad scheduler config',
                    }),
                }),
                expect.objectContaining({
                    scheduleError: expect.objectContaining({
                        message: 'bad scheduler config',
                    }),
                }),
            ]);
        });

        it('never uses the mock scheduler, even when the environment names it', async () => {
            process.env.SCHEDULER_PROVIDER = 'mock';
            worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

            const result = await run();

            expect(result).toEqual(failure());
            expect(schedules()).toEqual([]);
            expect(visibility()).toHaveLength(1);
        });
    });

    describe('a wait over 15 minutes with no scheduler', () => {
        it('extends the visibility timeout to the retry time and reports the record failed', async () => {
            worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

            const result = await run();

            expect(result).toEqual(failure());
            expect(sent()).toEqual([]);
            expect(visibility()).toEqual([
                {
                    QueueUrl: QUEUE_URL,
                    ReceiptHandle: 'receipt-1',
                    VisibilityTimeout: 1200,
                },
            ]);
        });

        it('keeps the visibility timeout 20 minutes under the 12 hours that SQS counts from the receive', async () => {
            process.env[MAX_DEFERRED_MS_ENV] = String(48 * HOUR);
            worker._run.mockRejectedValue(rateLimited(13 * HOUR));

            await run();

            expect(visibility()[0].VisibilityTimeout).toBe(42_000);
        });

        it('leaves the message to SQS when the visibility change fails', async () => {
            sqsMock
                .on(ChangeMessageVisibilityCommand)
                .rejects(new Error('gone'));
            worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

            const result = await run();

            expect(result).toEqual(failure());
            expect(logged('record_failed')).toEqual([
                expect.objectContaining({
                    deferral: {
                        skipped: 'visibility_failed',
                        cause: expect.objectContaining({ message: 'gone' }),
                    },
                }),
            ]);
        });
    });

    describe('jitter and paced deferrals (ADR-049 section 6)', () => {
        beforeEach(() => {
            delete process.env.FRIGG_QUEUE_DEFERRAL_JITTER_MAX_MS;
            worker._random = () => 0.5;
        });

        const declared = (error) =>
            Object.assign(error, { declaredPolicy: true });

        it('spreads a deferral the requester did not pace over its wait', async () => {
            worker._run.mockRejectedValue(declared(rateLimited(120 * SECOND)));
            await run();
            // retryAt + 0.5 * min(120 s, 5 min)
            expect(sent()[0].DelaySeconds).toBe(180);
        });

        it('caps the spread with FRIGG_QUEUE_DEFERRAL_JITTER_MAX_MS', async () => {
            process.env.FRIGG_QUEUE_DEFERRAL_JITTER_MAX_MS = '10000';
            worker._run.mockRejectedValue(declared(rateLimited(120 * SECOND)));
            await run();
            expect(sent()[0].DelaySeconds).toBe(125);
        });

        it('keeps the exact retryAt of a module with no rate-limit policy', async () => {
            worker._run.mockRejectedValue(rateLimited(120 * SECOND));
            await run();
            expect(sent()[0].DelaySeconds).toBe(120);
        });

        it('keeps the retryAt of a paced error, which already has its slot', async () => {
            const error = rateLimited(120 * SECOND);
            error.paced = true;
            worker._run.mockRejectedValue(error);
            await run();
            expect(sent()[0].DelaySeconds).toBe(120);
        });

        it('does not count a deferral that sent no call against maxDeferrals', async () => {
            process.env[MAX_DEFERRALS_ENV] = '2';
            const error = rateLimited(2 * SECOND);
            error.paced = true;
            error.preempted = true;
            worker._run.mockRejectedValue(error);

            const result = await run(deferredRecord(2));

            expect(result).toEqual({ batchItemFailures: [] });
            expect(sentBody()._frigg).toMatchObject({
                deferrals: 2,
                pacedDeferrals: 1,
            });
        });

        it('keeps a wait inside the SQS delay range in that range', async () => {
            worker._run.mockRejectedValue(declared(rateLimited(800 * SECOND)));
            await run();
            // 0.5 * min(800 s, 5 min) would give 950 s: past the 900 s delay.
            // The spread stops at 900 s: 800 s + 0.5 * 100 s.
            expect(sent()[0].DelaySeconds).toBe(850);
            expect(visibility()).toEqual([]);
        });

        it('counts a deferral that sent no call after FRIGG_QUEUE_MAX_PACED_DEFERRALS of them', async () => {
            process.env.FRIGG_QUEUE_MAX_PACED_DEFERRALS = '3';
            const error = rateLimited(2 * SECOND);
            error.paced = true;
            error.preempted = true;
            worker._run.mockRejectedValue(error);
            const body = deferredBody(1);
            body._frigg.pacedDeferrals = 3;

            await run(sqsRecord({ body: JSON.stringify(body) }));

            expect(sentBody()._frigg).toMatchObject({
                deferrals: 2,
                pacedDeferrals: 3,
            });
        });

        it('clears the wait of a message that only the pacer deferred', async () => {
            worker.clearRateLimitWait = jest.fn().mockResolvedValue(undefined);
            worker._run.mockResolvedValue(undefined);
            const body = deferredBody(0);
            body._frigg.pacedDeferrals = 2;

            await run(sqsRecord({ body: JSON.stringify(body) }));

            expect(worker.clearRateLimitWait).toHaveBeenCalledWith(body, {
                deferralId: 'msg-1',
            });
        });

        it('still applies the time cap to a deferral that sent no call', async () => {
            const error = rateLimited(2 * SECOND);
            error.paced = true;
            error.preempted = true;
            worker._run.mockRejectedValue(error);
            const longAgo = new Date(NOW - MAX_DEFERRED_MS).toISOString();

            const result = await run(deferredRecord(1, longAgo));

            expect(result).toEqual(failure());
            expect(sent()).toEqual([]);
        });
    });

    describe('the caps', () => {
        it('reports the record failed, and sends nothing, past the deferral count', async () => {
            process.env[MAX_DEFERRALS_ENV] = '2';
            const firstDeferredAt = new Date(NOW - MINUTE).toISOString();
            worker._run.mockRejectedValue(rateLimited(60 * SECOND));

            const result = await run(deferredRecord(2, firstDeferredAt));

            expect(result).toEqual(failure());
            expect(sent()).toEqual([]);
            expect(logged('record_deferral_capped')).toEqual([
                expect.objectContaining({
                    level: 'WARN',
                    deferrals: 3,
                    maxDeferrals: 2,
                }),
            ]);
            expect(logged('record_failed')).toEqual([]);
        });

        it('reports the record failed when the retry time is past the total time', async () => {
            worker._run.mockRejectedValue(rateLimited(MAX_DEFERRED_MS + HOUR));

            const result = await run();

            expect(result).toEqual(failure());
            expect(sent()).toEqual([]);
            expect(visibility()).toEqual([]);
            expect(logged('record_deferral_capped')).toHaveLength(1);
        });

        it('counts the total time from the first deferral', async () => {
            const firstDeferredAt = new Date(
                NOW - (MAX_DEFERRED_MS - HOUR)
            ).toISOString();
            worker._run.mockRejectedValue(rateLimited(2 * HOUR));

            const result = await run(deferredRecord(1, firstDeferredAt));

            expect(result).toEqual(failure());
            expect(logged('record_deferral_capped')).toHaveLength(1);
        });

        it('writes an ERROR when a capped message is on its last delivery', async () => {
            process.env.FRIGG_QUEUE_MAX_RECEIVE_COUNT = '3';
            worker._run.mockRejectedValue(rateLimited(MAX_DEFERRED_MS + HOUR));

            await run(
                sqsRecord({ attributes: { ApproximateReceiveCount: '3' } })
            );

            expect(logged('record_lost_rate_limited')).toEqual([
                expect.objectContaining({
                    level: 'ERROR',
                    receiveCount: 3,
                    reason: 'burst',
                    maxDeferrals: 30,
                    maxDeferredMs: MAX_DEFERRED_MS,
                }),
            ]);
            expect(logged('record_deferral_capped')).toEqual([]);
        });

        it('writes no lost-message ERROR before the last delivery', async () => {
            process.env.FRIGG_QUEUE_MAX_RECEIVE_COUNT = '3';
            worker._run.mockRejectedValue(rateLimited(MAX_DEFERRED_MS + HOUR));

            await run(
                sqsRecord({ attributes: { ApproximateReceiveCount: '2' } })
            );

            expect(logged('record_lost_rate_limited')).toEqual([]);
            expect(logged('record_deferral_capped')).toHaveLength(1);
        });

        it('writes one ERROR, and no WARN, for a visibility change on the last delivery', async () => {
            process.env.FRIGG_QUEUE_MAX_RECEIVE_COUNT = '3';
            worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

            await run(
                sqsRecord({ attributes: { ApproximateReceiveCount: '3' } })
            );

            expect(logged('record_lost_rate_limited')).toEqual([
                expect.objectContaining({
                    level: 'ERROR',
                    mechanism: 'visibility',
                    visibilityTimeout: 1200,
                }),
            ]);
            expect(logged('record_visibility_extended')).toEqual([]);
        });

        it('writes one ERROR, and no record_failed, when a deferral fails on the last delivery', async () => {
            process.env.FRIGG_QUEUE_MAX_RECEIVE_COUNT = '3';
            sqsMock.on(SendMessageCommand).rejects(new Error('SQS is down'));
            worker._run.mockRejectedValue(rateLimited(60 * SECOND));

            const result = await run(
                sqsRecord({ attributes: { ApproximateReceiveCount: '3' } })
            );

            expect(result).toEqual(failure());
            expect(logged('record_lost_rate_limited')).toEqual([
                expect.objectContaining({
                    level: 'ERROR',
                    reason: 'burst',
                    deferral: {
                        skipped: 'send_failed',
                        cause: expect.objectContaining({
                            message: 'SQS is down',
                        }),
                    },
                }),
            ]);
            expect(logged('record_failed')).toEqual([]);
        });
    });

    describe('the RATE_LIMITED event', () => {
        beforeEach(() => {
            worker.decideRateLimited = jest.fn().mockResolvedValue(undefined);
        });

        const scopedError = () =>
            new RateLimitError({
                resource: 'https://api.example.com/v1/items',
                response: { status: 429, bodyUsed: true },
                hint: {
                    waitMs: 60 * SECOND,
                    reason: 'daily',
                    source: 'header',
                },
                waitMs: 60 * SECOND,
                module: 'hubspot',
                scopeKey: 'hubspot:entity:9',
                now: NOW,
            });

        it('hands the event of ADR-049 section 3 to decideRateLimited', async () => {
            worker._run.mockRejectedValue(scopedError());

            await run(
                sqsRecord({ attributes: { ApproximateReceiveCount: '2' } })
            );

            expect(worker.decideRateLimited).toHaveBeenCalledTimes(1);
            expect(worker.decideRateLimited).toHaveBeenCalledWith({
                retryAt: new Date(NOW + 60 * SECOND),
                waitMs: 60 * SECOND,
                reason: 'daily',
                module: 'hubspot',
                scopeKey: 'hubspot:entity:9',
                message: BODY,
                delivery: {
                    messageId: 'msg-1',
                    receiveCount: 2,
                    deferrals: 0,
                    pacedDeferrals: 0,
                    deferredMs: 0,
                },
            });
        });

        it('counts the deferrals and the time since the first deferral of a message that was put back before', async () => {
            const firstDeferredAt = new Date(NOW - 10 * MINUTE).toISOString();
            worker._run.mockRejectedValue(scopedError());

            await run(deferredRecord(2, firstDeferredAt));

            expect(worker.decideRateLimited.mock.calls[0][0].delivery).toEqual({
                messageId: 'msg-1',
                receiveCount: 1,
                deferrals: 2,
                pacedDeferrals: 0,
                deferredMs: 10 * MINUTE,
            });
        });

        it('leaves retryAt and waitMs undefined when the time is unknown', async () => {
            worker._run.mockRejectedValue(
                Object.assign(new Error('limited'), { isRateLimited: true })
            );

            await run();

            const [event] = worker.decideRateLimited.mock.calls[0];
            expect(event.retryAt).toBeUndefined();
            expect(event.waitMs).toBeUndefined();
        });

        it('builds no event for an error that is not a rate limit', async () => {
            worker._run.mockRejectedValue(new Error('boom'));

            await run();

            expect(worker.decideRateLimited).not.toHaveBeenCalled();
        });

        it.each([['defer'], [undefined], ['later'], ['constructor']])(
            'runs the default handler for the decision %p',
            async (decision) => {
                worker.decideRateLimited.mockResolvedValue(decision);
                worker._run.mockRejectedValue(scopedError());

                const result = await run();

                expect(result).toEqual({ batchItemFailures: [] });
                expect(sent()).toEqual([
                    expect.objectContaining({ DelaySeconds: 60 }),
                ]);
            }
        );

        it('acknowledges the record, sends nothing and writes one WARN for drop', async () => {
            worker.decideRateLimited.mockResolvedValue('drop');
            worker._run.mockRejectedValue(scopedError());

            const result = await run();

            expect(result).toEqual({ batchItemFailures: [] });
            expect(sent()).toEqual([]);
            expect(schedules()).toEqual([]);
            expect(visibility()).toEqual([]);
            expect(sink.records.filter((r) => r.level !== 'DEBUG')).toEqual([
                expect.objectContaining({
                    level: 'WARN',
                    eventName: 'frigg.worker.record_dropped',
                    reason: 'daily',
                    module: 'hubspot',
                    retryAt: new Date(NOW + 60 * SECOND).toISOString(),
                    error: expect.objectContaining({ type: 'RateLimitError' }),
                }),
            ]);
        });

        it('clears the wait of a deferred message that it drops, naming the message that set it', async () => {
            worker.decideRateLimited.mockResolvedValue('drop');
            worker.clearRateLimitWait = jest.fn().mockResolvedValue(undefined);
            worker._run.mockRejectedValue(scopedError());

            await run(
                sqsRecord({
                    messageId: 'msg-2',
                    body: JSON.stringify(deferredBody(1)),
                })
            );

            expect(worker.clearRateLimitWait).toHaveBeenCalledWith(
                deferredBody(1),
                { deferralId: 'msg-1' }
            );
        });

        it('reports the record failed, and sends nothing, for retry', async () => {
            worker.decideRateLimited.mockResolvedValue('retry');
            worker._run.mockRejectedValue(scopedError());

            const result = await run();

            expect(result).toEqual(failure());
            expect(sent()).toEqual([]);
            expect(logged('record_failed')).toEqual([
                expect.objectContaining({
                    deferral: { skipped: 'handler_retry' },
                }),
            ]);
        });

        it('takes a handler that throws as retry, and logs why', async () => {
            worker.decideRateLimited.mockRejectedValue(
                new Error('handler broke')
            );
            worker._run.mockRejectedValue(scopedError());

            const result = await run();

            expect(result).toEqual(failure());
            expect(sent()).toEqual([]);
            expect(logged('record_failed')).toEqual([
                expect.objectContaining({
                    error: expect.objectContaining({ type: 'RateLimitError' }),
                    deferral: {
                        skipped: 'handler_failed',
                        cause: expect.objectContaining({
                            message: 'handler broke',
                        }),
                    },
                }),
            ]);
        });

        it('writes one ERROR for retry on the last delivery', async () => {
            process.env.FRIGG_QUEUE_MAX_RECEIVE_COUNT = '3';
            worker.decideRateLimited.mockResolvedValue('retry');
            worker._run.mockRejectedValue(scopedError());

            await run(
                sqsRecord({ attributes: { ApproximateReceiveCount: '3' } })
            );

            expect(logged('record_lost_rate_limited')).toEqual([
                expect.objectContaining({
                    level: 'ERROR',
                    deferral: { skipped: 'handler_retry' },
                }),
            ]);
            expect(logged('record_failed')).toEqual([]);
        });

        it('makes no decision by default, so the default handler runs', async () => {
            const plain = new Worker();
            plain._run = jest.fn().mockRejectedValue(scopedError());

            const result = await plain.run({ Records: [sqsRecord()] });

            expect(result).toEqual({ batchItemFailures: [] });
            expect(sent()).toHaveLength(1);
        });
    });

    describe('a rate-limit error with no retryAt', () => {
        const untimed = () => [
            [
                'an error with isRateLimited and no retryAt',
                Object.assign(new Error('limited'), { isRateLimited: true }),
            ],
            [
                'a RateLimitError for a non-429 limit with no time',
                new RateLimitError({
                    resource: 'https://api.example.com/v1/items',
                    response: { status: 403, bodyUsed: true },
                    hint: { reason: 'daily' },
                    module: 'hubspot',
                    now: NOW,
                }),
            ],
        ];

        const probeRecord = (deferrals, probes, firstDeferredAt) =>
            sqsRecord({
                body: JSON.stringify({
                    ...BODY,
                    _frigg: {
                        deferrals,
                        probes,
                        firstDeferredAt,
                        deferralId: 'msg-1',
                    },
                }),
            });

        it.each(untimed())(
            'puts %s back for the first probe step, one minute from now',
            async (_label, error) => {
                process.env.SCHEDULER_ROLE_ARN = SCHEDULER_ROLE_ARN;
                worker._run.mockRejectedValue(error);

                const result = await run();

                expect(result).toEqual({ batchItemFailures: [] });
                expect(sent()).toEqual([
                    expect.objectContaining({ DelaySeconds: 60 }),
                ]);
                expect(sentBody()._frigg).toMatchObject({
                    deferrals: 1,
                    probes: 1,
                });
                expect(schedules()).toEqual([]);
                expect(logged('record_deferred')).toEqual([
                    expect.objectContaining({
                        mechanism: 'delay',
                        retryAt: new Date(NOW + MINUTE).toISOString(),
                        waitMs: MINUTE,
                        probe: true,
                        probes: 1,
                    }),
                ]);
                expect(logged('record_failed')).toEqual([]);
            }
        );

        it('doubles the wait for each probe of the message', async () => {
            const first = new Date(NOW - 7 * MINUTE).toISOString();
            worker._run.mockRejectedValue(untimed()[1][1]);

            await run(probeRecord(3, 3, first));

            expect(sent()).toEqual([
                expect.objectContaining({ DelaySeconds: 480 }),
            ]);
            expect(sentBody()._frigg).toMatchObject({
                deferrals: 4,
                probes: 4,
            });
        });

        it('schedules a probe at the probe interval once the doubling reaches it', async () => {
            process.env.SCHEDULER_ROLE_ARN = SCHEDULER_ROLE_ARN;
            const first = new Date(NOW - 2 * HOUR).toISOString();
            worker._run.mockRejectedValue(untimed()[1][1]);

            await run(probeRecord(8, 8, first));

            expect(schedules()).toEqual([
                expect.objectContaining({
                    ScheduleExpression: 'at(2026-09-28T13:00:00)',
                }),
            ]);
        });

        it('does not count a probe against FRIGG_QUEUE_MAX_DEFERRALS', async () => {
            process.env[MAX_DEFERRALS_ENV] = '2';
            const first = new Date(NOW - HOUR).toISOString();
            worker._run.mockRejectedValue(untimed()[1][1]);

            const result = await run(probeRecord(10, 10, first));

            expect(result).toEqual(failure());
            expect(logged('record_deferral_capped')).toEqual([]);
            expect(visibility()).toEqual([
                expect.objectContaining({ VisibilityTimeout: 3600 }),
            ]);
        });

        it('caps probes by the total time', async () => {
            const first = new Date(
                NOW - MAX_DEFERRED_MS + 30 * MINUTE
            ).toISOString();
            worker._run.mockRejectedValue(untimed()[1][1]);

            const result = await run(probeRecord(30, 30, first));

            expect(result).toEqual(failure());
            expect(logged('record_deferral_capped')).toHaveLength(1);
        });

        it("uses the module's minRetryAfterMs as the floor of a probe", async () => {
            worker._run.mockRejectedValue(
                Object.assign(new Error('limited'), {
                    isRateLimited: true,
                    minRetryAfterMs: 2 * MINUTE,
                })
            );

            await run();

            expect(sent()).toEqual([
                expect.objectContaining({ DelaySeconds: 120 }),
            ]);
        });

        it('spreads a probe with jitter, also with no declared policy', async () => {
            delete process.env.FRIGG_QUEUE_DEFERRAL_JITTER_MAX_MS;
            worker._random = () => 0.5;
            worker._run.mockRejectedValue(untimed()[0][1]);

            await run();

            // 60 s wait, spread by up to 60 s.
            expect(sent()).toEqual([
                expect.objectContaining({ DelaySeconds: 90 }),
            ]);
        });

        it('extends the visibility timeout to the probe time when there is no scheduler', async () => {
            const first = new Date(NOW - 2 * HOUR).toISOString();
            worker._run.mockRejectedValue(untimed()[1][1]);

            const result = await run(probeRecord(8, 8, first));

            expect(result).toEqual(failure());
            expect(visibility()).toEqual([
                expect.objectContaining({ VisibilityTimeout: 3600 }),
            ]);
        });

        it('reads the probe interval from FRIGG_QUEUE_RATE_LIMIT_PROBE_MS', async () => {
            process.env[RATE_LIMIT_PROBE_MS_ENV] = String(10 * MINUTE);
            const first = new Date(NOW - HOUR).toISOString();
            worker._run.mockRejectedValue(untimed()[1][1]);

            const result = await run(probeRecord(8, 8, first));

            expect(result).toEqual({ batchItemFailures: [] });
            expect(sent()).toEqual([
                expect.objectContaining({ DelaySeconds: 600 }),
            ]);
        });

        it('records the probe time as the retry time of the wait', async () => {
            worker.recordRateLimitWait = jest.fn().mockResolvedValue(undefined);
            worker._run.mockRejectedValue(untimed()[1][1]);

            await run();

            expect(worker.recordRateLimitWait.mock.calls[0][2]).toMatchObject({
                retryAt: new Date(NOW + MINUTE),
            });
        });
    });

    describe('a rate-limit error that cannot be deferred', () => {
        it.each([
            ['no event source ARN', { eventSourceARN: undefined }],
            ['a FIFO queue', { eventSourceARN: `${QUEUE_ARN}.fifo` }],
        ])('goes back to SQS as before with %s', async (_label, overrides) => {
            worker._run.mockRejectedValue(rateLimited(60 * SECOND));

            const result = await run(sqsRecord(overrides));

            expect(result).toEqual(failure());
            expect(sent()).toEqual([]);
            expect(logged('record_failed')).toEqual([
                expect.objectContaining({
                    deferral: { skipped: 'no_event_source' },
                }),
            ]);
        });

        it('goes back to SQS, and is not lost, when the send fails', async () => {
            sqsMock.on(SendMessageCommand).rejects(new Error('SQS is down'));
            worker._run.mockRejectedValue(rateLimited(60 * SECOND));

            const result = await run();

            expect(result).toEqual(failure());
            expect(logged('record_failed')).toEqual([
                expect.objectContaining({
                    deferral: {
                        skipped: 'send_failed',
                        cause: expect.objectContaining({
                            message: 'SQS is down',
                        }),
                    },
                }),
            ]);
        });

        it('goes back to SQS when the message body is not JSON', async () => {
            worker._run.mockRejectedValue(rateLimited(60 * SECOND));

            const result = await run(sqsRecord({ body: 'not json' }));

            expect(result).toEqual(failure());
            expect(sent()).toEqual([]);
        });

        it('does not touch an error that is not a rate limit', async () => {
            worker._run.mockRejectedValue(new Error('boom'));

            const result = await run();

            expect(result).toEqual(failure());
            expect(sent()).toEqual([]);
            expect(logged('record_failed')[0].deferral).toBeUndefined();
        });
    });

    describe('logging', () => {
        it('writes one WARN record_deferred with the wait, the times and the counters', async () => {
            worker._run.mockRejectedValue(
                rateLimited(60 * SECOND, { reason: 'daily' })
            );

            await run(
                sqsRecord({ attributes: { ApproximateReceiveCount: '2' } })
            );

            expect(logged('record_deferred')).toEqual([
                expect.objectContaining({
                    level: 'WARN',
                    logger: 'frigg.worker',
                    messageId: 'msg-1',
                    receiveCount: 2,
                    mechanism: 'delay',
                    waitMs: 60_000,
                    delaySeconds: 60,
                    retryAt: new Date(NOW + 60_000).toISOString(),
                    deferrals: 1,
                    firstDeferredAt: new Date(NOW).toISOString(),
                    reason: 'daily',
                    module: 'hubspot',
                    statusCode: 429,
                    error: expect.objectContaining({ type: 'RateLimitError' }),
                }),
            ]);
            expect(logged('record_failed')).toEqual([]);
        });

        it('names the schedule when the message was scheduled', async () => {
            process.env.SCHEDULER_ROLE_ARN = SCHEDULER_ROLE_ARN;
            worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

            await run();

            expect(logged('record_deferred')).toEqual([
                expect.objectContaining({
                    mechanism: 'schedule',
                    scheduleName: 'frigg-defer-msg-1',
                }),
            ]);
        });

        it('writes one WARN record_visibility_extended and no record_failed', async () => {
            worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

            await run();

            expect(logged('record_visibility_extended')).toEqual([
                expect.objectContaining({
                    level: 'WARN',
                    mechanism: 'visibility',
                    visibilityTimeout: 1200,
                    waitMs: 20 * MINUTE,
                }),
            ]);
            expect(logged('record_failed')).toEqual([]);
        });
    });

    describe('the run state hooks', () => {
        beforeEach(() => {
            worker.recordRateLimitWait = jest.fn().mockResolvedValue(undefined);
            worker.clearRateLimitWait = jest.fn().mockResolvedValue(undefined);
        });

        const keepWaitInMemory = () => {
            const store = { wait: null };
            worker.recordRateLimitWait.mockImplementation(
                async (body, error, state) => {
                    store.wait = state;
                }
            );
            worker.clearRateLimitWait.mockImplementation(
                async (body, { deferralId }) => {
                    if (store.wait?.deferralId === deferralId) {
                        store.wait = null;
                    }
                }
            );
            return store;
        };

        it('records the wait before the delayed message is sent, so a new message that runs at once clears it', async () => {
            const store = keepWaitInMemory();
            sqsMock.on(SendMessageCommand).callsFake(async (input) => {
                const body = JSON.parse(input.MessageBody);
                await worker.clearRateLimitWait(body, {
                    deferralId: body._frigg.deferralId,
                });
                return { MessageId: 'new-message' };
            });
            worker._run.mockRejectedValue(rateLimited(0));

            const result = await run();

            expect(result).toEqual({ batchItemFailures: [] });
            expect(sent()).toHaveLength(1);
            expect(store.wait).toBeNull();
        });

        it('records the wait of a delayed message', async () => {
            worker._run.mockRejectedValue(rateLimited(60 * SECOND));

            await run();

            expect(worker.recordRateLimitWait).toHaveBeenCalledTimes(1);
            const [body, error, state] =
                worker.recordRateLimitWait.mock.calls[0];
            expect(body).toEqual(BODY);
            expect(error).toBeInstanceOf(RateLimitError);
            expect(state).toEqual({
                status: 'WAITING',
                mechanism: 'delay',
                deferrals: 1,
                deferralId: 'msg-1',
                retryAt: new Date(NOW + 60_000),
            });
        });

        it('leaves no wait when the delayed message could not be sent', async () => {
            const store = keepWaitInMemory();
            sqsMock.on(SendMessageCommand).rejects(new Error('SQS is down'));
            worker._run.mockRejectedValue(rateLimited(60 * SECOND));

            const result = await run();

            expect(result).toEqual(failure());
            expect(store.wait).toBeNull();
        });

        it('records nothing when the visibility change fails', async () => {
            sqsMock
                .on(ChangeMessageVisibilityCommand)
                .rejects(new Error('gone'));
            worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

            await run();

            expect(worker.recordRateLimitWait).not.toHaveBeenCalled();
        });

        it('records EXHAUSTED when a cap ended the deferrals', async () => {
            worker._run.mockRejectedValue(rateLimited(MAX_DEFERRED_MS + HOUR));

            await run();

            expect(worker.recordRateLimitWait.mock.calls[0][2]).toMatchObject({
                status: 'EXHAUSTED',
            });
        });

        it('records EXHAUSTED for a visibility change on the last delivery', async () => {
            process.env.FRIGG_QUEUE_MAX_RECEIVE_COUNT = '3';
            worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

            await run(
                sqsRecord({ attributes: { ApproximateReceiveCount: '3' } })
            );

            expect(worker.recordRateLimitWait.mock.calls[0][2]).toMatchObject({
                status: 'EXHAUSTED',
                mechanism: 'visibility',
                deferralId: 'msg-1',
            });
        });

        it('clears the wait after a deferred message succeeds, naming the message that set it', async () => {
            worker._run.mockResolvedValue(undefined);

            await run(
                sqsRecord({
                    messageId: 'msg-2',
                    body: JSON.stringify(deferredBody(1)),
                })
            );

            expect(worker.clearRateLimitWait).toHaveBeenCalledWith(
                deferredBody(1),
                { deferralId: 'msg-1' }
            );
        });

        it('clears the wait after a redelivered message succeeds, naming that message', async () => {
            worker._run.mockResolvedValue(undefined);

            await run(
                sqsRecord({ attributes: { ApproximateReceiveCount: '2' } })
            );

            expect(worker.clearRateLimitWait).toHaveBeenCalledWith(BODY, {
                deferralId: 'msg-1',
            });
        });

        it('does not clear anything after a first delivery', async () => {
            worker._run.mockResolvedValue(undefined);

            await run();

            expect(worker.clearRateLimitWait).not.toHaveBeenCalled();
        });

        it('logs a failing hook and still reports the message handled', async () => {
            worker.recordRateLimitWait.mockRejectedValue(
                new Error('database is down')
            );
            worker._run.mockRejectedValue(rateLimited(60 * SECOND));

            const result = await run();

            expect(result).toEqual({ batchItemFailures: [] });
            expect(logged('rate_limit_state_failed')).toEqual([
                expect.objectContaining({
                    level: 'WARN',
                    operation: 'record',
                    error: expect.objectContaining({
                        message: 'database is down',
                    }),
                }),
            ]);
        });

        it('logs a failing clear and still counts the message a success', async () => {
            worker.clearRateLimitWait.mockRejectedValue(
                new Error('database is down')
            );
            worker._run.mockResolvedValue(undefined);

            const result = await run(
                sqsRecord({ attributes: { ApproximateReceiveCount: '2' } })
            );

            expect(result).toEqual({ batchItemFailures: [] });
            expect(logged('rate_limit_state_failed')).toEqual([
                expect.objectContaining({ operation: 'clear' }),
            ]);
        });
    });

    describe('the rate-limit message hook', () => {
        beforeEach(() => {
            worker.recordRateLimitMessage = jest
                .fn()
                .mockResolvedValue(undefined);
        });

        const messageCalls = () =>
            worker.recordRateLimitMessage.mock.calls.map(
                ([body, error, limit]) => ({ body, error, limit })
            );

        it('writes the message for a wait past the delay tier', async () => {
            process.env.SCHEDULER_ROLE_ARN = SCHEDULER_ROLE_ARN;
            worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

            await run();

            expect(messageCalls()).toEqual([
                {
                    body: BODY,
                    error: expect.any(RateLimitError),
                    limit: {
                        retryAt: new Date(NOW + 20 * MINUTE),
                        capped: false,
                    },
                },
            ]);
        });

        it('writes the message when the visibility timeout carries the wait', async () => {
            worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

            const result = await run();

            expect(result).toEqual(failure());
            expect(messageCalls()).toHaveLength(1);
        });

        it('writes no message for the first short probes', async () => {
            worker._run.mockRejectedValue(
                Object.assign(new Error('limited'), { isRateLimited: true })
            );

            await run();

            expect(sent()).toEqual([
                expect.objectContaining({ DelaySeconds: 60 }),
            ]);
            expect(worker.recordRateLimitMessage).not.toHaveBeenCalled();
        });

        it('writes the message when short waits add up to more than 15 minutes', async () => {
            worker._run.mockRejectedValue(
                Object.assign(new Error('limited'), { isRateLimited: true })
            );
            const first = new Date(NOW - 7 * MINUTE).toISOString();

            await run(
                sqsRecord({
                    body: JSON.stringify({
                        ...BODY,
                        _frigg: {
                            deferrals: 3,
                            probes: 3,
                            firstDeferredAt: first,
                            deferralId: 'msg-1',
                        },
                    }),
                })
            );

            // 7 minutes so far, plus an 8 minute probe: 15 minutes and 0 s
            // is not more than 15 minutes. One more second would be.
            expect(worker.recordRateLimitMessage).not.toHaveBeenCalled();

            sqsMock.resetHistory();
            const later = new Date(NOW - 7 * MINUTE - SECOND).toISOString();
            await run(
                sqsRecord({
                    body: JSON.stringify({
                        ...BODY,
                        _frigg: {
                            deferrals: 3,
                            probes: 3,
                            firstDeferredAt: later,
                            deferralId: 'msg-1',
                        },
                    }),
                })
            );
            expect(messageCalls()[0].limit).toEqual({
                retryAt: new Date(NOW + 8 * MINUTE),
                capped: false,
            });
        });

        it('writes the message when a cap ended the deferrals', async () => {
            process.env[MAX_DEFERRALS_ENV] = '2';
            worker._run.mockRejectedValue(rateLimited(60 * SECOND));

            await run(deferredRecord(2, new Date(NOW - MINUTE).toISOString()));

            expect(messageCalls()[0].limit).toEqual({
                retryAt: new Date(NOW + 60 * SECOND),
                capped: true,
            });
        });

        it('writes no message for a wait of up to 15 minutes', async () => {
            worker._run.mockRejectedValue(rateLimited(15 * MINUTE));

            await run();

            expect(sent()).toHaveLength(1);
            expect(worker.recordRateLimitMessage).not.toHaveBeenCalled();
        });

        it('writes no message when the record was not deferred', async () => {
            sqsMock
                .on(ChangeMessageVisibilityCommand)
                .rejects(new Error('gone'));
            worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

            await run();

            expect(worker.recordRateLimitMessage).not.toHaveBeenCalled();
        });

        it.each([['drop'], ['retry']])(
            'writes no message when the RATE_LIMITED handler decides %s',
            async (decision) => {
                worker.decideRateLimited = jest
                    .fn()
                    .mockResolvedValue(decision);
                worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

                await run();

                expect(worker.recordRateLimitMessage).not.toHaveBeenCalled();
            }
        );

        it('logs a failing hook and keeps the outcome', async () => {
            process.env.SCHEDULER_ROLE_ARN = SCHEDULER_ROLE_ARN;
            worker.recordRateLimitMessage.mockRejectedValue(
                new Error('database is down')
            );
            worker._run.mockRejectedValue(rateLimited(20 * MINUTE));

            const result = await run();

            expect(result).toEqual({ batchItemFailures: [] });
            expect(schedules()).toHaveLength(1);
            expect(logged('rate_limit_message_failed')).toEqual([
                expect.objectContaining({
                    level: 'WARN',
                    error: expect.objectContaining({
                        message: 'database is down',
                    }),
                }),
            ]);
            expect(logged('record_deferred')).toHaveLength(1);
        });
    });

    describe('the SQS client', () => {
        it('is built with the offline and endpoint options', () => {
            process.env.AWS_ENDPOINT = 'http://localhost:4566';
            process.env.IS_OFFLINE = 'true';
            const constructed = [];

            jest.isolateModules(() => {
                jest.doMock('@aws-sdk/client-sqs', () => ({
                    ...jest.requireActual('@aws-sdk/client-sqs'),
                    SQSClient: jest.fn((config) => {
                        constructed.push(config);
                        return { send: jest.fn() };
                    }),
                }));
                require('./Worker');
            });

            expect(constructed.length).toBeGreaterThan(0);
            for (const config of constructed) {
                expect(config).toMatchObject({
                    endpoint: 'http://localhost:4566',
                    region: 'us-east-1',
                });
            }
        });
    });
});
