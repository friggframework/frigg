/**
 * The queue worker's SQS `maximumConcurrency`, set only by
 * `Definition.queueWorker.maximumConcurrency` (2 to 1000, or `false`).
 * A module's `maxConcurrency` describes one provider key: it is reported, not
 * applied.
 */

const SQS_MIN_MAXIMUM_CONCURRENCY = 2;
const SQS_MAX_MAXIMUM_CONCURRENCY = 1000;

function moduleApiClasses(integration) {
    const modules = integration?.Definition?.modules ?? {};
    return Object.values(modules)
        .map((entry) => (entry?.definition ?? entry)?.API)
        .filter((API) => typeof API === 'function');
}

function declaredMaxConcurrency(integration) {
    let smallest;
    for (const API of moduleApiClasses(integration)) {
        let value;
        try {
            value = API.rateLimit?.maxConcurrency;
        } catch {
            value = undefined;
        }
        if (Number.isInteger(value) && value > 0) {
            smallest =
                smallest === undefined ? value : Math.min(smallest, value);
        }
    }
    return smallest;
}

/**
 * @returns {{ value: number|undefined, advised: number|undefined,
 *   source: 'integration'|'off'|'none' }}
 */
function queueWorkerConcurrencySource(integration) {
    const setting = integration?.Definition?.queueWorker?.maximumConcurrency;
    const advised = declaredMaxConcurrency(integration);
    if (setting === false) return { value: undefined, advised, source: 'off' };
    if (setting === undefined) {
        return { value: undefined, advised, source: 'none' };
    }
    if (
        Number.isInteger(setting) &&
        setting >= SQS_MIN_MAXIMUM_CONCURRENCY &&
        setting <= SQS_MAX_MAXIMUM_CONCURRENCY
    ) {
        return { value: setting, advised, source: 'integration' };
    }
    throw new Error(
        `Definition.queueWorker.maximumConcurrency of integration "${integration?.Definition?.name}" must be an integer from 2 to 1000, or false`
    );
}

/** Undefined when unset, off, or not below the reserved concurrency. */
function queueWorkerMaximumConcurrency(integration, reservedConcurrency) {
    const { value } = queueWorkerConcurrencySource(integration);
    if (value === undefined) return undefined;
    return value < reservedConcurrency ? value : undefined;
}

module.exports = {
    SQS_MAX_MAXIMUM_CONCURRENCY,
    SQS_MIN_MAXIMUM_CONCURRENCY,
    declaredMaxConcurrency,
    queueWorkerConcurrencySource,
    queueWorkerMaximumConcurrency,
};
