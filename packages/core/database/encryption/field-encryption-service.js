const { isEncryptedEnvelope } = require('./ciphertext-format');

/**
 * Field Encryption Service
 *
 * Infrastructure layer service that orchestrates field-level encryption/decryption.
 * Handles nested JSON paths (e.g., 'data.access_token') and bulk operations.
 */
const { logger } = require('./logger');
const { isDeployedRuntime } = require('./encryption-config');

/**
 * Thrown when a value that looks like ciphertext cannot be decrypted in a
 * deployed runtime (a wrong, rotated or missing key). Returning the stored
 * ciphertext would hand it to API modules as if it were a token.
 */
class FieldDecryptionError extends Error {
    constructor(message, options) {
        super(message, options);
        this.name = 'FieldDecryptionError';
    }
}

// Cryptor.encrypt() returns `${keyId}:${iv}:${ciphertext}:${encryptedKey}`:
// keyId and encryptedKey are base64, iv is 16 bytes of hex, ciphertext is hex.
// Plaintext with three colons (`https://user:pw@host:443`, `a:b:c:d`) must not
// be mistaken for it.
const BASE64_PART = /^[A-Za-z0-9+/]+={0,2}$/;
const IV_PART = /^[0-9a-f]{32}$/i;
const CIPHERTEXT_PART = /^(?:[0-9a-f]{2})+$/i;

class FieldEncryptionService {
    /**
     * @param {Object} params
     * @param {Object} params.cryptor
     * @param {Object} params.schema
     * @param {() => boolean} [params.failClosedOnDecryptError] - whether a
     *   ciphertext-shaped value that fails to decrypt throws. Defaults to
     *   "running deployed" (encryption-config's isDeployedRuntime), read on
     *   each failure. Locally such a value is returned as stored, with a
     *   warning.
     */
    constructor({ cryptor, schema, failClosedOnDecryptError }) {
        if (!cryptor) {
            throw new Error('Cryptor instance required');
        }
        if (!schema || typeof schema.getEncryptedFields !== 'function') {
            throw new Error('Schema with getEncryptedFields method required');
        }

        this.cryptor = cryptor;
        this.schema = schema;
        this.failClosedOnDecryptError =
            typeof failClosedOnDecryptError === 'function'
                ? failClosedOnDecryptError
                : () => isDeployedRuntime();
    }

    /**
     * Resolve the field paths to encrypt on write. Prefers
     * `schema.getFieldsToEncryptOnWrite` (which respects app opt-outs); falls
     * back to `schema.getEncryptedFields` for backwards compatibility with
     * older schema adapters.
     * @private
     */
    _getWriteFields(modelName) {
        if (typeof this.schema.getFieldsToEncryptOnWrite === 'function') {
            return this.schema.getFieldsToEncryptOnWrite(modelName);
        }
        return this.schema.getEncryptedFields(modelName);
    }

    /**
     * Resolve the field paths to attempt decryption on read. Prefers
     * `schema.getFieldsToDecryptOnRead` (which IGNORES opt-outs so legacy
     * encrypted rows still deserialize); falls back to
     * `schema.getEncryptedFields` for backwards compatibility.
     * @private
     */
    _getReadFields(modelName) {
        if (typeof this.schema.getFieldsToDecryptOnRead === 'function') {
            return this.schema.getFieldsToDecryptOnRead(modelName);
        }
        return this.schema.getEncryptedFields(modelName);
    }

    async encryptFields(modelName, document) {
        if (!document || typeof document !== 'object') {
            return document;
        }

        const fields = this._getWriteFields(modelName);
        if (fields.length === 0) {
            return document;
        }

        const encrypted = this._deepClone(document);

        // Parallelize encryption of multiple fields
        const encryptionPromises = fields.map(async (fieldPath) => {
            const value = this._getNestedValue(encrypted, fieldPath);

            if (this._shouldEncrypt(value)) {
                const serializedValue = this._serializeForEncryption(value);
                const encryptedValue = await this.cryptor.encrypt(serializedValue);
                return { fieldPath, encryptedValue };
            }
            return null;
        });

        const results = await Promise.all(encryptionPromises);

        // Apply encrypted values
        for (const result of results) {
            if (result) {
                this._setNestedValue(encrypted, result.fieldPath, result.encryptedValue);
            }
        }

        return encrypted;
    }

    async encryptUpsert(modelName, { create, update }) {
        const fields = this._getWriteFields(modelName);
        if (fields.length === 0) {
            return { create, update };
        }

        const encryptedCreate = await this.encryptFields(modelName, create);
        const pathsOverlap = fields.some((outer) =>
            fields.some((inner) => inner.startsWith(`${outer}.`))
        );
        if (!create || !update || pathsOverlap) {
            return {
                create: encryptedCreate,
                update: await this.encryptFields(modelName, update),
            };
        }

        const reusing = this._deepClone(update);
        for (const fieldPath of fields) {
            const value = this._getNestedValue(update, fieldPath);
            const createCiphertext = this._getNestedValue(
                encryptedCreate,
                fieldPath
            );
            if (
                this._shouldEncrypt(value) &&
                this._isEncrypted(createCiphertext) &&
                this._serializeForEncryption(value) ===
                    this._serializeForEncryption(
                        this._getNestedValue(create, fieldPath)
                    )
            ) {
                this._setNestedValue(reusing, fieldPath, createCiphertext);
            }
        }

        return {
            create: encryptedCreate,
            update: await this.encryptFields(modelName, reusing),
        };
    }

