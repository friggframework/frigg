const { AdminScriptBase } = require('../application/admin-script-base');

const NAME = 'frigg-reencrypt-legacy-fields';
const MAX_BATCH_SIZE = 500;
const MAX_REPORTED_FAILURES = 100;

/**
 * Built-in admin script: rewrites field-level ciphertext that an older Frigg
 * wrote (envelope v1, aes-256-ctr without authentication) as envelope v2
 * (AES-256-GCM) under the current key. With AES keys it also rewrites values
 * under DEPRECATED_AES_KEY_ID, which completes a key rotation.
 *
 * Opt-in: add it to the app definition's `adminScripts`.
 *
 * Each execution handles at most `maxBatches` pages of `batchSize` rows, then
 * queues itself with the models and cursor that remain (unless
 * `continueInQueue` is false). Every step is idempotent: a value is replaced
 * only while it is still the ciphertext that was read, so the app's own
 * writes always win and a redelivered message does no harm.
 *
 * Run it with `dryRun: true` first to count the legacy values.
 */
class ReencryptLegacyFieldsScript extends AdminScriptBase {
    static Definition = {
        name: NAME,
        version: '1.0.0',
        description:
            'Re-encrypts legacy field-level ciphertext (envelope v1, aes-256-ctr; with AES keys also values under DEPRECATED_AES_KEY_ID) as envelope v2 (AES-256-GCM) under the current key.',
        source: 'BUILTIN',
        inputSchema: {
            type: 'object',
            properties: {
                models: {
                    type: 'array',
                    items: { type: 'string' },
                    description:
                        'Models to process, in order. Default: every model with encrypted fields.',
                },
                after: {
                    type: ['string', 'integer', 'null'],
                    description: 'Id to resume after, in the first model.',
                },
                batchSize: {
                    type: 'integer',
                    minimum: 1,
                    maximum: MAX_BATCH_SIZE,
                    default: 100,
                },
                maxBatches: {
                    type: 'integer',
                    minimum: 1,
                    default: 50,
                    description:
                        'Pages per execution before it queues a continuation.',
                },
                dryRun: { type: 'boolean', default: false },
                continueInQueue: { type: 'boolean', default: true },
            },
        },
        config: {
            timeout: 900000,
            requireIntegrationInstance: false,
        },
        display: { category: 'maintenance' },
    };

    async execute(params = {}) {
        const {
            batchSize = 100,
            maxBatches = 50,
            dryRun = false,
            continueInQueue = true,
        } = params;
        const encryption = this.context?.commands?.encryption;
        if (!encryption) {
            throw new Error(
                'The encryption commands are not available in this admin script context (context.commands.encryption).'
            );
        }
        if (
            !Number.isInteger(batchSize) ||
            batchSize < 1 ||
            batchSize > MAX_BATCH_SIZE
        ) {
            throw new Error(
                `batchSize must be an integer from 1 to ${MAX_BATCH_SIZE}`
            );
        }

        const models = params.models?.length
            ? [...params.models]
            : [...encryption.listEncryptedModels()];
        let after = params.after ?? null;
        const result = {
            dryRun,
            batches: 0,
            scanned: 0,
            needingReencryption: 0,
            reencrypted: 0,
            changedConcurrently: 0,
            failedCount: 0,
            failed: [],
            modelErrors: [],
        };

        while (models.length && result.batches < maxBatches) {
            const model = models[0];
            const page = await encryption.reencryptLegacyFields({
                model,
                after,
                limit: batchSize,
                dryRun,
            });
            result.batches += 1;

            if (page.error) {
                if (page.code === 'ENCRYPTION_DISABLED') {
                    throw new Error(page.reason);
                }
                result.modelErrors.push({ model, reason: page.reason });
                this.context.log?.('warn', `Skipping ${model}`, {
                    reason: page.reason,
                });
                models.shift();
                after = null;
                continue;
            }

            for (const key of [
                'scanned',
                'needingReencryption',
                'reencrypted',
                'changedConcurrently',
            ]) {
                result[key] += page[key];
            }
            result.failedCount += page.failed.length;
            for (const failure of page.failed) {
                if (result.failed.length < MAX_REPORTED_FAILURES) {
                    result.failed.push({ model, ...failure });
                }
            }

            if (page.next === null) {
                models.shift();
                after = null;
            } else {
                after = page.next;
            }
        }

        const remaining = models.length ? { models, after } : null;
        const continued = Boolean(remaining && continueInQueue);
        if (continued) {
            await this.context.queueScript(NAME, { ...params, ...remaining });
        }

        return { ...result, complete: !remaining, remaining, continued };
    }
}

module.exports = { ReencryptLegacyFieldsScript };
