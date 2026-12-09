/**
 * Command-generation tests for IntegrationRepositoryMongo.patchIntegrationConfig.
 *
 * Uses findAndModify via $runCommandRaw (same pattern as
 * ProcessRepositoryMongo.applyProcessUpdate) so the merge and the
 * post-update read happen in a single atomic server-side round trip —
 * entityIds is a scalar array directly on the Integration document in
 * Mongo, so no follow-up findUnique is needed to shape the return value.
 */

const {
    IntegrationRepositoryMongo,
} = require('./integration-repository-mongo');
const { withMessageRow } = require('../tests/doubles/prisma-message-row');

function makeRepo({ value = null } = {}) {
    const repo = new IntegrationRepositoryMongo();
    const calls = [];
    repo.prisma = {
        $runCommandRaw: jest.fn(async (command) => {
            calls.push(command);
            return { value };
        }),
    };
    return { repo, calls };
}

const RAW_DOC = {
    _id: { $oid: '507f1f77bcf86cd799439011' },
    userId: { $oid: '507f191e810c19729de860ea' },
    config: { type: 'attio', attioWebhookId: 'wh_1' },
    version: '0.0.0',
    status: 'ENABLED',
    entityIds: [{ $oid: '507f1f77bcf86cd799439099' }],
};

describe('IntegrationRepositoryMongo.patchIntegrationConfig', () => {
    it('emits a single findAndModify with per-key $set config.<k> paths', async () => {
        const { repo, calls } = makeRepo({ value: RAW_DOC });

        await repo.patchIntegrationConfig('507f1f77bcf86cd799439011', {
            attioWebhookId: 'wh_1',
            quoWebhooksUrl: 'https://example.com',
        });

        expect(calls).toHaveLength(1);
        const cmd = calls[0];
        expect(cmd.findAndModify).toBe('Integration');
        expect(cmd.query).toEqual({ _id: { $oid: '507f1f77bcf86cd799439011' } });
        expect(cmd.update.$set['config.attioWebhookId']).toBe('wh_1');
        expect(cmd.update.$set['config.quoWebhooksUrl']).toBe(
            'https://example.com'
        );
        expect(cmd.new).toBe(true);
    });

    it('stamps updatedAt as an extended-JSON $date so Mongo stores a BSON date', async () => {
        const { repo, calls } = makeRepo({ value: RAW_DOC });

        await repo.patchIntegrationConfig('507f1f77bcf86cd799439011', {
            attioWebhookId: 'wh_1',
        });

        const { updatedAt } = calls[0].update.$set;
        expect(updatedAt).not.toBeInstanceOf(Date);
        expect(Object.keys(updatedAt)).toEqual(['$date']);
        expect(new Date(updatedAt.$date).toISOString()).toBe(updatedAt.$date);
    });

    it('performs no read before the update command', async () => {
        const { repo, calls } = makeRepo({ value: RAW_DOC });
        repo.findIntegrationById = jest.fn();

        await repo.patchIntegrationConfig('507f1f77bcf86cd799439011', {
            attioWebhookId: 'wh_1',
        });

        expect(repo.findIntegrationById).not.toHaveBeenCalled();
        expect(calls).toHaveLength(1);
    });

    it('throws when no document matches', async () => {
        const { repo } = makeRepo({ value: null });

        await expect(
            repo.patchIntegrationConfig('507f1f77bcf86cd799439011', {
                attioWebhookId: 'wh_1',
            })
        ).rejects.toThrow(
            'Integration with id 507f1f77bcf86cd799439011 not found'
        );
    });

    it('throws before issuing any command for an invalid patch', async () => {
        const { repo, calls } = makeRepo();

        await expect(
            repo.patchIntegrationConfig('507f1f77bcf86cd799439011', {
                'bad.key': 'x',
            })
        ).rejects.toThrow("cannot contain '.' or start with '$'");
        expect(calls).toHaveLength(0);
    });

    it('sets a null value via $set (clears the field)', async () => {
        const { repo, calls } = makeRepo({ value: RAW_DOC });

        await repo.patchIntegrationConfig('507f1f77bcf86cd799439011', {
            lastBillingErrorAt: null,
        });

        expect(calls[0].update.$set['config.lastBillingErrorAt']).toBeNull();
    });

    it('returns the standard mapped integration shape after the write', async () => {
        const { repo } = makeRepo({ value: RAW_DOC });

        const result = await repo.patchIntegrationConfig(
            '507f1f77bcf86cd799439011',
            { attioWebhookId: 'wh_1' }
        );

        expect(result).toEqual({
            id: '507f1f77bcf86cd799439011',
            entitiesIds: ['507f1f77bcf86cd799439099'],
            userId: '507f191e810c19729de860ea',
            config: { type: 'attio', attioWebhookId: 'wh_1' },
            version: '0.0.0',
            status: 'ENABLED',
            messages: undefined,
        });
    });
});

