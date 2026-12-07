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
 * Splits fields for a shallow merge into Entity.data. A field whose value is
 * `undefined` removes its key, as a whole-object write through Prisma does
 * (Prisma drops undefined keys from a Json value).
 * @returns {{ set: Object, unsetKeys: string[] }}
 */
function splitDataFields(fields) {
    const set = {};
    const unsetKeys = [];
    for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) unsetKeys.push(key);
        else set[key] = value;
    }
    return { set, unsetKeys };
}

/**
 * `$set` and `$unset` operators for a shallow merge into Entity.data: one
 * `data.<key>` path for each field. A field whose value is `undefined` is
 * unset. An operator with no path is left out (Amazon DocumentDB rejects an
 * empty one). Returns null when a key cannot be a path segment.
 * @returns {{ $set?: Object, $unset?: Object } | null}
 */
function dataUpdatePaths(fields) {
    const $set = {};
    const $unset = {};
    for (const [key, value] of Object.entries(fields)) {
        if (!isPathSafeKey(key)) return null;
        if (value === undefined) {
            $unset[`data.${key}`] = '';
        } else {
            // The same JSON shape that a Prisma Json field stores.
            $set[`data.${key}`] = JSON.parse(JSON.stringify(value));
        }
    }
    return {
        ...(Object.keys($set).length > 0 && { $set }),
        ...(Object.keys($unset).length > 0 && { $unset }),
    };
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
    dataUpdatePaths,
    entityDataFields,
    entityDataHoldsRateLimitState,
    splitDataFields,
};
