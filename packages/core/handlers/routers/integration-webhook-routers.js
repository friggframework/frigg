const { createAppHandler } = require('./../app-handler-helpers');
const { loadAppDefinition } = require('../app-definition-loader');
const { Router } = require('express');
const {
    getIntegrationResourceNames,
} = require('../../integrations/utils/integration-resource-names');
const { runInContext, LOGGER_SCOPE_KEY } = require('../../logs/context');
const {
    IntegrationEventDispatcher,
} = require('../integration-event-dispatcher');

const handlers = {};
const { integrations: integrationClasses } = loadAppDefinition();

// `webhooks.received` is counted at the DB-connected ON_WEBHOOK dispatch (see
// usage-rollup-subscriber), not in this DB-free receipt handler.

for (const IntegrationClass of integrationClasses) {
    const webhookConfig = IntegrationClass.Definition.webhooks;

    // Skip if webhooks not enabled
    if (
        !webhookConfig ||
        (typeof webhookConfig === 'object' && !webhookConfig.enabled)
    ) {
        continue;
    }

    const router = Router();
    const names = getIntegrationResourceNames(IntegrationClass.Definition.name);
    const basePath = names.webhookBasePath;

    console.log(
        `\n│ Configuring webhook routes for ${IntegrationClass.Definition.name}:`
    );

    // General webhook route (no integration ID)
    router.post(basePath, async (req, res, next) => {
        try {
            const integrationInstance = new IntegrationClass();
            const dispatcher = new IntegrationEventDispatcher(
                integrationInstance
            );
            await dispatcher.dispatchHttp({
                event: 'WEBHOOK_RECEIVED',
                req,
                res,
                next,
            });
        } catch (error) {
            next(error);
        }
    });
    console.log(`│ POST ${basePath}`);

    // Integration-specific webhook route (with integration ID)
    router.post(`${basePath}/:integrationId`, async (req, res, next) => {
        try {
            const integrationInstance = new IntegrationClass();
            const dispatcher = new IntegrationEventDispatcher(
                integrationInstance
            );
            // Logs only: the id comes from an unauthenticated URL, so it must
            // not reach the telemetry context that drives usage attribution.
            await runInContext(
                { [LOGGER_SCOPE_KEY]: { integrationId: req.params.integrationId } },
                () =>
                    dispatcher.dispatchHttp({
                        event: 'WEBHOOK_RECEIVED',
                        req,
                        res,
                        next,
                    })
            );
        } catch (error) {
            next(error);
        }
    });
    console.log(`│ POST ${basePath}/:integrationId`);
    console.log('│');

    handlers[names.webhookFunctionKey] = {
        handler: createAppHandler(
            `HTTP Event: ${IntegrationClass.Definition.name} Webhook`,
            router,
            false // shouldUseDatabase = false
        ),
    };
}

module.exports = { handlers };
