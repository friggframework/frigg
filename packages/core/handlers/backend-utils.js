const { Router } = require('express');
const { runInContext, LOGGER_SCOPE_KEY } = require('../logs/context');
const { Worker } = require('@friggframework/core');
const {
    IntegrationEventDispatcher,
} = require('./integration-event-dispatcher');
const {
    GetIntegrationInstance,
} = require('../integrations/use-cases/get-integration-instance');
const { ModuleFactory } = require('../modules/module-factory');
const {
    createProcessRepository,
} = require('../integrations/repositories/process-repository-factory');
const {
    createIntegrationRepository,
} = require('../integrations/repositories/integration-repository-factory');
const {
    createModuleRepository,
} = require('../modules/repositories/module-repository-factory');
const {
    getEntityTypeRegistry,
    getEntityTypeDefinitions,
} = require('../modules/entity-type-registry');
const { processNotFound } = require('../integrations/use-cases/process-errors');
const { isPermanentHttpError } = require('../errors/halting');
const {
    RecordRateLimitWait,
} = require('../integrations/use-cases/record-rate-limit-wait');
const {
    ClearRateLimitWait,
} = require('../integrations/use-cases/clear-rate-limit-wait');
const {
    RecordRateLimitMessage,
} = require('../integrations/use-cases/record-rate-limit-message');

const loadRouterFromObject = (IntegrationClass, routerObject) => {
    const router = Router();
    const { path, method, event } = routerObject;

    console.log(
        `Registering ${method} ${path} for ${IntegrationClass.Definition.name}`
    );

    router[method.toLowerCase()](path, async (req, res, next) => {
        try {
            const integrationInstance = new IntegrationClass();
            // initialize() registers dynamic user actions AND merges any Tier 3
            // Integration Extension events into instance.events before dispatch.
            await integrationInstance.initialize();
            const dispatcher = new IntegrationEventDispatcher(
                integrationInstance
            );
            // Logs only: a route :integrationId is unauthenticated input.
            const result = await runInContext(
                { [LOGGER_SCOPE_KEY]: { integrationId: req.params?.integrationId } },
                () => dispatcher.dispatchHttp({ event, req, res, next })
            );
            res.json(result);
        } catch (error) {
            next(error);
        }
    });

    return router;
};

const initializeRepositories = () => {
    const processRepository = createProcessRepository();
    const integrationRepository = createIntegrationRepository();
    const moduleRepository = createModuleRepository();

    return { processRepository, integrationRepository, moduleRepository };
};

const loadIntegrationForWebhook = async (integrationId) => {
    const { loadAppDefinition } = require('./app-definition-loader');
    const { integrations: integrationClasses, moduleDefinitions } =
        loadAppDefinition();

    const { integrationRepository, moduleRepository } =
        initializeRepositories();

    const moduleFactory = new ModuleFactory({
        moduleRepository,
        moduleDefinitions,
    });

    const getIntegrationInstance = new GetIntegrationInstance({
        integrationRepository,
        integrationClasses,
        moduleFactory,
    });

    let integrationRecord;
    try {
        integrationRecord = await integrationRepository.findIntegrationById(
            integrationId
        );
    } catch (error) {
        if (error.message?.includes('not found')) {
            return null;
        }
        throw error;
    }

    const instance = await getIntegrationInstance.execute(
        integrationId,
        integrationRecord.userId
    );

    return instance;
};

// Returns false only when the integration is confirmed gone; a transient
// lookup failure returns true so genuine errors keep their normal retry path.
const integrationExists = async (integrationId) => {
    const integrationRepository = createIntegrationRepository();
    try {
        const record = await integrationRepository.findIntegrationById(
            integrationId
        );
        return Boolean(record);
    } catch (error) {
        if (error.message?.includes('not found')) {
            return false;
        }
        return true;
    }
};

const loadIntegrationForProcess = async (
    processId,
    integrationClass,
    moduleDefinitions
) => {
    const { processRepository, integrationRepository, moduleRepository } =
        initializeRepositories();

    const moduleFactory = new ModuleFactory({
        moduleRepository,
        moduleDefinitions:
            moduleDefinitions ??
            // No app definition handed in: this integration's own modules only.
            getEntityTypeDefinitions(
                getEntityTypeRegistry({ integrations: [integrationClass] })
            ),
    });

    const getIntegrationInstance = new GetIntegrationInstance({
        integrationRepository,
        integrationClasses: [integrationClass],
        moduleFactory,
    });

    if (!processId) {
        throw new Error('processId is required in queue message data');
    }

    const process = await processRepository.findById(processId);

    if (!process) {
        throw processNotFound(`Process not found: ${processId}`);
    }

    const instance = await getIntegrationInstance.execute(
        process.integrationId,
        process.userId
    );

    return instance;
};

const RATE_LIMITED_EVENT = 'RATE_LIMITED';

/**
 * @param {Function} integrationClass
 * @param {{moduleDefinitions?: Array<object>}} [options] - the app's offered
 *   module definitions (`loadAppDefinition().moduleDefinitions`). When omitted
 *   the worker hydrates with this integration's own modules only.
 */
