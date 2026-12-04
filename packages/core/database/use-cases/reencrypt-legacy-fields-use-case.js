/**
 * Rewrites stored ciphertext that Cryptor.needsReencryption() flags: values
 * in an older envelope version (v1, aes-256-ctr) and, in AES mode, values
 * under DEPRECATED_AES_KEY_ID. Each one is decrypted and encrypted again with
 * the current envelope version and key.
 *
 * Works on one page of one model per call, in id order, so a caller can run
 * it in bounded steps and resume from `next` (null after an empty page). A value is replaced only if it
 * is still the ciphertext that was read (compare-and-swap), so a concurrent
 * write by the app always wins.
 *
 * The plaintext is the stored string, as it was serialized when written; it
 * is not parsed, so legacy raw strings and JSON-encoded values keep their
 * exact form.
 */
const MAX_LIMIT = 500;

class ReencryptLegacyFieldsUseCase {
    /**
     * @param {Object} params
     * @param {import('../repositories/encrypted-field-store-interface').EncryptedFieldStoreInterface} params.encryptedFieldStore
     * @param {import('../../encrypt/Cryptor').Cryptor} params.cryptor
     * @param {(model: string) => string[]} params.getFieldPaths encrypted field paths of a model
     */
    constructor({ encryptedFieldStore, cryptor, getFieldPaths }) {
        this.store = encryptedFieldStore;
        this.cryptor = cryptor;
        this.getFieldPaths = getFieldPaths;
    }

    /**
     * @param {Object} params
     * @param {string} params.model Prisma model name, e.g. 'Credential'
     * @param {string|number|null} [params.after] id to resume after (the `next` of the previous page)
     * @param {number} [params.limit] rows per page, 1..500
     * @param {boolean} [params.dryRun] count without writing
     */
    async execute({ model, after = null, limit = 100, dryRun = false }) {
        // While the upgrade switch writes v1, a rewrite would write v1 again
        // (and in AES mode turn a v2 value under the old key into v1).
        if (
            typeof this.cryptor.getWriteVersion === 'function' &&
            this.cryptor.getWriteVersion() !== 'v2'
        ) {
            throw new Error(
                'Re-encryption writes v2 values: remove FRIGG_ENCRYPTION_WRITE_VERSION=v1 and deploy before you run it'
            );
        }
        const paths = this.getFieldPaths(model);
        if (!paths.length) {
            throw new Error(`Model ${model} has no encrypted fields`);
        }
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
            throw new Error(`limit must be an integer from 1 to ${MAX_LIMIT}`);
        }

        const rows = await this.store.scan(model, paths, { after, limit });
        const result = {
            model,
            dryRun,
            scanned: rows.length,
            needingReencryption: 0,
            reencrypted: 0,
            changedConcurrently: 0,
            failed: [],
            // Only an empty page ends the scan. A store can return fewer rows
            // than `limit` before the end: MongoDB caps one batch at 16 MB.
            next: rows.length > 0 ? rows[rows.length - 1].id : null,
        };

        for (const row of rows) {
            for (const path of paths) {
                const stored = row.values[path];
                if (!this.cryptor.needsReencryption(stored)) {
                    continue;
                }
                result.needingReencryption += 1;
                if (dryRun) {
                    continue;
                }
                let replacement;
                try {
                    replacement = await this.cryptor.encrypt(
                        await this.cryptor.decrypt(stored)
                    );
                } catch (error) {
                    // Cryptor errors carry no key or plaintext material.
                    result.failed.push({
                        id: row.id,
                        path,
                        reason: error.message,
                    });
                    continue;
                }
                const replaced = await this.store.replaceIfUnchanged(
                    model,
                    row.id,
                    path,
                    stored,
                    replacement
                );
                if (replaced) {
                    result.reencrypted += 1;
                } else {
                    result.changedConcurrently += 1;
                }
            }
        }

        return result;
    }
}

module.exports = { ReencryptLegacyFieldsUseCase, MAX_LIMIT };
