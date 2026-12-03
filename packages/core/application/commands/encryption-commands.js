const {
    getEncryptedModels,
    getFieldsToDecryptOnRead,
    loadCustomEncryptionSchema,
} = require('../../database/encryption/encryption-schema-registry');
const {
    ReencryptLegacyFieldsUseCase,
    MAX_LIMIT,
} = require('../../database/use-cases/reencrypt-legacy-fields-use-case');

const ERROR_CODE_MAP = {
    ENCRYPTION_DISABLED: 400,
    INVALID_REENCRYPTION_INPUT: 400,
};

function mapErrorToResponse(error) {
    const status = ERROR_CODE_MAP[error?.code] || 500;
    return {
        error: status,
        reason: error?.message,
        code: error?.code,
    };
}

function codedError(message, code) {
    return Object.assign(new Error(message), { code });
}

/**
 * Field-level encryption maintenance commands.
 *
 * NOTE: Internal API, used by admin scripts (see
 * @friggframework/admin-scripts ReencryptLegacyFieldsScript).
 *
 * @param {Object} [deps] injected for tests; defaults use the app's database
 *   and encryption configuration
 */
function createEncryptionCommands({
    encryptedFieldStore,
    cryptor,
    getEncryptionConfig,
    loadEncryptionSchema = loadCustomEncryptionSchema,
} = {}) {
    const encryptionConfig = () =>
        (
            getEncryptionConfig ||
            require('../../database/prisma').getEncryptionConfig
        )();

    // App-registered fields (encryption.schema, module credentialFields)
    // must be known before the field paths are read.
    let schemaLoaded = false;
    const loadSchemaOnce = () => {
        if (!schemaLoaded) {
            loadEncryptionSchema();
            schemaLoaded = true;
        }
    };

    return {
        /** Models with encrypted fields (core and app-registered). */
        listEncryptedModels() {
            loadSchemaOnce();
            return getEncryptedModels();
        },

        /**
         * Rewrite one page of a model's legacy ciphertext (v1 envelopes, and
         * in AES mode values under DEPRECATED_AES_KEY_ID) with the current
         * envelope version and key. Resume with `after: result.next` until
         * `next` is null.
         *
         * @param {Object} params
         * @param {string} params.model e.g. 'Credential'
         * @param {string|number|null} [params.after]
         * @param {number} [params.limit=100] 1..500
         * @param {boolean} [params.dryRun=false]
         * @returns {Promise<Object>} the page result, or { error, reason, code }
         */
        async reencryptLegacyFields({
            model,
            after = null,
            limit = 100,
            dryRun = false,
        } = {}) {
            try {
                const config = cryptor ? { enabled: true } : encryptionConfig();
                if (!config.enabled) {
                    throw codedError(
                        'Field-level encryption is disabled (no KMS_KEY_ARN or AES_KEY_ID, or a dev/test/local STAGE): there is nothing to re-encrypt with.',
                        'ENCRYPTION_DISABLED'
                    );
                }
                loadSchemaOnce();
                const paths = model ? getFieldsToDecryptOnRead(model) : [];
                if (!paths.length) {
                    throw codedError(
                        `model must be one of: ${getEncryptedModels().join(
                            ', '
                        )}`,
                        'INVALID_REENCRYPTION_INPUT'
                    );
                }
                if (
                    !Number.isInteger(limit) ||
                    limit < 1 ||
                    limit > MAX_LIMIT
                ) {
                    throw codedError(
                        `limit must be an integer from 1 to ${MAX_LIMIT}`,
                        'INVALID_REENCRYPTION_INPUT'
                    );
                }

                const { Cryptor } = require('../../encrypt/Cryptor');
                const {
                    createEncryptedFieldStore,
                } = require('../../database/repositories/encrypted-field-store-factory');
                const useCase = new ReencryptLegacyFieldsUseCase({
                    encryptedFieldStore:
                        encryptedFieldStore || createEncryptedFieldStore(),
                    cryptor:
                        cryptor ||
                        new Cryptor({ shouldUseAws: config.method === 'kms' }),
                    getFieldPaths: getFieldsToDecryptOnRead,
                });
                return await useCase.execute({ model, after, limit, dryRun });
            } catch (error) {
                return mapErrorToResponse(error);
            }
        },
    };
}

module.exports = { createEncryptionCommands };
