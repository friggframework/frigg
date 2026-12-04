const crypto = require('crypto');

/**
 * AES primitives for Cryptor.
 *
 * - AES-256-GCM (envelope v2): authenticated. Every new value uses it.
 * - AES-256-CTR (envelope v1): NOT authenticated. Kept only to read values
 *   written before v2; Cryptor never writes it.
 */

const GCM = 'aes-256-gcm';
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const CTR = 'aes-256-ctr';

/**
 * @param {Buffer|string} plaintext strings are UTF-8
 * @param {Buffer} key 32 bytes
 * @param {Buffer} [aad] associated data to authenticate (not encrypted)
 * @returns {{ iv: Buffer, ciphertext: Buffer, tag: Buffer }}
 */
function encryptGcm(plaintext, key, aad) {
    const iv = crypto.randomBytes(GCM_IV_BYTES);
    const cipher = crypto.createCipheriv(GCM, key, iv, {
        authTagLength: GCM_TAG_BYTES,
    });
    if (aad) {
        cipher.setAAD(aad);
    }
    const ciphertext = Buffer.concat([
        cipher.update(
            Buffer.isBuffer(plaintext)
                ? plaintext
                : Buffer.from(plaintext, 'utf8')
        ),
        cipher.final(),
    ]);
    return { iv, ciphertext, tag: cipher.getAuthTag() };
}

/**
 * @param {{ iv: Buffer, ciphertext: Buffer, tag: Buffer }} sealed
 * @param {Buffer} key 32 bytes
 * @param {Buffer} [aad] the associated data given to encryptGcm
 * @returns {Buffer} plaintext
 * @throws {Error} when the tag does not match: the ciphertext, IV, tag or
 *   associated data were changed, or the key is wrong.
 */
function decryptGcm({ iv, ciphertext, tag }, key, aad) {
    // authTagLength makes setAuthTag refuse a truncated tag.
    const decipher = crypto.createDecipheriv(GCM, key, iv, {
        authTagLength: GCM_TAG_BYTES,
    });
    if (aad) {
        decipher.setAAD(aad);
    }
    decipher.setAuthTag(tag);
    try {
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch (error) {
        throw new Error(
            'Ciphertext failed authentication: it was changed or the key is wrong',
            { cause: error }
        );
    }
}

/** AES-256-GCM over a data key: iv || ciphertext || tag, as one buffer. */
function wrapKey(dataKey, masterKey, aad) {
    const { iv, ciphertext, tag } = encryptGcm(dataKey, masterKey, aad);
    return Buffer.concat([iv, ciphertext, tag]);
}

function unwrapKey(wrapped, masterKey, aad) {
    if (wrapped.length <= GCM_IV_BYTES + GCM_TAG_BYTES) {
        throw new Error(
            'Ciphertext failed authentication: the wrapped data key is too short'
        );
    }
    return decryptGcm(
        {
            iv: wrapped.subarray(0, GCM_IV_BYTES),
            ciphertext: wrapped.subarray(
                GCM_IV_BYTES,
                wrapped.length - GCM_TAG_BYTES
            ),
            tag: wrapped.subarray(wrapped.length - GCM_TAG_BYTES),
        },
        masterKey,
        aad
    );
}

/**
 * Legacy aes-256-ctr encryption: "ivHex:ciphertextHex". No integrity
 * protection.
 * @deprecated Only for tests that build v1 fixtures. Use encryptGcm.
 */
function encryptCtr(text, key) {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(CTR, key, iv);
    let crypted = cipher.update(text, 'utf8', 'hex');
    crypted += cipher.final('hex');
    return `${iv.toString('hex')}:${crypted}`;
}

/** Reads a v1 "ivHex:ciphertextHex" value. */
function decryptCtr(text, key) {
    const parts = text.toString().split(':');
    const iv = Buffer.from(parts[0], 'hex');
    const decipher = crypto.createDecipheriv(CTR, key, iv);
    let dec = decipher.update(parts[1], 'hex', 'utf8');
    dec += decipher.final('utf8');
    return dec;
}

module.exports = {
    encryptGcm,
    decryptGcm,
    wrapKey,
    unwrapKey,
    encryptCtr,
    decryptCtr,
    /** @deprecated aes-256-ctr without authentication; use encryptGcm. */
    encrypt: encryptCtr,
    /** @deprecated reads legacy aes-256-ctr values; use decryptGcm. */
    decrypt: decryptCtr,
};
