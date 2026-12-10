/**
 * Cryptor - Encryption Service Adapter
 *
 * Infrastructure Layer adapter for AWS KMS and local AES encryption.
 * Provides envelope encryption pattern for field-level encryption.
 *
 * Envelope Encryption Pattern:
 * 1. Generate a 32-byte Data Encryption Key (DEK), via KMS GenerateDataKey
 *    (AES_256) or locally with crypto.randomBytes(32)
 * 2. Encrypt the field value with the DEK using AES-256-GCM
 * 3. Encrypt the DEK with the master key: the KMS key, or AES_KEY with
 *    AES-256-GCM
 * 4. Return a versioned envelope (see ./envelope.js):
 *    "v2:keyId:iv:ciphertext:tag:encryptedKey"
 *
 * Crypto-agility: the version marker names the algorithms. decrypt() reads
 * every version it knows (v1 aes-256-ctr values written before v2 included);
 * encrypt() writes the current one. needsReencryption() tells a migration
 * which stored values to rewrite.
 *
 * Upgrade of a running app: a core before v2 reads a v2 value as plaintext.
 * For the deploy that brings v2 into an app with old functions still
 * running, set FRIGG_ENCRYPTION_WRITE_VERSION=v1 so new code writes what old
 * code reads; remove it on the next deploy. decrypt() also repairs a value
 * that old code already encrypted twice (v1 around v2).
 *
 * KMS mode binds v2 data keys to the encryption context
 * {"frigg:envelope": "v2"}, so a v2 value cannot be rewritten as a v1 value
 * (which has no authentication tag) and still decrypt.
 *
 * Benefits:
 * - Reduces KMS API calls (unique DEK per operation)
 * - Master key never leaves KMS
 * - Enables key rotation without re-encrypting data
 */

const crypto = require('crypto');
const {
    KMSClient,
    GenerateDataKeyCommand,
    DecryptCommand,
} = require('@aws-sdk/client-kms');
const aes = require('./aes');
const { parseAesKey, KEY_BYTES } = require('./key-material');
const {
    CURRENT_ENVELOPE_VERSION,
    getEnvelopeVersion,
    parseEnvelope,
    formatEnvelope,
    v2Header,
} = require('./envelope');
const { getLogger } = require('../logs');

const log = getLogger('frigg.encrypt');

const DATA_KEY_TTL_MS = 60 * 60 * 1000;
const DATA_KEY_CACHE_MAX_ENTRIES = 10000;

const toBase64 = (value) => Buffer.from(value).toString('base64');

/** KMS encryption context of v2 data keys. v1 data keys have none. */
const KMS_CONTEXT = { v2: { 'frigg:envelope': 'v2' } };

const WRITE_VERSIONS = ['v1', 'v2'];

/** The envelope version encrypt() writes: v2, or v1 during an upgrade. */
function getWriteVersion() {
    const value = process.env.FRIGG_ENCRYPTION_WRITE_VERSION;
    if (value === undefined || value === '') {
        return CURRENT_ENVELOPE_VERSION;
    }
    if (!WRITE_VERSIONS.includes(value)) {
        throw new Error(
            `FRIGG_ENCRYPTION_WRITE_VERSION must be v1 or v2 (got "${value}")`
        );
    }
    return value;
}

/** v1 value: keyId:ivHex:ciphertextHex:encryptedKey (aes-256-ctr). */
const formatV1 = ({ keyIdB64, text, dataKey, encryptedKey }) =>
    `${keyIdB64}:${aes.encryptCtr(text, dataKey)}:${encryptedKey}`;

