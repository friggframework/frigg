/**
 * Envelope versions and re-encryption against real databases.
 *
 * Rows are written with v1 ciphertext (aes-256-ctr, as Cryptor wrote it
 * before v2) through a client WITHOUT the encryption extension, so the
 * database holds exactly what an older Frigg stored. Then:
 * - the extension reads them as plaintext (old data still decrypts);
 * - ReencryptLegacyFieldsUseCase rewrites them as v2 under AES_KEY_ID;
 * - the raw stored values are v2 and still read as the same plaintext.
 * Covers a text column (User.hashword), nested jsonb / document paths
 * (Credential.data.*) and a top-level JSON value (IntegrationMapping.mapping).
 *
 * Each leg runs only when its URL is set:
 * - FRIGG_TEST_POSTGRES_URL (prisma-postgresql migrations applied)
 * - FRIGG_TEST_MONGODB_URL (a replica set; the store serves MongoDB and DocumentDB)
 */
const crypto = require('crypto');
const { Cryptor } = require('../../encrypt/Cryptor');
const { createEncryptionExtension } = require('./prisma-encryption-extension');
const { getFieldsToDecryptOnRead } = require('./encryption-schema-registry');
const {
    ReencryptLegacyFieldsUseCase,
} = require('../use-cases/reencrypt-legacy-fields-use-case');
const {
    EncryptedFieldStorePostgres,
} = require('../repositories/encrypted-field-store-postgres');
const {
    EncryptedFieldStoreMongo,
} = require('../repositories/encrypted-field-store-mongo');

const POSTGRES_URL = process.env.FRIGG_TEST_POSTGRES_URL;
const MONGO_URL = process.env.FRIGG_TEST_MONGODB_URL;

const LEGS = [
    POSTGRES_URL && [
        'PostgreSQL',
        'prisma-postgresql',
        POSTGRES_URL,
        EncryptedFieldStorePostgres,
    ],
    MONGO_URL && [
        'MongoDB',
        'prisma-mongodb',
        MONGO_URL,
        EncryptedFieldStoreMongo,
    ],
].filter(Boolean);

const describeLegs = LEGS.length
    ? describe.each(LEGS)
    : describe.skip.each([['no database URL set', null, null, null]]);

const LEGACY_KEY = '12345678901234567890123456789012';
const HEX_KEY = crypto.randomBytes(32).toString('hex');
const RUN = `${process.pid}-${Date.now()}`;
const OLD_KEY_ID = `reencrypt-legacy-${RUN}`;
const NEW_KEY_ID = `reencrypt-current-${RUN}`;

/** A v1 value exactly as Cryptor wrote it before v2, AES mode. */
function legacyV1(plaintext) {
    const ctr = (text, key) => {
        const iv = crypto.randomBytes(16);
        const cipher = crypto.createCipheriv('aes-256-ctr', key, iv);
        return `${iv.toString('hex')}:${cipher.update(
            text,
            'utf8',
            'hex'
        )}${cipher.final('hex')}`;
    };
    const dataKey = crypto.randomBytes(32).toString('hex').slice(0, 32);
    return [
        Buffer.from(OLD_KEY_ID).toString('base64'),
        ctr(plaintext, dataKey),
        Buffer.from(ctr(dataKey, LEGACY_KEY)).toString('base64'),
    ].join(':');
}

const keyIdOf = (envelope) =>
    Buffer.from(envelope.split(':')[1], 'base64').toString();

