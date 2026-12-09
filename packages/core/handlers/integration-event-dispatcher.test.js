jest.mock('../database/config', () => ({
    DB_TYPE: 'mongodb',
    getDatabaseType: jest.fn(() => 'mongodb'),
    PRISMA_LOG_LEVEL: 'error,warn',
}));

const { IntegrationEventDispatcher } = require('./integration-event-dispatcher');
const { IntegrationBase } = require('../integrations/integration-base');
const { RateLimitError } = require('../errors/rate-limit-error');

class TestIntegration extends IntegrationBase {
    static Definition = {
        name: 'test-integration',
        version: '1.0.0',
        modules: {},
        routes: [
            { path: '/auth', method: 'GET', event: 'AUTH_REQUEST' },
            { path: '/data', method: 'GET', event: 'LOAD_DATA' },
            { path: '/job', method: 'POST', event: 'TEST_EVENT' },
            { path: '/dynamic', method: 'GET', event: 'DYNAMIC_EVENT' },
        ],
    };

    constructor(params) {
        super(params);
        this.events = {
            AUTH_REQUEST: { handler: this.authRequest.bind(this) },
            LOAD_DATA: { handler: this.loadData.bind(this) },
            TEST_EVENT: { handler: this.testHandler.bind(this) },
        };
    }

    async authRequest() {
        TestIntegration.latestInstance = this;
        return {
            success: true,
            hydrated: this.isHydrated,
        };
    }

    async loadData() {
        this.assertHydrated('loadData requires hydration');
        return { success: true };
    }

    async testHandler({ data }) {
        TestIntegration.latestInstance = this;
        return { received: data };
    }

    async initialize() {
        this.events = {
            ...this.events,
            DYNAMIC_EVENT: { handler: this.dynamicHandler.bind(this) },
        };
    }

    async dynamicHandler() {
        TestIntegration.latestInstance = this;
        return { dynamic: true };
    }
}