const createQueueWorker = (integrationClass, { moduleDefinitions } = {}) => {
    const integrationName = integrationClass.Definition.name;
    // The hydrated instance of each message, so the RATE_LIMITED handler runs
    // on the instance that ran the job, with no second hydration.
    const runsByMessage = new WeakMap();

    class QueueWorker extends Worker {
        async decideRateLimited(event) {
            const run = runsByMessage.get(event.message);
            if (
                !run?.dispatcher.findEventHandler(
                    run.dispatcher.integrationInstance,
                    RATE_LIMITED_EVENT
                )
            ) {
                return undefined;
            }
            return run.dispatcher.dispatchJob({
                event: RATE_LIMITED_EVENT,
                data: event,
                context: run.context,
                delivery: run.delivery,
            });
        }

        async recordRateLimitWait(body, error, state) {
            const processId = body.data?.processId;
            if (!processId) return;
            const recordRateLimitWait = new RecordRateLimitWait({
                processRepository: createProcessRepository(),
            });
            await recordRateLimitWait.execute(processId, {
                ...state,
                reason: error.reason,
                module: error.module,
            });
        }

        async recordRateLimitMessage(body, error, { retryAt, capped }) {
            const integrationId =
                runsByMessage.get(body)?.dispatcher.integrationInstance.id;
            if (!integrationId) return;
            const recordRateLimitMessage = new RecordRateLimitMessage({
                integrationRepository: createIntegrationRepository(),
                moduleDefinitions:
                    moduleDefinitions ??
                    getEntityTypeDefinitions(
                        getEntityTypeRegistry({ integrations: [integrationClass] })
                    ),
            });
            await recordRateLimitMessage.execute(integrationId, {
                module: error.module,
                reason: error.reason,
                retryAt,
                capped,
            });
        }

        async clearRateLimitWait(body, { deferralId } = {}) {
            const processId = body?.data?.processId;
            if (!processId) return;
            const clearRateLimitWait = new ClearRateLimitWait({
                processRepository: createProcessRepository(),
            });
            await clearRateLimitWait.execute(processId, { deferralId });
        }

        async _run(params, context, delivery) {
            const logCtx = {
                integration: integrationName,
                event: params.event,
                processId: params.data?.processId,
                integrationId: params.data?.integrationId,
            };

            try {
                let integrationInstance;

                // Prioritize processId first (for sync handler compatibility),
                // then integrationId (for ANY event type that needs hydration),
                // fallback to unhydrated instance
                if (params.data?.processId) {
                    console.log(`[QueueWorker] hydrating by processId`, logCtx);
                    integrationInstance = await loadIntegrationForProcess(
                        params.data.processId,
                        integrationClass,
                        moduleDefinitions
                    );
                    console.log(`[QueueWorker] hydrated`, {
                        ...logCtx,
                        integrationStatus: integrationInstance?.status,
                        hydratedIntegrationId: integrationInstance?.id,
                    });
                    if (
                        ['DISABLED', 'ERROR', 'IN_DELETION'].includes(
                            integrationInstance?.status
                        )
                    ) {
                        console.warn(
                            `[${integrationName}] Integration for process ${params.data.processId} is ${integrationInstance.status}. Discarding ${params.event} message.`
                        );
                        return;
                    }
                } else if (params.data?.integrationId) {
                    console.log(
                        `[QueueWorker] hydrating by integrationId`,
                        logCtx
                    );
                    integrationInstance = await loadIntegrationForWebhook(
                        params.data.integrationId
                    );
                    if (!integrationInstance) {
                        console.warn(
                            `[${integrationName}] Integration ${params.data.integrationId} no longer exists. Discarding ${params.event} message.`
                        );
                        return;
                    }
                    console.log(`[QueueWorker] hydrated`, {
                        ...logCtx,
                        integrationStatus: integrationInstance?.status,
                    });
                    if (
                        ['DISABLED', 'ERROR', 'IN_DELETION'].includes(
                            integrationInstance.status
                        )
                    ) {
                        console.warn(
                            `[${integrationName}] Integration ${params.data.integrationId} is ${integrationInstance.status}. Discarding ${params.event} message.`
                        );
                        return;
                    }
                } else {
                    // Instantiates a DRY integration class without database records.
                    // There will be cases where we need to use helpers that the api modules can export.
                    // Like for HubSpot, the answer is to do a reverse lookup for the integration by the entity external ID (HubSpot Portal ID),
                    // and then you'll have the integration ID available to hydrate from.
                    console.log(
                        `[QueueWorker] no processId/integrationId — running dry instance`,
                        logCtx
                    );
                    integrationInstance = new integrationClass();
                    // Merge Tier 3 Integration Extension events into instance.events
                    // so extension-contributed queue events can be dispatched.
                    await integrationInstance.initialize();
                }

                const dispatcher = new IntegrationEventDispatcher(
                    integrationInstance
                );
                runsByMessage.set(params, { dispatcher, context, delivery });

                console.log(
                    `[QueueWorker] dispatching ${params.event}`,
                    logCtx
                );
                const result = await dispatcher.dispatchJob({
                    event: params.event,
                    data: params.data,
                    context: context,
                    delivery,
                });
                console.log(
                    `[QueueWorker] ${params.event} dispatched ok`,
                    logCtx
                );
                return result;
            } catch (error) {
                // Integration deleted mid-flight: no retry can succeed once
                // it's gone, so discard instead of sending it to the DLQ.
                if (
                    params.data?.integrationId &&
                    !(await integrationExists(params.data.integrationId))
                ) {
                    console.warn(
                        `[${integrationName}] Integration ${params.data.integrationId} was deleted mid-flight — discarding ${params.event} message (no retry)`
                    );
                    return;
                }

                // A permanent 4xx: retrying won't help (see isPermanentHttpError).
                const status = error.statusCode;
                if (isPermanentHttpError(error)) {
                    error.isHaltError = true;
                    console.warn(
                        `[${integrationName}] Permanent ${status} error for ${params.event} — message will be discarded (no retry)`,
                        {
                            ...logCtx,
                            errorName: error.name,
                            errorMessage: error.message,
                        }
                    );
                }

                throw error;
            }
        }
    }
    return QueueWorker;
};

module.exports = {
    loadRouterFromObject,
    createQueueWorker,
    integrationExists,
    loadIntegrationForWebhook,
};
