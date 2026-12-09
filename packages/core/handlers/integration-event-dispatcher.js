const { instrumentHandler } = require('../telemetry/instrument-handler');
const {
    ReportEventFailure,
} = require('../integrations/use-cases/report-event-failure');
const { getLogger } = require('../logs');

const log = getLogger('frigg.handlers.dispatcher');

/**
 * Lightweight dispatcher that executes integration event handlers.
 * @param {import('../integrations/integration-base')} integrationInstance Pre-instantiated integration.
 */
class IntegrationEventDispatcher {
    constructor(integrationInstance) {
        if (!integrationInstance) {
            throw new Error('Integration instance is required');
        }
        this.integrationInstance = integrationInstance;
    }

    async dispatchHttp({ event, req, res, next }) {
        return this._dispatch(event, (instance, handler) =>
            handler.call(instance, { req, res, next })
        );
    }

    async dispatchJob({ event, data, context, delivery }) {
        return this._dispatch(
            event,
            (instance, handler) =>
                handler.call(instance, { data, context, delivery }),
            { delivery: delivery ?? {} }
        );
    }

    /**
     * Resolve + invoke a handler, auto-instrumented. This
     * is the seam for queue/webhook/defined-route dispatch; the `this.on` path
     * (user actions, lifecycle) is instrumented in IntegrationBase.send().
     */
    async _dispatch(event, invoke, { delivery } = {}) {
        const instance = this.integrationInstance;
        const handler = this.findEventHandler(instance, event);

        if (!handler) {
            const name =
                instance.constructor?.Definition?.name || 'integration';
            throw new Error(`Event ${event} not registered for ${name}`);
        }

        const eventDef = this.findEventDef(instance, event);

        try {
            return await instrumentHandler(
                instance.telemetry,
                { event, eventType: eventDef?.type },
                () => invoke(instance, handler)
            );
        } catch (error) {
            await this._reportFailure(
                instance,
                event,
                eventDef,
                error,
                delivery
            );
            throw error;
        }
    }

    // `errorTitle` on the event shows the user a failure. Best effort: the
    // handler's error is what the caller gets.
    async _reportFailure(instance, event, eventDef, error, delivery) {
        const title = eventDef?.errorTitle;
        if (!title || !instance.updateIntegrationMessages) return;
        try {
            await new ReportEventFailure({
                updateIntegrationMessages: instance.updateIntegrationMessages,
            }).execute({ integrationId: instance.id, title, error, delivery });
        } catch (reportError) {
            log.warn('Event failure not reported', {
                eventName: 'frigg.handlers.dispatcher.report_failed',
                event,
                error: reportError,
            });
        }
    }

    findEventHandler(integration, event) {
        return this.findEventDef(integration, event)?.handler || null;
    }

    findEventDef(integration, event) {
        if (integration.events && integration.events[event]) {
            return integration.events[event];
        }

        if (integration.defaultEvents && integration.defaultEvents[event]) {
            return integration.defaultEvents[event];
        }

        return null;
    }
}

module.exports = { IntegrationEventDispatcher };
