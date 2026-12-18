/**
 * True for an HTTP 4xx that a retry cannot fix: any 4xx but 408, 429 and a
 * rate limit. The requester already refreshed the token (401) and backed off
 * (429, 5xx) before such an error reaches a handler.
 */
function isPermanentHttpError(error) {
    const status = Number(error?.statusCode);
    return (
        Number.isInteger(status) &&
        status >= 400 &&
        status < 500 &&
        status !== 408 &&
        status !== 429 &&
        error?.isRateLimited !== true
    );
}

/** True when the queue discards the message: a HaltError or a permanent 4xx. */
function isHaltingError(error) {
    return error?.isHaltError === true || isPermanentHttpError(error);
}

module.exports = { isPermanentHttpError, isHaltingError };
