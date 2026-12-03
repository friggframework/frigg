const { createEncryptionCommands } = require('./encryption-commands');

describe('createEncryptionCommands', () => {
    const page = {
        model: 'User',
        dryRun: false,
        scanned: 1,
        needingReencryption: 1,
        reencrypted: 1,
        changedConcurrently: 0,
        failed: [],
        // A page with rows returns its last id; only an empty page ends.
        next: 1,
    };
    let cryptor;
    let encryptedFieldStore;
    let loadEncryptionSchema;

    beforeEach(() => {
        loadEncryptionSchema = jest.fn();
        cryptor = {
            needsReencryption: jest.fn(() => true),
            decrypt: jest.fn(async () => 'plain'),
            encrypt: jest.fn(async () => 'v2:new'),
        };
        encryptedFieldStore = {
            scan: jest.fn(async () => [{ id: 1, values: { hashword: 'old' } }]),
            replaceIfUnchanged: jest.fn(async () => true),
        };
    });

    const commands = (overrides = {}) =>
        createEncryptionCommands({
            encryptedFieldStore,
            cryptor,
            getEncryptionConfig: () => ({ enabled: true, method: 'aes' }),
            loadEncryptionSchema,
            ...overrides,
        });

    describe('reencryptLegacyFields', () => {
        it('runs one page of the re-encryption use case', async () => {
            const result = await commands().reencryptLegacyFields({
                model: 'User',
                limit: 10,
            });

            expect(result).toEqual(page);
            expect(encryptedFieldStore.scan).toHaveBeenCalledWith(
                'User',
                ['hashword'],
                {
                    after: null,
                    limit: 10,
                }
            );
            expect(encryptedFieldStore.replaceIfUnchanged).toHaveBeenCalledWith(
                'User',
                1,
                'hashword',
                'old',
                'v2:new'
            );
        });

        it('loads app-registered encrypted fields once, before reading field paths', async () => {
            const bundle = commands();

            await bundle.reencryptLegacyFields({ model: 'User' });
            await bundle.reencryptLegacyFields({ model: 'User' });

            expect(loadEncryptionSchema).toHaveBeenCalledTimes(1);
        });

        it('refuses to run while field-level encryption is disabled', async () => {
            const result = await createEncryptionCommands({
                encryptedFieldStore,
                getEncryptionConfig: () => ({ enabled: false }),
                loadEncryptionSchema,
            }).reencryptLegacyFields({ model: 'User' });

            expect(result).toMatchObject({
                error: 400,
                code: 'ENCRYPTION_DISABLED',
            });
            expect(encryptedFieldStore.scan).not.toHaveBeenCalled();
        });

        it.each([
            ['no model', {}],
            ['a model without encrypted fields', { model: 'Entity' }],
            ['a page size above 500', { model: 'User', limit: 1000 }],
        ])('returns a 400 for %s', async (_label, input) => {
            const result = await commands().reencryptLegacyFields(input);

            expect(result).toMatchObject({
                error: 400,
                code: 'INVALID_REENCRYPTION_INPUT',
            });
        });

        it('returns a 500 when the store fails', async () => {
            encryptedFieldStore.scan.mockRejectedValue(
                new Error('connection lost')
            );

            const result = await commands().reencryptLegacyFields({
                model: 'User',
            });

            expect(result).toEqual({
                error: 500,
                reason: 'connection lost',
                code: undefined,
            });
        });
    });

    describe('listEncryptedModels', () => {
        it('lists the models of the encryption schema registry', () => {
            expect(commands().listEncryptedModels()).toEqual(
                expect.arrayContaining([
                    'Credential',
                    'IntegrationMapping',
                    'User',
                    'Token',
                ])
            );
        });
    });
});
