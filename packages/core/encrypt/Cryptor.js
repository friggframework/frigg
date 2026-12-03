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
 * encrypt() writes only the current one. needsReencryption() tells a
 * migration which stored values to rewrite.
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

function createKmsDataKeys() {
    let client = null;
    const cache = new Map();

    const getClient = () => {
        client = client || new KMSClient({});
        return client;
    };

    const remember = (encryptedKeyB64, promise) => {
        cache.delete(encryptedKeyB64);
        if (cache.size >= DATA_KEY_CACHE_MAX_ENTRIES) {
            cache.delete(cache.keys().next().value);
        }
        cache.set(encryptedKeyB64, {
            promise,
            expiresAt: Date.now() + DATA_KEY_TTL_MS,
        });
    };

    const lookup = (encryptedKeyB64) => {
        const entry = cache.get(encryptedKeyB64);
        if (!entry) {
            return undefined;
        }
        cache.delete(encryptedKeyB64);
        if (entry.expiresAt <= Date.now()) {
            return undefined;
        }
        cache.set(encryptedKeyB64, entry);
        return entry.promise;
    };

    return {
        async generate() {
            const dataKey = await getClient().send(
                new GenerateDataKeyCommand({
                    KeyId: process.env.KMS_KEY_ARN,
                    KeySpec: 'AES_256',
                })
            );
            const encryptedKey = toBase64(dataKey.CiphertextBlob);
            remember(encryptedKey, Promise.resolve(dataKey.Plaintext));
            return {
                keyIdB64: toBase64(dataKey.KeyId),
                encryptedKey,
                plaintext: dataKey.Plaintext,
            };
        },

        /** The same KMS-wrapped data key serves v1 and v2 envelopes. */
        async decrypt({ keyId, encryptedKey: encryptedKeyB64 }) {
            const cached = lookup(encryptedKeyB64);
            if (cached) {
                return cached;
            }

            const pending = getClient()
                .send(
                    new DecryptCommand({
                        KeyId: keyId,
                        CiphertextBlob: Buffer.from(encryptedKeyB64, 'base64'),
                    })
                )
                .then((dataKey) => dataKey.Plaintext);
            remember(encryptedKeyB64, pending);
            pending.catch(() => {
                if (cache.get(encryptedKeyB64)?.promise === pending) {
                    cache.delete(encryptedKeyB64);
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
        return { keyId: AES_KEY_ID, key };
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
        async generate() {
            const { keyId, key } = currentKey();
            const keyIdB64 = toBase64(keyId);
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

const kmsDataKeys = createKmsDataKeys();
const localDataKeys = createLocalDataKeys();

class Cryptor {
    constructor({ shouldUseAws }) {
        this.shouldUseAws = shouldUseAws;
        this.dataKeys = shouldUseAws ? kmsDataKeys : localDataKeys;
    }

    /**
     * @param {string} text
     * @returns {Promise<string>} a v2 envelope
     */
    async encrypt(text) {
        const { keyIdB64, encryptedKey, plaintext } =
            await this.dataKeys.generate();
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
