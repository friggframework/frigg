const { ReportEventFailure } = require('./report-event-failure');
const { UpdateIntegrationMessages } = require('./update-integration-messages');
const {
    TestIntegrationRepository,
} = require('../tests/doubles/test-integration-repository');
const { RateLimitError } = require('../../errors/rate-limit-error');
const { HaltError } = require('../../errors/halt-error');

const TITLE = 'Contact sync failed';

const httpError = (statusCode, message = `HTTP ${statusCode}`) =>
    Object.assign(new Error(message), { statusCode });

const queueDelivery = ({ receiveCount = 1, maxReceiveCount = 3 } = {}) => ({
    receiveCount,
    maxReceiveCount,
    isLastAttempt: receiveCount >= maxReceiveCount,
});

const rateLimited = (flags = {}) =>
    Object.assign(
        new RateLimitError({
            resource: 'https://api.example.com/contacts',
            waitMs: 9_000,
            hint: { reason: 'burst', source: 'pacer' },
        }),
        { statusCode: 429 },
        flags
    );

describe('ReportEventFailure', () => {
    let repository;
    let integrationId;
    let useCase;

    beforeEach(async () => {
        repository = new TestIntegrationRepository();
        integrationId = (await repository.createIntegration([], 'user-1', {}))
            .id;
        useCase = new ReportEventFailure({
            updateIntegrationMessages: new UpdateIntegrationMessages({
                integrationRepository: repository,
            }),
        });
    });

    const errors = async () =>
        (await repository.findIntegrationMessages(integrationId, 'errors')).map(
            ({ title, message }) => ({ title, message })
        );

    it('requires updateIntegrationMessages', () => {
        expect(() => new ReportEventFailure({})).toThrow(
            'updateIntegrationMessages is required'
        );
    });

    it('reports a failed HTTP event with its status, not its message', async () => {
        const reported = await useCase.execute({
            integrationId,
            title: TITLE,
            error: httpError(500, 'GET https://x 500 Bearer secret-token'),
        });

        expect(reported).toBe(true);
        expect(await errors()).toEqual([
            { title: TITLE, message: `${TITLE}: HTTP 500` },
        ]);
    });

    describe('a rate-limited event, which core defers and tells the user about itself', () => {
        it.each([
            ['held back by pacing', { paced: true, preempted: true }],
            ['refused by the provider', {}],
        ])('%s: is not reported', async (_, flags) => {
            const reported = await useCase.execute({
                integrationId,
                title: TITLE,
                error: rateLimited(flags),
                delivery: queueDelivery({ receiveCount: 3 }),
            });

            expect(reported).toBe(false);
            expect(await errors()).toEqual([]);
        });

        it('is not reported from an HTTP event either', async () => {
            const reported = await useCase.execute({
                integrationId,
                title: TITLE,
                error: rateLimited(),
            });

            expect(reported).toBe(false);
        });
    });

    describe('a queued event', () => {
        it('is not reported while the queue retries it', async () => {
            const reported = await useCase.execute({
                integrationId,
                title: TITLE,
                error: httpError(503),
                delivery: queueDelivery({ receiveCount: 1 }),
            });

            expect(reported).toBe(false);
            expect(await errors()).toEqual([]);
        });

        it('is reported on its last attempt', async () => {
            const reported = await useCase.execute({
                integrationId,
                title: TITLE,
                error: httpError(503),
                delivery: queueDelivery({ receiveCount: 3 }),
            });

            expect(reported).toBe(true);
            expect(await errors()).toEqual([
                { title: TITLE, message: `${TITLE}: HTTP 503` },
            ]);
        });

        it.each([400, 401, 403, 404, 422])(
            'is reported at once for a permanent %s, which core discards',
            async (statusCode) => {
                const reported = await useCase.execute({
                    integrationId,
                    title: TITLE,
                    error: httpError(statusCode),
                    delivery: queueDelivery({ receiveCount: 1 }),
                });

                expect(reported).toBe(true);
            }
        );

        it.each([408, 429])(
            'is not reported at once for a %s, which the queue retries',
            async (statusCode) => {
                const reported = await useCase.execute({
                    integrationId,
                    title: TITLE,
                    error: httpError(statusCode),
                    delivery: queueDelivery({ receiveCount: 1 }),
                });

                expect(reported).toBe(false);
            }
        );

        it('is reported at once for a HaltError', async () => {
            const reported = await useCase.execute({
                integrationId,
                title: TITLE,
                error: new HaltError('Record cannot be synced'),
                delivery: queueDelivery({ receiveCount: 1 }),
            });

            expect(reported).toBe(true);
            expect(await errors()).toEqual([
                { title: TITLE, message: `${TITLE}: Record cannot be synced` },
            ]);
        });

        it('is reported at once when the queue does not say how many attempts remain', async () => {
            const reported = await useCase.execute({
                integrationId,
                title: TITLE,
                error: httpError(503),
                delivery: {
                    receiveCount: 1,
                    maxReceiveCount: undefined,
                    isLastAttempt: false,
                },
            });

            expect(reported).toBe(true);
        });
    });

    it('reports the message of an error without a status, without secrets and cut to 200 characters', async () => {
        const error = new Error(
            `Sync of client failed: Bearer abcdef0123456789abcdef ${'x'.repeat(
                400
            )}`
        );

        await useCase.execute({ integrationId, title: TITLE, error });

        const [{ message }] = await errors();
        expect(message.startsWith(`${TITLE}: Sync of client failed: `)).toBe(
            true
        );
        expect(message).not.toContain('abcdef0123456789abcdef');
        expect(message.length).toBeLessThanOrEqual(TITLE.length + 2 + 200);
    });

    it('reports nothing without an integration id or a title', async () => {
        await expect(
            useCase.execute({ title: TITLE, error: httpError(500) })
        ).resolves.toBe(false);
        await expect(
            useCase.execute({ integrationId, title: '', error: httpError(500) })
        ).resolves.toBe(false);
        expect(await errors()).toEqual([]);
    });
});