describe('IntegrationEventDispatcher', () => {
    const createDispatcher = () =>
        new IntegrationEventDispatcher(new TestIntegration());

    beforeEach(() => {
        TestIntegration.latestInstance = null;
    });

    describe('dispatchHttp', () => {
        it('creates a stateless integration instance for HTTP events', async () => {
            const dispatcher = createDispatcher();
            const result = await dispatcher.dispatchHttp({
                event: 'AUTH_REQUEST',
                req: {},
                res: {},
                next: jest.fn(),
            });

            expect(result).toEqual({ success: true, hydrated: false });
            expect(TestIntegration.latestInstance).toBeInstanceOf(TestIntegration);
            expect(TestIntegration.latestInstance.isHydrated).toBe(false);
        });

        it('calls initialize to register dynamic events', async () => {
            const dispatcher = createDispatcher();
            await dispatcher.integrationInstance.initialize();
            const result = await dispatcher.dispatchHttp({
                event: 'DYNAMIC_EVENT',
                req: {},
                res: {},
                next: jest.fn(),
            });

            expect(result).toEqual({ dynamic: true });
            expect(TestIntegration.latestInstance).toBeInstanceOf(TestIntegration);
        });

        it('throws when requesting an unknown event', async () => {
            const dispatcher = createDispatcher();
            await expect(
                dispatcher.dispatchHttp({
                    event: 'UNKNOWN',
                    req: {},
                    res: {},
                    next: jest.fn(),
                })
            ).rejects.toThrow('Event UNKNOWN not registered for test-integration');
        });

        it('does not hydrate automatically for handlers that require data', async () => {
            const dispatcher = createDispatcher();
            await expect(
                dispatcher.dispatchHttp({
                    event: 'LOAD_DATA',
                    req: {},
                    res: {},
                    next: jest.fn(),
                })
            ).rejects.toThrow('loadData requires hydration');
        });
    });

    describe('dispatchJob', () => {
        it('creates a stateless integration instance for job events', async () => {
            const payload = { foo: 'bar' };
            const dispatcher = createDispatcher();
            const result = await dispatcher.dispatchJob({
                event: 'TEST_EVENT',
                data: payload,
                context: {},
            });

            expect(result).toEqual({ received: payload });
            expect(TestIntegration.latestInstance).toBeInstanceOf(TestIntegration);
            expect(TestIntegration.latestInstance.isHydrated).toBe(false);
        });
    });

    describe('errorTitle on an event', () => {
        const DELIVERY = {
            receiveCount: 3,
            maxReceiveCount: 3,
            isLastAttempt: true,
        };

        class FailingIntegration extends IntegrationBase {
            static Definition = {
                name: 'failing-integration',
                version: '1.0.0',
                modules: {},
            };

            constructor(params) {
                super(params);
                this.id = 'integration-1';
                this.updateIntegrationMessages = { execute: jest.fn() };
                this.events = {
                    SYNC: {
                        handler: async () => {
                            throw this.nextError;
                        },
                        errorTitle: 'Contact sync failed',
                    },
                    NO_TITLE: {
                        handler: async () => {
                            throw this.nextError;
                        },
                    },
                };
            }
        }

        const failWith = (error) => {
            const integration = new FailingIntegration();
            integration.nextError = error;
            return integration;
        };
        const reported = (integration) =>
            integration.updateIntegrationMessages.execute.mock.calls.map(
                ([id, type, title, message]) => ({ id, type, title, message })
            );

        it('shows the user a job that failed for good, then rethrows the error', async () => {
            const error = Object.assign(new Error('boom'), { statusCode: 500 });
            const integration = failWith(error);

            await expect(
                new IntegrationEventDispatcher(integration).dispatchJob({
                    event: 'SYNC',
                    data: {},
                    delivery: DELIVERY,
                })
            ).rejects.toBe(error);

            expect(reported(integration)).toEqual([
                {
                    id: 'integration-1',
                    type: 'errors',
                    title: 'Contact sync failed',
                    message: 'Contact sync failed: HTTP 500',
                },
            ]);
        });

        it('reports a failed HTTP event at once', async () => {
            const integration = failWith(new Error('boom'));

            await expect(
                new IntegrationEventDispatcher(integration).dispatchHttp({
                    event: 'SYNC',
                    req: {},
                    res: {},
                    next: jest.fn(),
                })
            ).rejects.toThrow('boom');

            expect(reported(integration)).toEqual([
                expect.objectContaining({
                    message: 'Contact sync failed: boom',
                }),
            ]);
        });

        it('does not report a rate-limited job, which core defers', async () => {
            const error = new RateLimitError({ waitMs: 9_000 });
            const integration = failWith(error);

            await expect(
                new IntegrationEventDispatcher(integration).dispatchJob({
                    event: 'SYNC',
                    data: {},
                    delivery: DELIVERY,
                })
            ).rejects.toBe(error);

            expect(reported(integration)).toEqual([]);
        });

        it('does not report a job that the queue runs again', async () => {
            const integration = failWith(new Error('boom'));

            await expect(
                new IntegrationEventDispatcher(integration).dispatchJob({
                    event: 'SYNC',
                    data: {},
                    delivery: {
                        receiveCount: 1,
                        maxReceiveCount: 3,
                        isLastAttempt: false,
                    },
                })
            ).rejects.toThrow('boom');

            expect(reported(integration)).toEqual([]);
        });

        it('reports nothing for an event without errorTitle', async () => {
            const integration = failWith(new Error('boom'));

            await expect(
                new IntegrationEventDispatcher(integration).dispatchJob({
                    event: 'NO_TITLE',
                    data: {},
                    delivery: DELIVERY,
                })
            ).rejects.toThrow('boom');

            expect(reported(integration)).toEqual([]);
        });

        it('still throws the handler error when the report cannot be written', async () => {
            const error = new Error('boom');
            const integration = failWith(error);
            integration.updateIntegrationMessages.execute.mockRejectedValue(
                new Error('database down')
            );

            await expect(
                new IntegrationEventDispatcher(integration).dispatchJob({
                    event: 'SYNC',
                    data: {},
                    delivery: DELIVERY,
                })
            ).rejects.toBe(error);
        });
    });

    describe('Tier 3 Extension Events', () => {
        const stubExtension = {
            name: 'stub-ext',
            routes: [
                { path: '/hook', method: 'POST', event: 'STUB_WEBHOOK' },
            ],
            events: {
                STUB_WEBHOOK: {
                    type: 'LIFE_CYCLE_EVENT',
                    handler: async function ({ req }) {
                        return { source: 'extension', body: req?.body };
                    },
                },
            },
        };

        class ExtensionIntegration extends IntegrationBase {
            static Definition = {
                name: 'ext-int',
                version: '1.0.0',
                modules: {},
                extensions: {
                    stub: {
                        extension: stubExtension,
                        handlers: { STUB_WEBHOOK: 'handleStub' },
                    },
                },
            };

            async handleStub({ req }) {
                ExtensionIntegration.lastCall = { body: req?.body };
                return { source: 'integration', echo: req?.body };
            }
        }

        beforeEach(() => {
            ExtensionIntegration.lastCall = null;
        });

        it('dispatches an extension-contributed event after initialize() merges it', async () => {
            const integration = new ExtensionIntegration();
            await integration.initialize();
            const dispatcher = new IntegrationEventDispatcher(integration);

            const result = await dispatcher.dispatchHttp({
                event: 'STUB_WEBHOOK',
                req: { body: { portalId: 999 } },
                res: {},
                next: jest.fn(),
            });

            expect(result).toEqual({
                source: 'integration',
                echo: { portalId: 999 },
            });
            expect(ExtensionIntegration.lastCall).toEqual({
                body: { portalId: 999 },
            });
        });

        it('falls back to the extension default handler when no binding override is provided', async () => {
            class NoOverride extends IntegrationBase {
                static Definition = {
                    name: 'no-override',
                    version: '1.0.0',
                    modules: {},
                    extensions: { stub: { extension: stubExtension } },
                };
            }
            const integration = new NoOverride();
            await integration.initialize();
            const dispatcher = new IntegrationEventDispatcher(integration);

            const result = await dispatcher.dispatchHttp({
                event: 'STUB_WEBHOOK',
                req: { body: { foo: 1 } },
                res: {},
                next: jest.fn(),
            });
            expect(result).toEqual({
                source: 'extension',
                body: { foo: 1 },
            });
        });
    });

    describe('Webhook Events', () => {
        it('should dispatch WEBHOOK_RECEIVED without hydration', async () => {
            const integration = new TestIntegration();
            integration.events.WEBHOOK_RECEIVED = {
                handler: jest.fn().mockResolvedValue({ received: true })
            };

            const dispatcher = new IntegrationEventDispatcher(integration);
            const req = { body: { test: 'data' }, params: {} };
            const res = {};

            await dispatcher.dispatchHttp({
                event: 'WEBHOOK_RECEIVED',
                req,
                res,
                next: jest.fn()
            });

            expect(integration.events.WEBHOOK_RECEIVED.handler).toHaveBeenCalledWith({
                req,
                res,
                next: expect.any(Function)
            });
        });

        it('should dispatch ON_WEBHOOK with job context', async () => {
            const integration = new TestIntegration({ id: '123', userId: 'user1' });
            integration.events.ON_WEBHOOK = {
                handler: jest.fn().mockResolvedValue({ processed: true })
            };

            const dispatcher = new IntegrationEventDispatcher(integration);
            const data = { integrationId: '123', body: { event: 'test' } };

            await dispatcher.dispatchJob({
                event: 'ON_WEBHOOK',
                data,
                context: {}
            });

            expect(integration.events.ON_WEBHOOK.handler).toHaveBeenCalledWith({
                data,
                context: {}
            });
            expect(integration.isHydrated).toBe(true);
        });

        it('should use default WEBHOOK_RECEIVED handler if not overridden', async () => {
            const integration = new TestIntegration();
            const dispatcher = new IntegrationEventDispatcher(integration);

            const req = { body: { test: 'data' }, params: {}, headers: {}, query: {} };
            const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

            // Mock queueWebhook
            integration.queueWebhook = jest.fn().mockResolvedValue('message-id');

            const handler = dispatcher.findEventHandler(integration, 'WEBHOOK_RECEIVED');
            expect(handler).toBeDefined();

            await handler.call(integration, { req, res });

            expect(integration.queueWebhook).toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(200);
            expect(res.json).toHaveBeenCalledWith({ received: true });
        });
    });
});
