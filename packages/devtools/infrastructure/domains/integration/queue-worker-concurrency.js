/**
 * ADR-049 section 6, pacing 2a: the queue worker's maximum concurrency.
 *
 * `maximumConcurrency` limits the whole queue of the integration, for every
 * tenant, while a module's `maxConcurrency` (in `static rateLimit`)
 * describes one key of the provider. So only the integration sets it:
 * `Definition.queueWorker.maximumConcurrency` is an integer from 2 to 1000
 * (the AWS bounds of the SQS event source's `maximumConcurrency`), or
 * `false`. With no setting, devtools sets no limit, and the build only says
 * which value the modules declare. Shared call slots pace each key, so the
 * queue needs no limit to keep a key's rate. The value is never more than
 * the worker's reserved concurrency. An SQS event source that hits
 * `maximumConcurrency` leaves the messages in the queue: unlike a lower
 * reserved concurrency, it does not throttle them and does not spend their
 * receives.
 */

const SQS_MIN_MAXIMUM_CONCURRENCY = 2;
const SQS_MAX_MAXIMUM_CONCURRENCY = 1000;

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
 * Where the value comes from. `value` is set only by the integration's own
 * setting; `advised` is the smallest `maxConcurrency` of the modules, which
 * the build reports and does not apply.
 * Throws for a setting that is neither an integer from 2 to 1000 nor `false`.
 * @returns {{ value: number|undefined, advised: number|undefined, source: 'integration'|'off'|'none' }}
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

/**
 * @returns {number|undefined} the SQS `maximumConcurrency` for the queue
 *   worker, or undefined when the integration sets none, turns it off, or
 *   sets a value that is not below the reserved concurrency.
 */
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
