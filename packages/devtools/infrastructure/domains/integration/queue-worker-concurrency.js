/**
 * ADR-049 section 6, pacing 2a: the queue worker's maximum concurrency comes
 * from the `maxConcurrency` that the integration's API modules declare in
 * `static rateLimit`. The module only describes the provider; devtools
 * decides the deployment.
 *
 * The value is the smallest `maxConcurrency` of the integration's modules.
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
 * @returns {number|undefined} the SQS `maximumConcurrency` for the queue
 *   worker, or undefined when no module declares `maxConcurrency` or the
 *   value is not below the reserved concurrency.
 */
function queueWorkerMaximumConcurrency(integration, reservedConcurrency) {
    const declared = declaredMaxConcurrency(integration);
    if (declared === undefined) return undefined;
    const value = Math.max(declared, SQS_MIN_MAXIMUM_CONCURRENCY);
    return value < reservedConcurrency ? value : undefined;
}

module.exports = {
    SQS_MIN_MAXIMUM_CONCURRENCY,
    declaredMaxConcurrency,
    queueWorkerMaximumConcurrency,
};