    async decryptFields(modelName, document) {
        if (!document || typeof document !== 'object') {
            return document;
        }

        const fields = this._getReadFields(modelName);
        if (fields.length === 0) {
            return document;
        }

        const decrypted = this._deepClone(document);

        // Parallelize decryption of multiple fields
        const decryptionPromises = fields.map(async (fieldPath) => {
            const value = this._getNestedValue(decrypted, fieldPath);

            if (!this._isEncrypted(value)) {
                return null;
            }
            try {
                const decryptedValue = await this.cryptor.decrypt(value);
                const deserializedValue = this._deserializeAfterDecryption(decryptedValue);
                return { fieldPath, decryptedValue: deserializedValue };
            } catch (error) {
                // Deployed: a ciphertext-shaped value under a wrong, rotated or
                // missing key fails the read rather than reaching an API
                // module as a token. Legacy plaintext never gets here: it does
                // not look like ciphertext (_isEncrypted).
                if (this.failClosedOnDecryptError()) {
                    throw new FieldDecryptionError(
                        `Could not decrypt ${modelName}.${fieldPath}`,
                        { cause: error }
                    );
                }
                // A missing configured key is a real decryption failure even
                // locally. Never return an unreadable credential as plaintext.
                if (error?.code === 'FRIGG_ENCRYPTION_KEY_NOT_FOUND') throw error;
                // Local: a value that looks like ciphertext but is not is read
                // as it is stored. One such field must not fail the whole
                // read, findMany included.
                logger.warn(
                    `Could not decrypt ${modelName}.${fieldPath}; returning the stored value`,
                    { errorName: error?.name }
                );
                return null;
            }
        });

        const results = await Promise.all(decryptionPromises);

        // Apply decrypted values
        for (const result of results) {
            if (result) {
                this._setNestedValue(decrypted, result.fieldPath, result.decryptedValue);
            }
        }

        return decrypted;
    }

    async encryptFieldsInBulk(modelName, documents) {
        if (!Array.isArray(documents)) {
            return documents;
        }

        return Promise.all(
            documents.map((doc) => this.encryptFields(modelName, doc))
        );
    }

    async decryptFieldsInBulk(modelName, documents) {
        if (!Array.isArray(documents)) {
            return documents;
        }

        return Promise.all(
            documents.map((doc) => this.decryptFields(modelName, doc))
        );
    }

    _shouldEncrypt(value) {
        return (
            value !== null &&
            value !== undefined &&
            value !== '' &&
            !this._isEncrypted(value)
        );
    }

    _isEncrypted(value) {
        if (!isEncryptedEnvelope(value)) {
            return false;
        }

        const parts = value.split(':');
        return (
            parts.length === 4 &&
            BASE64_PART.test(parts[0]) &&
            IV_PART.test(parts[1]) &&
            CIPHERTEXT_PART.test(parts[2]) &&
            BASE64_PART.test(parts[3])
        );
    }

    _getNestedValue(obj, path) {
        if (!obj || !path) {
            return undefined;
        }

        return path.split('.').reduce((current, key) => {
            return current?.[key];
        }, obj);
    }

    _setNestedValue(obj, path, value) {
        if (!obj || !path) {
            return;
        }

        const keys = path.split('.');
        const lastKey = keys.pop();

        const target = keys.reduce((current, key) => {
            if (!current[key] || typeof current[key] !== 'object') {
                current[key] = {};
            }
            return current[key];
        }, obj);

        target[lastKey] = value;
    }

    _deepClone(obj) {
        // Use structuredClone (Node.js 17+) for better performance
        // Falls back to custom implementation for older Node versions
        if (typeof structuredClone !== 'undefined') {
            try {
                return structuredClone(obj);
            } catch {
                // Fall through to custom implementation
            }
        }

        // Custom fallback for older environments
        if (obj === null || typeof obj !== 'object') {
            return obj;
        }

        if (obj instanceof Date) {
            return new Date(obj.getTime());
        }

        if (Array.isArray(obj)) {
            return obj.map((item) => this._deepClone(item));
        }

        const cloned = {};
        for (const key in obj) {
            if (obj.hasOwnProperty(key)) {
                cloned[key] = this._deepClone(obj[key]);
            }
        }

        return cloned;
    }

    /**
     * Serialize a value for encryption.
     * Every value is JSON-encoded, strings included, so the type survives
     * the round trip: '123456' is stored as "\"123456\"" and reads back as a
     * string, 1234 reads back as a number.
     * @private
     */
    _serializeForEncryption(value) {
        return JSON.stringify(value);
    }

    /**
     * Deserialize a value after decryption.
     * Parses the JSON written by _serializeForEncryption. Values encrypted by
     * earlier versions stored strings raw: those that aren't valid JSON come
     * back unchanged; a raw legacy string that is also valid JSON (e.g.
     * '123456') still parses as it always did.
     * @private
     */
    _deserializeAfterDecryption(value) {
        if (typeof value !== 'string') {
            return value;
        }

        // Try to parse as JSON
        try {
            return JSON.parse(value);
        } catch {
            // Not valid JSON, return as-is (likely was a plain string field)
            return value;
        }
    }
}

module.exports = { FieldEncryptionService, FieldDecryptionError };
