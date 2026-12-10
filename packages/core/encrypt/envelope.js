/**
 * Ciphertext envelope formats written by Cryptor.encrypt().
 *
 * v1 (legacy, read only):
 *   keyId:iv:ciphertext:encryptedKey
 *   keyId and encryptedKey are base64, iv and ciphertext are hex.
 *   aes-256-ctr, no authentication tag.
 *
 * v2 (current):
 *   v2:keyId:iv:ciphertext:tag:encryptedKey
 *   Every part after the marker is base64. AES-256-GCM with a 12-byte IV and
 *   a 16-byte tag, under a 32-byte data key. The header `v2:keyId` is
 *   authenticated as associated data.
 *
 * The version marker cannot be confused with a v1 key id: Buffer#toString
 * ('base64') always pads to a multiple of 4 characters ("v2" is 2), and a
 * 4-character "v" + digits string would decode to a UTF-8 continuation byte
 * first, which no encoded string starts with.
 *
 * Markers v3 and later are reserved. A value that carries one is reported as
 * an envelope (so it is never treated as plaintext) and parseEnvelope()
 * refuses it with an "upgrade" error instead of misreading it.
 */

const CURRENT_ENVELOPE_VERSION = 'v2';

const IV_BYTES = 12;
const TAG_BYTES = 16;
const MIN_ENVELOPE_LENGTH = 50;

const VERSION_MARKER = /^v([1-9][0-9]*)$/;
const LOOSE_BASE64 = /^[A-Za-z0-9+/=]+$/;
const STRICT_BASE64 =
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const isBase64 = (part, { allowEmpty = false } = {}) =>
    part === '' ? allowEmpty : STRICT_BASE64.test(part);

const decodeKeyId = (keyIdB64) => Buffer.from(keyIdB64, 'base64').toString();

/** The authenticated header of a v2 envelope. */
const v2Header = (keyIdB64) => `v2:${keyIdB64}`;

function splitV2(value) {
    const parts = value.split(':');
    if (parts.length !== 6 || parts[0] !== 'v2') {
        return null;
    }
    const [, keyIdB64, ivB64, ciphertextB64, tagB64, encryptedKey] = parts;
    if (
        !isBase64(keyIdB64) ||
        !isBase64(ivB64) ||
        !isBase64(ciphertextB64, { allowEmpty: true }) ||
        !isBase64(tagB64) ||
        !isBase64(encryptedKey)
    ) {
        return null;
    }
    const iv = Buffer.from(ivB64, 'base64');
    const tag = Buffer.from(tagB64, 'base64');
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
        return null;
    }
    return {
        version: 'v2',
        keyIdB64,
        keyId: decodeKeyId(keyIdB64),
        iv,
        ciphertext: Buffer.from(ciphertextB64, 'base64'),
        tag,
        encryptedKey,
        header: v2Header(keyIdB64),
    };
}

/** A version marker after v2: reserved for formats this code cannot read. */
function laterVersion(marker) {
    const match = VERSION_MARKER.exec(marker);
    return match && Number(match[1]) > 2 ? marker : null;
}

/**
 * @param {*} value
 * @returns {string|null} 'v1', 'v2', a later marker such as 'v3', or null
 *   when the value is not a ciphertext envelope.
 */
function getEnvelopeVersion(value) {
    if (typeof value !== 'string' || value.length === 0) {
        return null;
    }
    const parts = value.split(':');
    if (parts[0] === 'v2') {
        // Structural check only: a damaged v2 value must still count as
        // ciphertext, so that decrypting it fails instead of the damaged
        // value being returned as data. parseEnvelope() checks the sizes.
        const plausible =
            value.length >= MIN_ENVELOPE_LENGTH &&
            parts.length === 6 &&
            parts.every(
                (part, index) =>
                    LOOSE_BASE64.test(part) || (part === '' && index === 3)
            );
        return plausible ? 'v2' : null;
    }
    if (VERSION_MARKER.test(parts[0])) {
        const marker = laterVersion(parts[0]);
        const plausible =
            marker &&
            value.length >= MIN_ENVELOPE_LENGTH &&
            parts.length >= 3 &&
            parts.slice(1).every((part) => LOOSE_BASE64.test(part));
        return plausible ? marker : null;
    }
    // v1: real envelopes are well over 50 characters (the encrypted data key
    // alone is longer), so shorter colon-separated plaintext is not taken
    // for ciphertext.
    if (
        value.length >= MIN_ENVELOPE_LENGTH &&
        parts.length === 4 &&
        parts.every((part) => LOOSE_BASE64.test(part))
    ) {
        return 'v1';
    }
    return null;
}

function isEncryptedEnvelope(value) {
    return getEnvelopeVersion(value) !== null;
}

/**
 * Split an envelope into its parts. Lenient for v1 (any four parts, as
 * Cryptor.decrypt always was); strict for v2.
 * @throws {Error} for a value that is not an envelope, a malformed v2
 *   envelope, or a later version.
 */
function parseEnvelope(value) {
    if (typeof value !== 'string') {
        throw new Error('Value is not a Frigg ciphertext envelope');
    }
    const parts = value.split(':');
    if (parts[0] === 'v2') {
        const v2 = splitV2(value);
        if (!v2) {
            throw new Error(
                'Malformed v2 ciphertext envelope: expected v2:keyId:iv:ciphertext:tag:encryptedKey with a 12-byte IV and a 16-byte tag'
            );
        }
        return v2;
    }
    const later = laterVersion(parts[0]);
    if (later) {
        throw new Error(
            `Unsupported ciphertext envelope version ${later}: this version of @friggframework/core reads v1 and v2. Upgrade @friggframework/core to read it.`
        );
    }
    if (parts.length === 4) {
        const [keyIdB64, iv, ciphertext, encryptedKey] = parts;
        return {
            version: 'v1',
            keyIdB64,
            keyId: decodeKeyId(keyIdB64),
            encryptedText: `${iv}:${ciphertext}`,
            encryptedKey,
        };
    }
    throw new Error('Value is not a Frigg ciphertext envelope');
}

/**
 * Write a v2 envelope.
 * @param {{ keyIdB64: string, iv: Buffer, ciphertext: Buffer, tag: Buffer, encryptedKey: string }} parts
 */
function formatEnvelope({ keyIdB64, iv, ciphertext, tag, encryptedKey }) {
    if (!Buffer.isBuffer(iv) || iv.length !== IV_BYTES) {
        throw new Error('A v2 envelope needs a 12-byte IV');
    }
    if (!Buffer.isBuffer(tag) || tag.length !== TAG_BYTES) {
        throw new Error('A v2 envelope needs a 16-byte authentication tag');
    }
    return [
        'v2',
        keyIdB64,
        iv.toString('base64'),
        ciphertext.toString('base64'),
        tag.toString('base64'),
        encryptedKey,
    ].join(':');
}

module.exports = {
    CURRENT_ENVELOPE_VERSION,
    IV_BYTES,
    TAG_BYTES,
    getEnvelopeVersion,
    isEncryptedEnvelope,
    parseEnvelope,
    formatEnvelope,
    v2Header,
};