describeLegs(
    're-encryption of legacy ciphertext on %s',
    (_name, clientDir, url, Store) => {
        const originalEnv = { ...process.env };
        let raw;
        let encrypted;
        let cryptor;
        let useCase;
        let store;
        const ids = {};

        async function migrate(model) {
            // Scan the whole table: other suites' rows under other key ids are
            // reported as failures and left alone.
            let after = null;
            do {
                ({ next: after } = await useCase.execute({
                    model,
                    after,
                    limit: 50,
                }));
            } while (after !== null);
        }

        beforeAll(async () => {
            process.env.AES_KEY_ID = NEW_KEY_ID;
            process.env.AES_KEY = HEX_KEY;
            process.env.DEPRECATED_AES_KEY_ID = OLD_KEY_ID;
            process.env.DEPRECATED_AES_KEY = LEGACY_KEY;

            const { PrismaClient } = require(`../../generated/${clientDir}`);
            raw = new PrismaClient({ datasourceUrl: url });
            cryptor = new Cryptor({ shouldUseAws: false });
            encrypted = raw.$extends(
                createEncryptionExtension({ cryptor, enabled: true })
            );
            // The store runs on the extended client, as in production: raw SQL
            // and raw commands are not intercepted by the extension.
            store = new Store({ prismaClient: encrypted });
            useCase = new ReencryptLegacyFieldsUseCase({
                encryptedFieldStore: store,
                cryptor,
                getFieldPaths: getFieldsToDecryptOnRead,
            });

            const user = await raw.user.create({
                data: {
                    type: 'INDIVIDUAL',
                    username: `reencrypt-${RUN}`,
                    hashword: legacyV1('$2b$10$raw-legacy-hash'),
                },
            });
            ids.user = user.id;
            const credential = await raw.credential.create({
                data: {
                    userId: user.id,
                    externalId: `reencrypt-${RUN}`,
                    data: {
                        access_token: legacyV1(JSON.stringify('access-1')),
                        refresh_token: legacyV1(JSON.stringify('refresh-1')),
                        domain: 'example.com',
                    },
                },
            });
            ids.credential = credential.id;
            const integration = await raw.integration.create({
                data: { userId: user.id, config: { type: 'reencrypt-test' } },
            });
            ids.integration = integration.id;
            const mapping = await raw.integrationMapping.create({
                data: {
                    integrationId: integration.id,
                    sourceId: `reencrypt-${RUN}`,
                    mapping: legacyV1(JSON.stringify({ remoteId: 'r-1' })),
                },
            });
            ids.mapping = mapping.id;
        });

        afterAll(async () => {
            await raw.integrationMapping
                .deleteMany({ where: { id: ids.mapping } })
                .catch(() => {});
            await raw.integration
                .deleteMany({ where: { id: ids.integration } })
                .catch(() => {});
            await raw.credential
                .deleteMany({ where: { id: ids.credential } })
                .catch(() => {});
            await raw.user
                .deleteMany({ where: { id: ids.user } })
                .catch(() => {});
            await raw.$disconnect();
            process.env = { ...originalEnv };
        });

        it('reads v1 values through the encryption extension', async () => {
            const user = await encrypted.user.findUnique({
                where: { id: ids.user },
            });
            const credential = await encrypted.credential.findUnique({
                where: { id: ids.credential },
            });
            const mapping = await encrypted.integrationMapping.findUnique({
                where: { id: ids.mapping },
            });

            expect(user.hashword).toBe('$2b$10$raw-legacy-hash');
            expect(credential.data).toEqual({
                access_token: 'access-1',
                refresh_token: 'refresh-1',
                domain: 'example.com',
            });
            expect(mapping.mapping).toEqual({ remoteId: 'r-1' });
        });

        it('counts legacy values in a dry run without writing', async () => {
            const before = await raw.user.findUnique({
                where: { id: ids.user },
            });

            const result = await useCase.execute({
                model: 'User',
                after: null,
                limit: 500,
                dryRun: true,
            });

            expect(result.needingReencryption).toBeGreaterThanOrEqual(1);
            expect(result.reencrypted).toBe(0);
            expect(
                (await raw.user.findUnique({ where: { id: ids.user } }))
                    .hashword
            ).toBe(before.hashword);
        });

        it('does not replace a value that is no longer the expected ciphertext', async () => {
            const { hashword } = await raw.user.findUnique({
                where: { id: ids.user },
            });

            const replaced = await store.replaceIfUnchanged(
                'User',
                ids.user,
                'hashword',
                `${hashword}-stale`,
                'should-not-be-written'
            );

            expect(replaced).toBe(false);
            expect(
                (await raw.user.findUnique({ where: { id: ids.user } }))
                    .hashword
            ).toBe(hashword);
        });

        it('rewrites every legacy value as v2 under AES_KEY_ID', async () => {
            await migrate('User');
            await migrate('Credential');
            await migrate('IntegrationMapping');

            const user = await raw.user.findUnique({ where: { id: ids.user } });
            const credential = await raw.credential.findUnique({
                where: { id: ids.credential },
            });
            const mapping = await raw.integrationMapping.findUnique({
                where: { id: ids.mapping },
            });
            for (const value of [
                user.hashword,
                credential.data.access_token,
                credential.data.refresh_token,
                mapping.mapping,
            ]) {
                expect(value).toMatch(/^v2:/);
                expect(keyIdOf(value)).toBe(NEW_KEY_ID);
            }
            expect(credential.data.domain).toBe('example.com');
        });

        it('reads the rewritten values as the same plaintext', async () => {
            const user = await encrypted.user.findUnique({
                where: { id: ids.user },
            });
            const credential = await encrypted.credential.findUnique({
                where: { id: ids.credential },
            });
            const mapping = await encrypted.integrationMapping.findUnique({
                where: { id: ids.mapping },
            });

            expect(user.hashword).toBe('$2b$10$raw-legacy-hash');
            expect(credential.data).toEqual({
                access_token: 'access-1',
                refresh_token: 'refresh-1',
                domain: 'example.com',
            });
            expect(mapping.mapping).toEqual({ remoteId: 'r-1' });
        });

        it('finds nothing left to rewrite in these rows', async () => {
            const result = await useCase.execute({
                model: 'User',
                after: null,
                limit: 500,
                dryRun: true,
            });
            const ours = (
                await raw.user.findUnique({ where: { id: ids.user } })
            ).hashword;

            expect(cryptor.needsReencryption(ours)).toBe(false);
            expect(
                result.failed.some((f) => String(f.id) === String(ids.user))
            ).toBe(false);
        });
    }
);