const ID = '507f1f77bcf86cd799439011';
const makeMessagesRepo = (stored) =>
    withMessageRow(new IntegrationRepositoryMongo(), ID, stored);

describe('IntegrationRepositoryMongo.updateIntegrationMessages', () => {
    const first = { title: 'First', message: 'one', timestamp: 1000 };
    const second = { title: 'Second', message: 'two', timestamp: 2000 };
    const keepNewest50 = { keepLast: 50 };

    it('appends, so two calls leave two items', async () => {
        const { repo, row } = makeMessagesRepo();

        await repo.updateIntegrationMessages(
            ID,
            'warnings',
            first,
            keepNewest50
        );
        await repo.updateIntegrationMessages(
            ID,
            'warnings',
            second,
            keepNewest50
        );

        expect(row.warnings).toEqual([first, second]);
    });

    it('keeps the items that were stored before', async () => {
        const stored = { title: 'Old', message: 'stored', timestamp: 1 };
        const { repo, row } = makeMessagesRepo({ warnings: [stored] });

        await repo.updateIntegrationMessages(
            ID,
            'warnings',
            first,
            keepNewest50
        );

        expect(row.warnings).toEqual([stored, first]);
    });

    it('writes only the column of its type', async () => {
        const error = { title: 'Kept', message: 'error', timestamp: 1 };
        const { repo, row } = makeMessagesRepo({ errors: [error] });

        await repo.updateIntegrationMessages(
            ID,
            'warnings',
            first,
            keepNewest50
        );

        expect(repo.prisma.integration.update).toHaveBeenCalledWith({
            where: { id: ID },
            data: { warnings: [first] },
        });
        expect(row.errors).toEqual([error]);
    });

    it('throws when the integration does not exist', async () => {
        const { repo } = makeMessagesRepo();
        repo.prisma.integration.findUnique.mockResolvedValue(null);

        await expect(
            repo.updateIntegrationMessages(ID, 'warnings', first, keepNewest50)
        ).rejects.toThrow(`Integration ${ID} not found`);
        expect(repo.prisma.integration.update).not.toHaveBeenCalled();
    });

    it('stores the item with its extra keys as it is', async () => {
        const { repo, row } = makeMessagesRepo();
        const item = {
            title: 'Rate limit reached',
            message: 'It resets at noon.',
            timestamp: 1000,
            code: 'RATE_LIMITED',
            actions: [{ type: 'RETRY_WHEN_READY' }],
        };

        await repo.updateIntegrationMessages(
            ID,
            'warnings',
            item,
            keepNewest50
        );

        expect(row.warnings).toEqual([item]);
    });

    it('keeps the newest 50 items of the type, oldest first', async () => {
        const { repo, row } = makeMessagesRepo();

        for (let n = 1; n <= 51; n++) {
            await repo.updateIntegrationMessages(
                ID,
                'warnings',
                { title: `W${n}`, message: 'b', timestamp: n },
                keepNewest50
            );
        }

        expect(row.warnings.map((item) => item.timestamp)).toEqual(
            Array.from({ length: 50 }, (_, i) => i + 2)
        );
    });
});

