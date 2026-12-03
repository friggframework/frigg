/**
 * ADR-049 section 6, pacing 2a: the queue worker's maximum concurrency comes
 * from the `maxConcurrency` that the integration's API modules declare in
 * `static rateLimit`. The module only describes the provider; devtools
 * decides the deployment.
 *
 * `maximumConcurrency` limits the whole queue of the integration, for every
 * tenant, while `maxConcurrency` describes one key of the provider. So the
 * integration decides it: `Definition.queueWorker.maximumConcurrency` sets
 * it (an integer), or turns it off (`false`). When the integration sets
 * nothing, the value is the smallest `maxConcurrency` of its modules.
 * It becomes the SQS event source's `maximumConcurrency`, which AWS bounds to
 * 2..1000, and never more than the worker's reserved concurrency. An SQS
 * event source that hits `maximumConcurrency` leaves the messages in the
 * queue: unlike a lower reserved concurrency, it does not throttle them and
 * does not spend their receives.
 */

const SQS_MIN_MAXIMUM_CONCURRENCY = 2;

function moduleApiClasses(integration) {
    const modules = integration?.Definition?.modules ?? {};
    return Object.values(modules)
        .map((entry) => (entry?.definition ?? entry)?.API)
        .filter((API) => typeof API === 'function');
}

/** The smallest declared `maxConcurrency`, or undefined. */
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
 * Where the value comes from: the integration's own setting, or its modules.
 * Throws for a setting that is neither a positive integer nor `false`.
 * @returns {{ value: number|undefined, source: 'integration'|'modules'|'off'|'none' }}
 */
function queueWorkerConcurrencySource(integration) {
    const setting = integration?.Definition?.queueWorker?.maximumConcurrency;
    if (setting === false) return { value: undefined, source: 'off' };
    if (Number.isInteger(setting) && setting > 0) {
        return { value: setting, source: 'integration' };
    }
    if (setting !== undefined) {
        throw new Error(
            `Definition.queueWorker.maximumConcurrency of integration "${integration?.Definition?.name}" must be an integer from 2 to 1000, or false`
        );
    }
    const declared = declaredMaxConcurrency(integration);
    return declared === undefined
        ? { value: undefined, source: 'none' }
        : { value: declared, source: 'modules' };
}

/**
 * @returns {number|undefined} the SQS `maximumConcurrency` for the queue
 *   worker, or undefined when it is off, nothing declares a value, or the
 *   value is not below the reserved concurrency.
 */
function queueWorkerMaximumConcurrency(integration, reservedConcurrency) {
    const declared = queueWorkerConcurrencySource(integration).value;
    if (declared === undefined) return undefined;
    const value = Math.max(declared, SQS_MIN_MAXIMUM_CONCURRENCY);
    return value < reservedConcurrency ? value : undefined;
}

module.exports = {
    SQS_MIN_MAXIMUM_CONCURRENCY,
    declaredMaxConcurrency,
    queueWorkerConcurrencySource,
    queueWorkerMaximumConcurrency,
};