function createKmsDataKeys() {
    let client = null;
    const cache = new Map();

    const getClient = () => {
        client = client || new KMSClient({});
        return client;
    };

    // Keyed by envelope version and wrapped key: a v2 data key must never
    // serve a v1 value (that would skip the KMS context check).
    const cacheKey = (version, encryptedKeyB64) =>
        `${version}:${encryptedKeyB64}`;

    const remember = (key, promise) => {
        cache.delete(key);
        if (cache.size >= DATA_KEY_CACHE_MAX_ENTRIES) {
            cache.delete(cache.keys().next().value);
        }
        cache.set(key, {
            promise,
            expiresAt: Date.now() + DATA_KEY_TTL_MS,
        });
    };

    const lookup = (key) => {
        const entry = cache.get(key);
        if (!entry) {
            return undefined;
        }
        cache.delete(key);
        if (entry.expiresAt <= Date.now()) {
            return undefined;
        }
        cache.set(key, entry);
        return entry.promise;
    };

    return {
        async generate(version = CURRENT_ENVELOPE_VERSION) {
            const context = KMS_CONTEXT[version];
            const dataKey = await getClient().send(
                new GenerateDataKeyCommand({
                    KeyId: process.env.KMS_KEY_ARN,
                    KeySpec: 'AES_256',
                    ...(context && { EncryptionContext: context }),
                })
            );
            const encryptedKey = toBase64(dataKey.CiphertextBlob);
            remember(
                cacheKey(version, encryptedKey),
                Promise.resolve(dataKey.Plaintext)
            );
            return {
                keyIdB64: toBase64(dataKey.KeyId),
                encryptedKey,
                plaintext: dataKey.Plaintext,
            };
        },

        /** v2 data keys unwrap only with the v2 context, v1 keys without. */
        async decrypt({ version, keyId, encryptedKey: encryptedKeyB64 }) {
            const key = cacheKey(version, encryptedKeyB64);
            const cached = lookup(key);
            if (cached) {
                return cached;
            }

            const context = KMS_CONTEXT[version];
            const pending = getClient()
                .send(
                    new DecryptCommand({
                        KeyId: keyId,
                        CiphertextBlob: Buffer.from(encryptedKeyB64, 'base64'),
                        ...(context && { EncryptionContext: context }),
                    })
                )
                .then((dataKey) => dataKey.Plaintext);
            remember(key, pending);
            pending.catch(() => {
                if (cache.get(key)?.promise === pending) {
                    cache.delete(key);
                }
            });
            return pending;
        },
    };
}

function createLocalDataKeys() {
    const warnedLegacyKeyIds = new Set();

    // The wrapped data key is bound to its key id, so it cannot be moved
    // under another id that maps to the same master key.
    const dataKeyAad = (keyIdB64) =>
        Buffer.from(`frigg-dek:${v2Header(keyIdB64)}`);

    const currentKey = () => {
        const { AES_KEY, AES_KEY_ID } = process.env;
        if (!AES_KEY_ID) {
            throw new Error('AES_KEY_ID is not set');
        }
        const { key, strength } = parseAesKey(AES_KEY, { name: 'AES_KEY' });
        if (strength === 'legacy' && !warnedLegacyKeyIds.has(AES_KEY_ID)) {
            warnedLegacyKeyIds.add(AES_KEY_ID);
            log.warn(
                'AES_KEY is a legacy 32-character key with at most 128 bits of entropy',
                {
                    eventName: 'frigg.encrypt.legacy_aes_key',
                    keyId: AES_KEY_ID,
                    hint: 'Rotate to a key from `openssl rand -hex 32`: move the current pair to DEPRECATED_AES_KEY_ID / DEPRECATED_AES_KEY and set a new AES_KEY_ID / AES_KEY.',
                }
            );
        }
        return { keyId: AES_KEY_ID, key, strength };
    };

    // Parsed on use, so a bad DEPRECATED_AES_KEY only fails reads of the
    // values under its own key id.
    const keyFor = (keyId) => {
        const available = [
            [process.env.AES_KEY_ID, 'AES_KEY'],
            [process.env.DEPRECATED_AES_KEY_ID, 'DEPRECATED_AES_KEY'],
        ];
        const match = available.find(([id]) => id && id === keyId);
        if (!match) {
            throw new Error('Encryption key not found');
        }
        const [, name] = match;
        return parseAesKey(process.env[name], { name }).key;
    };

    return {
        async generate(version = CURRENT_ENVELOPE_VERSION) {
            const { keyId, key, strength } = currentKey();
            const keyIdB64 = toBase64(keyId);
            if (version === 'v1') {
                if (strength !== 'legacy') {
                    throw new Error(
                        'FRIGG_ENCRYPTION_WRITE_VERSION=v1 needs the legacy 32-character AES_KEY: a core before v2 cannot use a full-strength key. Remove FRIGG_ENCRYPTION_WRITE_VERSION, or keep the legacy key until every function runs the new core.'
                    );
                }
                // The pre-v2 reader uses the data key as a 32-character UTF-8
                // string. 24 random bytes in base64 give 32 characters and
                // 192 bits (the old 32 hex characters gave 128).
                const dataKey = crypto.randomBytes(24).toString('base64');
                return {
                    keyIdB64,
                    encryptedKey: toBase64(aes.encryptCtr(dataKey, key)),
                    plaintext: dataKey,
                };
            }
            const dataKey = crypto.randomBytes(KEY_BYTES);
            return {
                keyIdB64,
                encryptedKey: aes
                    .wrapKey(dataKey, key, dataKeyAad(keyIdB64))
                    .toString('base64'),
                plaintext: dataKey,
            };
        },

        async decrypt(envelope) {
            const masterKey = keyFor(envelope.keyId);
            const wrapped = Buffer.from(envelope.encryptedKey, 'base64');
            if (envelope.version === 'v1') {
                // v1 data keys are 32 hex characters, used as a UTF-8 key.
                return aes.decryptCtr(wrapped, masterKey);
            }
            return aes.unwrapKey(
                wrapped,
                masterKey,
                dataKeyAad(envelope.keyIdB64)
            );
        },
    };
}

