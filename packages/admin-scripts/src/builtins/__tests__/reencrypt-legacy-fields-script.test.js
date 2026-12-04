const {
    ReencryptLegacyFieldsScript,
} = require('../reencrypt-legacy-fields-script');
const { AdminScriptBase } = require('../../application/admin-script-base');
const { validateParams } = require('../../application/validate-script-input');

const page = (overrides = {}) => ({
    model: 'User',
    dryRun: false,
    scanned: 2,
    needingReencryption: 1,
    reencrypted: 1,
    changedConcurrently: 0,
    failed: [],
    next: null,
    ...overrides,
});

describe('ReencryptLegacyFieldsScript', () => {
    let encryption;
    let context;

    const run = (params = {}) =>
        new ReencryptLegacyFieldsScript({ context }).execute(params);

    beforeEach(() => {
        encryption = {
            listEncryptedModels: jest.fn(() => ['Credential', 'User']),
            reencryptLegacyFields: jest.fn(async ({ model }) =>
                page({ model })
            ),
        };
        context = {
            commands: { encryption },
            queueScript: jest.fn(async () => {}),
            log: jest.fn(),
        };
    });

    it('is a built-in admin script', () => {
        expect(new ReencryptLegacyFieldsScript()).toBeInstanceOf(
            AdminScriptBase
        );
        expect(ReencryptLegacyFieldsScript.Definition).toMatchObject({
            name: 'frigg-reencrypt-legacy-fields',
            source: 'BUILTIN',
        });
    });

    it('accepts its documented input', () => {
        const { Definition } = ReencryptLegacyFieldsScript;

        expect(
            validateParams(Definition, {
                models: ['Credential'],
                after: 42,
                batchSize: 200,
                maxBatches: 5,
                dryRun: true,
                continueInQueue: false,
            }).valid
        ).toBe(true);
        expect(validateParams(Definition, { batchSize: 'big' }).valid).toBe(
            false
        );
    });

    it.each([0, 501, 1.5])(
        'rejects batchSize %p before any work',
        async (batchSize) => {
            await expect(run({ batchSize })).rejects.toThrow(/batchSize/);
            expect(encryption.reencryptLegacyFields).not.toHaveBeenCalled();
        }
    );

    it('re-encrypts every encrypted model until each one is done', async () => {
        const result = await run();

        expect(
            encryption.reencryptLegacyFields.mock.calls.map(([args]) => args)
        ).toEqual([
            { model: 'Credential', after: null, limit: 100, dryRun: false },
            { model: 'User', after: null, limit: 100, dryRun: false },
        ]);
        expect(result).toEqual({
            dryRun: false,
            batches: 2,
            scanned: 4,
            needingReencryption: 2,
            reencrypted: 2,
            changedConcurrently: 0,
            failedCount: 0,
            failed: [],
            modelErrors: [],
            complete: true,
            remaining: null,
            continued: false,
        });
        expect(context.queueScript).not.toHaveBeenCalled();
    });

    it('follows the cursor of a model across pages', async () => {
        encryption.reencryptLegacyFields
            .mockResolvedValueOnce(page({ model: 'User', next: 7 }))
            .mockResolvedValueOnce(page({ model: 'User', next: null }));

        await run({ models: ['User'], batchSize: 2 });

        expect(
            encryption.reencryptLegacyFields.mock.calls.map(
                ([args]) => args.after
            )
        ).toEqual([null, 7]);
    });

    it('queues a continuation with the remaining models and cursor after maxBatches pages', async () => {
        encryption.reencryptLegacyFields.mockResolvedValue(
            page({ model: 'Credential', next: 'abc' })
        );

        const result = await run({ maxBatches: 2, dryRun: true });

        expect(encryption.reencryptLegacyFields).toHaveBeenCalledTimes(2);
        expect(result).toMatchObject({
            complete: false,
            remaining: { models: ['Credential', 'User'], after: 'abc' },
            continued: true,
        });
        expect(context.queueScript).toHaveBeenCalledWith(
            'frigg-reencrypt-legacy-fields',
            {
                maxBatches: 2,
                dryRun: true,
                models: ['Credential', 'User'],
                after: 'abc',
            }
        );
    });

    it('returns the remaining work instead of queueing when continueInQueue is false', async () => {
        encryption.reencryptLegacyFields.mockResolvedValue(page({ next: 9 }));

        const result = await run({
            models: ['User'],
            maxBatches: 1,
            continueInQueue: false,
        });

        expect(result).toMatchObject({
            complete: false,
            remaining: { models: ['User'], after: 9 },
            continued: false,
        });
        expect(context.queueScript).not.toHaveBeenCalled();
    });

    it('reports a model it cannot process and goes on with the next one', async () => {
        encryption.reencryptLegacyFields.mockImplementation(async ({ model }) =>
            model === 'Credential'
                ? { error: 500, reason: 'Table "Credential" not found' }
                : page({ model })
        );

        const result = await run();

        expect(result.modelErrors).toEqual([
            { model: 'Credential', reason: 'Table "Credential" not found' },
        ]);
        expect(result.reencrypted).toBe(1);
        expect(result.complete).toBe(true);
    });

    it('stops at once when encryption is disabled', async () => {
        encryption.reencryptLegacyFields.mockResolvedValue({
            error: 400,
            code: 'ENCRYPTION_DISABLED',
            reason: 'Field-level encryption is disabled',
        });

        await expect(run()).rejects.toThrow(
            'Field-level encryption is disabled'
        );
    });

    it('keeps at most 100 failures in its output and counts all of them', async () => {
        const failed = Array.from({ length: 150 }, (_, i) => ({
            id: i,
            path: 'hashword',
            reason: 'Encryption key not found',
        }));
        encryption.reencryptLegacyFields.mockResolvedValue(page({ failed }));

        const result = await run({ models: ['User'] });

        expect(result.failedCount).toBe(150);
        expect(result.failed).toHaveLength(100);
    });

    it('fails clearly without the encryption commands', async () => {
        context.commands = {};

        await expect(run()).rejects.toThrow(/encryption commands/);
    });
});
