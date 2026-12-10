const crypto = require('crypto');
const {
    ReencryptLegacyFieldsUseCase,
} = require('./reencrypt-legacy-fields-use-case');
const { Cryptor } = require('../../encrypt/Cryptor');

const LEGACY_KEY = '12345678901234567890123456789012';
const HEX_KEY = crypto.randomBytes(32).toString('hex');

/** A v1 value exactly as Cryptor wrote it before v2, AES mode. */
function legacyV1(plaintext, masterKey, keyId) {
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
        Buffer.from(keyId).toString('base64'),
        ctr(plaintext, dataKey),
        Buffer.from(ctr(dataKey, masterKey)).toString('base64'),
    ].join(':');
}

const getPath = (doc, path) =>
    path.split('.').reduce((value, key) => value?.[key], doc);
const setPath = (doc, path, value) => {
    const keys = path.split('.');
    const last = keys.pop();
    keys.reduce((node, key) => node[key], doc)[last] = value;
};

/** In-memory EncryptedFieldStore over { Model: [{ id, ...document }] }. */
function memoryStore(tables) {
    return {
        writes: [],
        async scan(model, paths, { after = null, limit }) {
            const rows = (tables[model] || [])
                .filter((row) => after === null || row.id > after)
                .sort((a, b) => (a.id < b.id ? -1 : 1))
                .slice(0, limit);
            return rows.map((row) => ({
                id: row.id,
                values: Object.fromEntries(
                    paths.map((p) => [p, getPath(row, p)])
                ),
            }));
        },
        async replaceIfUnchanged(model, id, path, expected, replacement) {
            const row = tables[model].find((r) => r.id === id);
            if (getPath(row, path) !== expected) {
                return false;
            }
            setPath(row, path, replacement);
            this.writes.push({ model, id, path });
            return true;
        },
    };
}