describe('IntegrationRepositoryMongo.findIntegrationMessages', () => {
    const stored = { title: 'Stored', message: 'warning', timestamp: 1 };

    it('returns the stored items of the type', async () => {
        const { repo } = makeMessagesRepo({ warnings: [stored] });

        await expect(
            repo.findIntegrationMessages(ID, 'warnings')
        ).resolves.toEqual([stored]);
    });

    it('reads only the column of the type', async () => {
        const { repo } = makeMessagesRepo();

        await repo.findIntegrationMessages(ID, 'warnings');

        expect(repo.prisma.integration.findUnique).toHaveBeenCalledWith({
            where: { id: ID },
            select: { warnings: true },
        });
    });

    it('returns an empty list when the column holds no items', async () => {
        const { repo } = makeMessagesRepo({ warnings: null });

        await expect(
            repo.findIntegrationMessages(ID, 'warnings')
        ).resolves.toEqual([]);
    });

    it('throws when the integration does not exist', async () => {
        const { repo } = makeMessagesRepo();
        repo.prisma.integration.findUnique.mockResolvedValue(null);

        await expect(
            repo.findIntegrationMessages(ID, 'warnings')
        ).rejects.toThrow(`Integration ${ID} not found`);
    });
});

const RATE_LIMITED_ITEM = {
    title: 'Rate limit reached',
    message: 'The hubspot API rate limit was reached.',
    timestamp: 1000,
    code: 'RATE_LIMITED',
    module: 'hubspot',
    reason: 'daily',
    retryAt: '2026-09-28T13:00:00.000Z',
    actions: [{ type: 'RETRY_WHEN_READY' }],
};
const SAME_LIMIT = {
    retryAtFrom: '2026-09-28T12:59:00.000Z',
    retryAtTo: '2026-09-28T13:01:00.000Z',
    keepLast: 50,
};
const SAME_LIMIT_MATCH = {
    $elemMatch: {
        code: 'RATE_LIMITED',
        module: 'hubspot',
        retryAt: {
            $gte: '2026-09-28T12:59:00.000Z',
            $lte: '2026-09-28T13:01:00.000Z',
        },
    },
};

describe('IntegrationRepositoryMongo.appendRateLimitMessage', () => {
    function makeRawRepo(matched) {
        const repo = new IntegrationRepositoryMongo();
        repo.prisma = {
            $runCommandRaw: jest.fn(async () => ({
                ok: 1,
                n: matched,
                nModified: matched,
            })),
        };
        return repo;
    }

    it('appends in one update that matches only when no stored message has the same code, module and a retryAt in the window', async () => {
        const repo = makeRawRepo(1);

        await repo.appendRateLimitMessage(
            ID,
            'warnings',
            RATE_LIMITED_ITEM,
            SAME_LIMIT
        );

        expect(repo.prisma.$runCommandRaw).toHaveBeenCalledTimes(1);
        expect(repo.prisma.$runCommandRaw).toHaveBeenCalledWith({
            update: 'Integration',
            updates: [
                {
                    q: {
                        _id: { $oid: ID },
                        $nor: [{ warnings: SAME_LIMIT_MATCH }],
                    },
                    u: {
                        $push: {
                            warnings: {
                                $each: [RATE_LIMITED_ITEM],
                                $slice: -50,
                            },
                        },
                        $set: { updatedAt: { $date: expect.any(String) } },
                    },
                },
            ],
        });
    });

    it.each([
        [1, true],
        [0, false],
    ])(
        'returns whether it appended (%p matched)',
        async (matched, appended) => {
            const repo = makeRawRepo(matched);

            await expect(
                repo.appendRateLimitMessage(
                    ID,
                    'warnings',
                    RATE_LIMITED_ITEM,
                    SAME_LIMIT
                )
            ).resolves.toBe(appended);
        }
    );

    it('throws when the update reports a write error', async () => {
        const repo = new IntegrationRepositoryMongo();
        repo.prisma = {
            $runCommandRaw: jest.fn(async () => ({
                ok: 1,
                n: 0,
                writeErrors: [{ index: 0, code: 121, errmsg: 'validation' }],
            })),
        };

        await expect(
            repo.appendRateLimitMessage(
                ID,
                'warnings',
                RATE_LIMITED_ITEM,
                SAME_LIMIT
            )
        ).rejects.toThrow('validation');
    });
});

