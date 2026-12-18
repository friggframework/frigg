const { isHaltingError } = require('../../errors/halting');
const { scrubString } = require('../../logs/redact');

const MAX_DETAIL_LENGTH = 200;

function failureDetail(error) {
    const status = Number(error?.statusCode);
    if (Number.isInteger(status) && status > 0) return `HTTP ${status}`;
    const message = scrubString(String(error?.message ?? 'Unknown error'));
    return message.slice(0, MAX_DETAIL_LENGTH);
}

// A queued event is final when the queue does not run it again: a halting
// error, the last attempt, or a queue that does not say how many remain.
function isFinal(error, delivery) {
    if (!delivery) return true;
    if (isHaltingError(error)) return true;
    if (delivery.isLastAttempt) return true;
    return delivery.maxReceiveCount === undefined;
}

/**
 * Shows the user an event that failed for good, as an `errors` message on the
 * integration. A rate limit is not a failure: core defers it and writes its
 * own RATE_LIMITED warning when the wait is long. A queued event that the
 * queue runs again is not reported yet.
 * @class ReportEventFailure
 */
class ReportEventFailure {
    /**
     * @param {Object} params
     * @param {import('./update-integration-messages').UpdateIntegrationMessages} params.updateIntegrationMessages
     */
    constructor({ updateIntegrationMessages } = {}) {
        if (!updateIntegrationMessages) {
            throw new Error('updateIntegrationMessages is required');
        }
        this.updateIntegrationMessages = updateIntegrationMessages;
    }

    /**
     * @param {Object} failure
     * @param {string} failure.integrationId
     * @param {string} failure.title - The `errorTitle` of the event.
     * @param {Error} failure.error - What the handler threw.
     * @param {import('../../queues/queue-delivery').QueueDelivery} [failure.delivery] - Set for a queued event.
     * @returns {Promise<boolean>} True when it wrote the message.
     */
    async execute({ integrationId, title, error, delivery }) {
        if (!integrationId || typeof title !== 'string' || !title) {
            return false;
        }
        if (error?.isRateLimited === true) return false;
        if (!isFinal(error, delivery)) return false;
        await this.updateIntegrationMessages.execute(
            integrationId,
            'errors',
            title,
            `${title}: ${failureDetail(error)}`,
            Date.now()
        );
        return true;
    }
}

module.exports = { ReportEventFailure };
