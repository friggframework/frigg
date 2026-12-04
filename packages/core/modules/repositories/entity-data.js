const {
    STATE_FIELD,
} = require('../requester/rate-limit/state/rate-limit-state-repository-interface');
const {
    getEncryptedFields,
} = require('../../database/encryption/encryption-schema-registry');

// Entity.data holds the integration's own fields and, under STATE_FIELD, the
// shared rate-limit state that the pacer writes with atomic statements
// (ADR-049 section 6, 2b). Entity reads and writes never carry that state:
// a read does not show it, and an update never writes it back, so an update
// cannot overwrite a newer value.

/** The integration's own fields of Entity.data, without the pacer's state. */
function entityDataFields(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    if (!(STATE_FIELD in data)) return data;
    const { [STATE_FIELD]: _state, ...fields } = data;
    return fields;
}

/** A key that MongoDB accepts as one segment of a dotted `$set` path. */
const isPathSafeKey = (key) =>
    typeof key === 'string' &&
    key !== '' &&
    !key.includes('.') &&
    !key.startsWith('$');

/**
 * `$set` paths for a shallow merge into Entity.data: one `data.<key>` path
 * for each field. Returns null when a key cannot be a path segment.
 */
function dataSetPaths(fields) {
    const paths = {};
    for (const [key, value] of Object.entries(fields)) {
        if (!isPathSafeKey(key)) return null;
        // The same JSON shape that a Prisma Json field stores.
        paths[`data.${key}`] =
            value === undefined ? null : JSON.parse(JSON.stringify(value));
    }
    return paths;
}

/**
 * True when an update may merge Entity.data with a raw statement. A raw
 * statement skips the Prisma encryption extension, so it is used only when
 * the app lists no Entity field for encryption (opted out or not). Otherwise the update goes
 * through the Prisma model, which encrypts, and the rate-limit state is
 * written back as it was read (the pacer's state is advisory and fails open).
 */
function canMergeEntityDataRaw() {
    // Every listed field, opted-out ones too: an opted-out field can still
    // hold ciphertext in old rows, and only the Prisma model reads it.
    return getEncryptedFields('Entity').length === 0;
}

/**
 * True when Entity.data is stored as a JSON object that the pacer can merge
 * its state into. When the app encrypts the whole `data` field, the column
 * holds ciphertext and the shared rate-limit state is not used.
 */
function entityDataHoldsRateLimitState() {
    return !getEncryptedFields('Entity').includes('data');
}

module.exports = {
    RATE_LIMIT_STATE_FIELD: STATE_FIELD,
    canMergeEntityDataRaw,
    dataSetPaths,
    entityDataFields,
    entityDataHoldsRateLimitState,
};