/** A complete v2 envelope: right marker, part count, IV and tag sizes. */
function isStrictV2Envelope(value) {
    if (getEnvelopeVersion(value) !== 'v2') {
        return false;
    }
    try {
        parseEnvelope(value);
        return true;
    } catch {
        return false;
    }
}

/**
 * The v2 envelope inside the plaintext of a v1 value, or null. It is bare
 * (Cryptor used directly) or a JSON string: FieldEncryptionService stores
 * every value with JSON.stringify, strings included.
 */
function nestedV2Envelope(plaintext) {
    if (isStrictV2Envelope(plaintext)) {
        return plaintext;
    }
    if (
        typeof plaintext === 'string' &&
        plaintext.startsWith('"v2:') &&
        plaintext.endsWith('"')
    ) {
        try {
            const parsed = JSON.parse(plaintext);
            return isStrictV2Envelope(parsed) ? parsed : null;
        } catch {
            return null;
        }
    }
    return null;
}

const kmsDataKeys = createKmsDataKeys();
const localDataKeys = createLocalDataKeys();

class Cryptor {
    constructor({ shouldUseAws }) {
        this.shouldUseAws = shouldUseAws;
        this.dataKeys = shouldUseAws ? kmsDataKeys : localDataKeys;
    }

    /**
     * The envelope version encrypt() writes now: 'v2', or 'v1' while
     * FRIGG_ENCRYPTION_WRITE_VERSION=v1 (the upgrade deploy).
     * @returns {'v1'|'v2'}
     */
    getWriteVersion() {
        return getWriteVersion();
    }

    /**
     * @param {string} text
     * @returns {Promise<string>} a v2 envelope (a v1 envelope while
     *   FRIGG_ENCRYPTION_WRITE_VERSION=v1)
     */
    async encrypt(text) {
        const version = getWriteVersion();
        const { keyIdB64, encryptedKey, plaintext } =
            await this.dataKeys.generate(version);
        if (version === 'v1') {
            return formatV1({
                keyIdB64,
                text,
                dataKey: this.shouldUseAws ? Buffer.from(plaintext) : plaintext,
                encryptedKey,
            });
        }
        const { iv, ciphertext, tag } = aes.encryptGcm(
            text,
            Buffer.from(plaintext),
            Buffer.from(v2Header(keyIdB64))
        );
        return formatEnvelope({ keyIdB64, iv, ciphertext, tag, encryptedKey });
    }

    /**
     * @param {string} text a v1 or v2 envelope
     * @returns {Promise<string>}
     * @throws when a v2 value fails authentication, the key id is unknown,
     *   or the envelope version is not supported.
     */
    async decrypt(text) {
        const envelope = parseEnvelope(text);
        const plaintext = await this._decryptEnvelope(envelope);
        const inner =
            envelope.version === 'v1' ? nestedV2Envelope(plaintext) : null;
        if (inner) {
            // A core before v2 read a v2 value as plaintext and encrypted it
            // again. Read the inner value; re-encryption rewrites the field.
            log.warn('Read a v2 value that an older core encrypted again', {
                eventName: 'frigg.encrypt.nested_envelope_repaired',
                hint: 'Run the frigg-reencrypt-legacy-fields admin script to rewrite such values.',
            });
            return this._decryptEnvelope(parseEnvelope(inner));
        }
        return plaintext;
    }

    async _decryptEnvelope(envelope) {
        const dataKey = await this.dataKeys.decrypt(envelope);
        if (envelope.version === 'v1') {
            return aes.decryptCtr(envelope.encryptedText, dataKey);
        }
        return aes
            .decryptGcm(
                envelope,
                Buffer.from(dataKey),
                Buffer.from(envelope.header)
            )
            .toString('utf8');
    }

    /**
     * Whether a stored value should be rewritten by encrypt(): a v1 value,
     * or (AES mode) a v2 value under a key id other than AES_KEY_ID, such as
     * DEPRECATED_AES_KEY_ID after a rotation. False for anything that is not
     * an envelope this version can read, a damaged v2 value included
     * (decrypt() reports those).
     */
    needsReencryption(value) {
        const version = getEnvelopeVersion(value);
        if (version === 'v1') {
            return true;
        }
        if (version !== 'v2' || this.shouldUseAws) {
            return false;
        }
        try {
            return parseEnvelope(value).keyId !== process.env.AES_KEY_ID;
        } catch {
            return false;
        }
    }
}

module.exports = { Cryptor };
