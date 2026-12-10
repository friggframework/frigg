const { EncryptedFieldStoreMongo } = require('./encrypted-field-store-mongo');
const {
    EncryptedFieldStorePostgres,
} = require('./encrypted-field-store-postgres');

const OID_1 = '65a000000000000000000001';
const OID_2 = '65a000000000000000000002';

describe('EncryptedFieldStoreMongo (MongoDB and DocumentDB)', () => {
    let prismaClient;
    let store;

    beforeEach(() => {
        prismaClient = { $runCommandRaw: jest.fn() };
        store = new EncryptedFieldStoreMongo({ prismaClient });
    });

    it('scans one page in _id order, projecting top-level fields only', async () => {
        prismaClient.$runCommandRaw.mockResolvedValue({
            cursor: {
                firstBatch: [
                    {
                        _id: { $oid: OID_1 },
                        data: { access_token: 'v2:a', domain: 'x' },
                    },
                    { _id: { $oid: OID_2 }, data: {} },
                ],
            },
        });

        const rows = await store.scan(
            'Credential',
            ['data.access_token', 'data.refresh_token'],
            { after: null, limit: 2 }
        );

        expect(prismaClient.$runCommandRaw).toHaveBeenCalledWith({
            find: 'Credential',
            filter: {},
            projection: { data: 1 },
            sort: { _id: 1 },
            limit: 2,
            batchSize: 2,
        });
        expect(rows).toEqual([
            {
                id: OID_1,
                values: {
                    'data.access_token': 'v2:a',
                    'data.refresh_token': undefined,
                },
            },
            {
                id: OID_2,
                values: {
                    'data.access_token': undefined,
                    'data.refresh_token': undefined,
                },
            },
        ]);
    });

    it('resumes after the given _id', async () => {
        prismaClient.$runCommandRaw.mockResolvedValue({
            cursor: { firstBatch: [] },
        });

        await store.scan('User', ['hashword'], { after: OID_1, limit: 10 });

        expect(prismaClient.$runCommandRaw.mock.calls[0][0].filter).toEqual({
            _id: { $gt: { $oid: OID_1 } },
        });
    });

    it('replaces a value only while it is still the expected ciphertext', async () => {
        prismaClient.$runCommandRaw.mockResolvedValueOnce({
            ok: 1,
            n: 1,
            nModified: 1,
        });
        prismaClient.$runCommandRaw.mockResolvedValueOnce({
            ok: 1,
            n: 0,
            nModified: 0,
        });

        const replaced = await store.replaceIfUnchanged(
            'Credential',
            OID_1,
            'data.access_token',
            'old-envelope',
            'v2:new'
        );
        const stale = await store.replaceIfUnchanged(
            'User',
            OID_2,
            'hashword',
            'x',
            'y'
        );

        expect(prismaClient.$runCommandRaw).toHaveBeenNthCalledWith(1, {
            update: 'Credential',
            updates: [
                {
                    q: {
                        _id: { $oid: OID_1 },
                        'data.access_token': 'old-envelope',
                    },
                    u: { $set: { 'data.access_token': 'v2:new' } },
                },
            ],
        });
        expect(replaced).toBe(true);
        expect(stale).toBe(false);
    });

    it('throws on a write error', async () => {
        prismaClient.$runCommandRaw.mockResolvedValue({
            ok: 1,
            n: 0,
            writeErrors: [{ errmsg: 'boom' }],
        });

        await expect(
            store.replaceIfUnchanged('User', OID_1, 'hashword', 'a', 'b')
        ).rejects.toThrow(/boom/);
    });
});

describe('encrypted field store identifiers', () => {
    it.each([
        ['a model name with a quote', 'User"; DROP TABLE "User', ['hashword']],
        ['a field path with a quote', 'User', ['hashword" = \'x']],
        ['a Mongo operator in a path', 'User', ['$where']],
        ['an empty path segment', 'Credential', ['data..token']],
    ])('refuses %s before any query', async (_label, model, paths) => {
        const prismaClient = {
            $queryRawUnsafe: jest.fn(),
            $executeRawUnsafe: jest.fn(),
            $runCommandRaw: jest.fn(),
        };

        for (const store of [
            new EncryptedFieldStorePostgres({ prismaClient }),
            new EncryptedFieldStoreMongo({ prismaClient }),
        ]) {
            await expect(
                store.scan(model, paths, { after: null, limit: 1 })
            ).rejects.toThrow(/Invalid model or field name/);
            await expect(
                store.replaceIfUnchanged(model, 1, paths[0], 'a', 'b')
            ).rejects.toThrow(/Invalid model or field name/);
        }
        expect(prismaClient.$queryRawUnsafe).not.toHaveBeenCalled();
        expect(prismaClient.$executeRawUnsafe).not.toHaveBeenCalled();
        expect(prismaClient.$runCommandRaw).not.toHaveBeenCalled();
    });
});