describe('ReencryptLegacyFieldsUseCase', () => {
    const originalEnv = { ...process.env };
    const FIELDS = {
        Credential: ['data.access_token', 'data.refresh_token'],
        User: ['hashword'],
        Entity: [],
    };
    let cryptor;

    const useCaseFor = (store) =>
        new ReencryptLegacyFieldsUseCase({
            encryptedFieldStore: store,
            cryptor,
            getFieldPaths: (model) => FIELDS[model] || [],
        });

    beforeEach(() => {
        // After a rotation from the legacy key to a full-strength key.
        process.env.AES_KEY_ID = 'key-2026';
        process.env.AES_KEY = HEX_KEY;
        process.env.DEPRECATED_AES_KEY_ID = 'key-legacy';
        process.env.DEPRECATED_AES_KEY = LEGACY_KEY;
        cryptor = new Cryptor({ shouldUseAws: false });
    });

    afterEach(() => {
        process.env = { ...originalEnv };
    });

    it('rewrites v1 values as v2 under the current key and leaves current v2 values alone', async () => {
        const current = await cryptor.encrypt('"refresh"');
        const tables = {
            Credential: [
                {
                    id: 1,
                    data: {
                        access_token: legacyV1(
                            '"access"',
                            LEGACY_KEY,
                            'key-legacy'
                        ),
                        refresh_token: current,
                        domain: 'example.com',
                    },
                },
            ],
        };
        const store = memoryStore(tables);

        const result = await useCaseFor(store).execute({ model: 'Credential' });

        const row = tables.Credential[0];
        expect(row.data.access_token).toMatch(/^v2:/);
        expect(cryptor.needsReencryption(row.data.access_token)).toBe(false);
        expect(await cryptor.decrypt(row.data.access_token)).toBe('"access"');
        expect(row.data.refresh_token).toBe(current);
        expect(row.data.domain).toBe('example.com');
        expect(result).toEqual({
            model: 'Credential',
            dryRun: false,
            scanned: 1,
            needingReencryption: 1,
            reencrypted: 1,
            changedConcurrently: 0,
            failed: [],
            next: 1,
        });
    });

    it('rewrites v2 values under DEPRECATED_AES_KEY_ID, finishing a key rotation', async () => {
        process.env.AES_KEY_ID = 'key-legacy';
        process.env.AES_KEY = LEGACY_KEY;
        const underOldKey = await new Cryptor({ shouldUseAws: false }).encrypt(
            'hash'
        );
        process.env.AES_KEY_ID = 'key-2026';
        process.env.AES_KEY = HEX_KEY;
        const tables = { User: [{ id: 'u1', hashword: underOldKey }] };

        const result = await useCaseFor(memoryStore(tables)).execute({
            model: 'User',
        });

        const [, keyIdB64] = tables.User[0].hashword.split(':');
        expect(Buffer.from(keyIdB64, 'base64').toString()).toBe('key-2026');
        expect(await cryptor.decrypt(tables.User[0].hashword)).toBe('hash');
        expect(result.reencrypted).toBe(1);
    });

    it('keeps the stored plaintext byte for byte, raw legacy strings included', async () => {
        const raw = '$2b$10$not-json-encoded';
        const tables = {
            User: [
                { id: 'u1', hashword: legacyV1(raw, LEGACY_KEY, 'key-legacy') },
            ],
        };

        await useCaseFor(memoryStore(tables)).execute({ model: 'User' });

        expect(await cryptor.decrypt(tables.User[0].hashword)).toBe(raw);
    });

    it('leaves plaintext, missing and non-string values alone', async () => {
        const tables = {
            Credential: [
                { id: 1, data: { access_token: 'a:b:c:d' } },
                { id: 2, data: { access_token: { nested: true } } },
                { id: 3, data: {} },
            ],
        };
        const store = memoryStore(tables);

        const result = await useCaseFor(store).execute({ model: 'Credential' });

        expect(store.writes).toEqual([]);
        expect(result).toMatchObject({
            scanned: 3,
            needingReencryption: 0,
            reencrypted: 0,
        });
    });

    it('counts without writing in a dry run', async () => {
        const legacy = legacyV1('"x"', LEGACY_KEY, 'key-legacy');
        const tables = { User: [{ id: 'u1', hashword: legacy }] };
        const store = memoryStore(tables);

        const result = await useCaseFor(store).execute({
            model: 'User',
            dryRun: true,
        });

        expect(tables.User[0].hashword).toBe(legacy);
        expect(store.writes).toEqual([]);
        expect(result).toMatchObject({
            needingReencryption: 1,
            reencrypted: 0,
            dryRun: true,
        });
    });

    it('refuses to run while FRIGG_ENCRYPTION_WRITE_VERSION=v1, which would write v1 again', async () => {
        const tables = {
            User: [{ id: 1, hashword: legacyV1('"x"', LEGACY_KEY, 'key-legacy') }],
        };
        const store = memoryStore(tables);
        process.env.FRIGG_ENCRYPTION_WRITE_VERSION = 'v1';

        await expect(useCaseFor(store).execute({ model: 'User' })).rejects.toThrow(
            /FRIGG_ENCRYPTION_WRITE_VERSION/
        );
        expect(store.writes).toEqual([]);
        expect(tables.User[0].hashword.startsWith('v2:')).toBe(false);
    });

    it('does not stop at a short page: MongoDB caps one batch at 16 MB, so a page can be short before the end', async () => {
        const tables = {
            User: [1, 2, 3].map((id) => ({
                id,
                hashword: legacyV1('"x"', LEGACY_KEY, 'key-legacy'),
            })),
        };
        const store = memoryStore(tables);
        const fullScan = store.scan.bind(store);
        // A store that returns one row per call, whatever the limit.
        store.scan = async (model, paths, options) =>
            (await fullScan(model, paths, options)).slice(0, 1);
        const useCase = useCaseFor(store);

        let after = null;
        let reencrypted = 0;
        let pages = 0;
        do {
            const page = await useCase.execute({ model: 'User', limit: 2, after });
            reencrypted += page.reencrypted;
            after = page.next;
            pages += 1;
        } while (after !== null && pages < 10);

        expect(reencrypted).toBe(3);
        expect(tables.User.every((row) => row.hashword.startsWith('v2:'))).toBe(true);
    });

    it('pages by id: returns the last id while a page has rows, null at the end', async () => {
        const tables = {
            User: [1, 2, 3].map((id) => ({
                id,
                hashword: legacyV1('"x"', LEGACY_KEY, 'key-legacy'),
            })),
        };
        const useCase = useCaseFor(memoryStore(tables));

        const first = await useCase.execute({ model: 'User', limit: 2 });
        const second = await useCase.execute({
            model: 'User',
            limit: 2,
            after: first.next,
        });

        const third = await useCase.execute({
            model: 'User',
            limit: 2,
            after: second.next,
        });

        expect(first).toMatchObject({ scanned: 2, reencrypted: 2, next: 2 });
        expect(second).toMatchObject({ scanned: 1, reencrypted: 1, next: 3 });
        expect(third).toMatchObject({ scanned: 0, reencrypted: 0, next: null });
    });

    it('does not overwrite a value that changed after it was read', async () => {
        const tables = {
            User: [
                {
                    id: 'u1',
                    hashword: legacyV1('"x"', LEGACY_KEY, 'key-legacy'),
                },
            ],
        };
        const store = memoryStore(tables);
        const newer = await cryptor.encrypt('"written by the app"');
        const replace = store.replaceIfUnchanged.bind(store);
        store.replaceIfUnchanged = async (...args) => {
            tables.User[0].hashword = newer; // the app saved in between
            return replace(...args);
        };

        const result = await useCaseFor(store).execute({ model: 'User' });

        expect(tables.User[0].hashword).toBe(newer);
        expect(result).toMatchObject({
            reencrypted: 0,
            changedConcurrently: 1,
        });
    });

    it('reports a value it cannot decrypt and continues with the rest', async () => {
        const orphan = legacyV1('"lost"', LEGACY_KEY, 'key-nobody-has');
        const tables = {
            User: [
                { id: 'u1', hashword: orphan },
                {
                    id: 'u2',
                    hashword: legacyV1('"ok"', LEGACY_KEY, 'key-legacy'),
                },
            ],
        };

        const result = await useCaseFor(memoryStore(tables)).execute({
            model: 'User',
        });

        expect(tables.User[0].hashword).toBe(orphan);
        expect(result.reencrypted).toBe(1);
        expect(result.failed).toEqual([
            { id: 'u1', path: 'hashword', reason: 'Encryption key not found' },
        ]);
    });

    it('rejects a model without encrypted fields and a page size outside 1..500', async () => {
        const useCase = useCaseFor(memoryStore({}));

        await expect(useCase.execute({ model: 'Entity' })).rejects.toThrow(
            /no encrypted fields/
        );
        await expect(
            useCase.execute({ model: 'User', limit: 0 })
        ).rejects.toThrow(/limit/);
        await expect(
            useCase.execute({ model: 'User', limit: 501 })
        ).rejects.toThrow(/limit/);
    });
});