describe('IntegrationRepositoryMongo find by type', () => {
    const row = (id, type, status = 'ENABLED') => ({
        id,
        userId: 'u1',
        config: { type },
        version: '0.0.0',
        status,
        messages: {},
        createdAt: new Date(0),
        entities: [{ id: `e-${id}` }],
    });

    // Prisma's MongoDB connector has no JSON path filter: a where on
    // config.type throws a validation error. The type filter goes to the
    // database through findRaw, which returns extended JSON ids.
    function makeFindRepo({ rawIds = [], rows = [] } = {}) {
        const repo = new IntegrationRepositoryMongo();
        repo.prisma = {
            integration: {
                findRaw: jest.fn(async () => rawIds.map((id) => ({ _id: { $oid: id } }))),
                findMany: jest.fn(async () => rows),
                findUnique: jest.fn(async ({ where }) => rows.find((r) => r.id === where.id) ?? null),
            },
        };
        return repo;
    }

    describe('findIntegrations', () => {
        it('filters the type in the database and loads only the matching rows', async () => {
            const repo = makeFindRepo({ rawIds: ['i1', 'i3'], rows: [row('i1', 'hubspot'), row('i3', 'hubspot')] });

            const found = await repo.findIntegrations({ type: 'hubspot', status: 'ENABLED' });

            expect(repo.prisma.integration.findRaw).toHaveBeenCalledWith({
                filter: { 'config.type': 'hubspot', status: 'ENABLED' },
                options: { projection: { _id: 1 } },
            });
            const { where } = repo.prisma.integration.findMany.mock.calls[0][0];
            expect(where).toEqual({ id: { in: ['i1', 'i3'] } });
            expect(found.map(({ id }) => id)).toEqual(['i1', 'i3']);
            expect(found[0]).toMatchObject({ entitiesIds: ['e-i1'], config: { type: 'hubspot' } });
        });

        it('returns no integration and skips the second read when no row has the type', async () => {
            const repo = makeFindRepo();

            const found = await repo.findIntegrations({ type: 'hubspot' });

            expect(repo.prisma.integration.findRaw.mock.calls[0][0].filter).toEqual({ 'config.type': 'hubspot' });
            expect(repo.prisma.integration.findMany).not.toHaveBeenCalled();
            expect(found).toEqual([]);
        });

        it('sends no JSON path filter to Prisma without a type', async () => {
            const repo = makeFindRepo({ rows: [row('i1', 'hubspot'), row('i2', 'other')] });

            const found = await repo.findIntegrations({ status: 'ENABLED' });

            expect(repo.prisma.integration.findRaw).not.toHaveBeenCalled();
            const { where } = repo.prisma.integration.findMany.mock.calls[0][0];
            expect(where).toEqual({ status: 'ENABLED' });
            expect(found).toHaveLength(2);
        });
    });

    describe('findIntegrationByName', () => {
        it('finds the first integration of the type without a JSON path filter', async () => {
            const repo = makeFindRepo({ rawIds: ['i2'], rows: [row('i2', 'hubspot')] });

            const found = await repo.findIntegrationByName('hubspot');

            expect(repo.prisma.integration.findRaw).toHaveBeenCalledWith({
                filter: { 'config.type': 'hubspot' },
                options: { projection: { _id: 1 }, limit: 1 },
            });
            expect(repo.prisma.integration.findUnique).toHaveBeenCalledWith({
                where: { id: 'i2' },
                include: { entities: true },
            });
            expect(found).toMatchObject({ id: 'i2', entitiesIds: ['e-i2'] });
        });

        it('throws when no integration has the type', async () => {
            const repo = makeFindRepo();

            await expect(repo.findIntegrationByName('hubspot')).rejects.toThrow(
                'Integration with name hubspot not found'
            );
        });
    });
});
