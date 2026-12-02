const {
    RateLimitStateRepositoryMemory,
} = require('./rate-limit-state-repository-memory');
const {
    RateLimitStateRepositoryPrisma,
} = require('./rate-limit-state-repository-prisma');
const {
    RateLimitStateRepositoryDocumentDB,
} = require('./rate-limit-state-repository-documentdb');
const {
    createRateLimitStateRepository,
} = require('./rate-limit-state-repository-factory');

const KEY = 'acme:credential:c1';
const at = (ms) => new Date(ms);

/** A Prisma model double with the query shapes the repository sends. */
function fakePrismaModel() {
    const rows = new Map();
    const matches = (row, where) =>
        Object.entries(where).every(([field, cond]) => {
            if (field === 'OR') return cond.some((c) => matches(row, c));
            const value = row[field];
            if (cond && typeof cond === 'object' && 'lt' in cond) {
                return value !== null && value < cond.lt;
            }
            if (cond instanceof Date)
                return value?.getTime() === cond.getTime();
            return value === cond;
        });
    const conflict = () =>
        Object.assign(new Error('unique'), { code: 'P2002' });
    return {
        rows,
        findUnique: jest.fn(
            async ({ where }) => rows.get(where.scopeKey) ?? null
        ),
        create: jest.fn(async ({ data }) => {
            if (rows.has(data.scopeKey)) throw conflict();
            rows.set(data.scopeKey, { ...data });
            return { ...data };
        }),
        updateMany: jest.fn(async ({ where, data }) => {
            let count = 0;
            for (const row of rows.values()) {
                if (matches(row, where)) {
                    Object.assign(row, data);
                    count++;
                }
            }
            return { count };
        }),
        upsert: jest.fn(async ({ where, create, update }) => {
            const row = rows.get(where.scopeKey);
            if (!row) {
                rows.set(create.scopeKey, { ...create });
                return { ...create };
            }
            row.slotCount += update.slotCount.increment;
            return { ...row };
        }),
    };
}

describe.each([
    ['memory', () => new RateLimitStateRepositoryMemory()],
    [
        'prisma',
        () =>
            new RateLimitStateRepositoryPrisma({
                prisma: { rateLimitScope: fakePrismaModel() },
            }),
    ],
])('rate-limit state (%s)', (_name, make) => {
    let repo;
    beforeEach(() => {
        repo = make();
    });

    it('reads nothing for an unknown key', async () => {
        expect(await repo.read(KEY)).toBeNull();
    });

    it('moves the block only later', async () => {
        await repo.block(KEY, at(5_000));
        await repo.block(KEY, at(3_000));
        expect(await repo.read(KEY)).toEqual({ blockedUntil: at(5_000) });
        await repo.block(KEY, at(9_000));
        expect(await repo.read(KEY)).toEqual({ blockedUntil: at(9_000) });
    });

    it('gives slots intervalMs apart from notBefore', async () => {
        const options = { notBefore: at(10_000), intervalMs: 100 };
        const slots = [];
        for (let i = 0; i < 3; i++)
            slots.push(await repo.reserveSlot(KEY, options));
        expect(slots).toEqual([at(10_000), at(10_100), at(10_200)]);
    });

    it('continues the sequence for a later notBefore inside it', async () => {
        await repo.reserveSlot(KEY, { notBefore: at(10_000), intervalMs: 100 });
        await repo.reserveSlot(KEY, { notBefore: at(10_000), intervalMs: 100 });
        expect(
            await repo.reserveSlot(KEY, {
                notBefore: at(10_150),
                intervalMs: 100,
            })
        ).toEqual(at(10_200));
    });

    it('restarts a stale sequence at notBefore', async () => {
        await repo.reserveSlot(KEY, { notBefore: at(10_000), intervalMs: 100 });
        expect(
            await repo.reserveSlot(KEY, {
                notBefore: at(90_000),
                intervalMs: 100,
            })
        ).toEqual(at(90_000));
        expect(
            await repo.reserveSlot(KEY, {
                notBefore: at(90_000),
                intervalMs: 100,
            })
        ).toEqual(at(90_100));
    });

    it('keeps the block and the slots apart', async () => {
        await repo.reserveSlot(KEY, { notBefore: at(10_000), intervalMs: 100 });
        await repo.block(KEY, at(20_000));
        expect(await repo.read(KEY)).toEqual({ blockedUntil: at(20_000) });
    });
});

describe('RateLimitStateRepositoryPrisma', () => {
    it('settles a parallel first insert of a block', async () => {
        const model = fakePrismaModel();
        const repo = new RateLimitStateRepositoryPrisma({
            prisma: { rateLimitScope: model },
        });
        // Another writer creates the row between the update and the create.
        model.updateMany.mockImplementationOnce(async () => {
            model.rows.set(KEY, {
                scopeKey: KEY,
                blockedUntil: null,
                slotEpoch: null,
                slotCount: 0,
            });
            return { count: 0 };
        });

        await repo.block(KEY, at(5_000));

        expect(await repo.read(KEY)).toEqual({ blockedUntil: at(5_000) });
    });

    it('retries the upsert after a unique conflict', async () => {
        const model = fakePrismaModel();
        const repo = new RateLimitStateRepositoryPrisma({
            prisma: { rateLimitScope: model },
        });
        model.upsert.mockRejectedValueOnce(
            Object.assign(new Error('unique'), { code: 'P2002' })
        );
        expect(
            await repo.reserveSlot(KEY, {
                notBefore: at(1_000),
                intervalMs: 100,
            })
        ).toEqual(at(1_000));
    });

    it('rethrows other errors', async () => {
        const model = fakePrismaModel();
        model.upsert.mockRejectedValue(new Error('down'));
        const repo = new RateLimitStateRepositoryPrisma({
            prisma: { rateLimitScope: model },
        });
        await expect(
            repo.reserveSlot(KEY, { notBefore: at(1_000), intervalMs: 100 })
        ).rejects.toThrow('down');
    });
});

describe('RateLimitStateRepositoryDocumentDB', () => {
    function repoWith(handler) {
        const prisma = { $runCommandRaw: jest.fn(handler) };
        return {
            repo: new RateLimitStateRepositoryDocumentDB({ prisma }),
            prisma,
        };
    }

    it('reads an extended-JSON date', async () => {
        const { repo } = repoWith(async () => ({
            cursor: {
                firstBatch: [
                    {
                        scopeKey: KEY,
                        blockedUntil: { $date: '2026-12-02T23:00:00.000Z' },
                    },
                ],
            },
        }));
        expect(await repo.read(KEY)).toEqual({
            blockedUntil: new Date('2026-12-02T23:00:00.000Z'),
        });
    });

    it('takes a slot with one findAndModify', async () => {
        const { repo, prisma } = repoWith(async () => ({
            value: {
                scopeKey: KEY,
                slotEpoch: { $date: at(10_000).toISOString() },
                slotCount: 3,
            },
        }));
        expect(
            await repo.reserveSlot(KEY, {
                notBefore: at(10_000),
                intervalMs: 100,
            })
        ).toEqual(at(10_200));
        expect(prisma.$runCommandRaw).toHaveBeenCalledWith(
            expect.objectContaining({
                findAndModify: 'RateLimitScope',
                query: { scopeKey: KEY },
                upsert: true,
                new: true,
            })
        );
    });

    it('restarts a stale sequence with a conditional update', async () => {
        const commands = [];
        const { repo } = repoWith(async (command) => {
            commands.push(command);
            if (command.findAndModify) {
                return {
                    value: {
                        slotEpoch: { $date: at(1_000).toISOString() },
                        slotCount: 2,
                    },
                };
            }
            return { n: 1, nModified: 1 };
        });
        expect(
            await repo.reserveSlot(KEY, {
                notBefore: at(50_000),
                intervalMs: 100,
            })
        ).toEqual(at(50_000));
        expect(commands[1].updates[0].q).toMatchObject({
            scopeKey: KEY,
            slotCount: 2,
        });
    });

    it('writes a block as an upsert, then a conditional set', async () => {
        const commands = [];
        const { repo } = repoWith(async (command) => {
            commands.push(command);
            return { n: 1 };
        });
        await repo.block(KEY, at(5_000));
        expect(commands).toHaveLength(2);
        expect(commands[0].updates[0].upsert).toBe(true);
        expect(commands[1].updates[0].u.$set.blockedUntil).toEqual({
            $date: at(5_000).toISOString(),
        });
    });
});

describe('createRateLimitStateRepository', () => {
    it.each([
        ['mongodb', RateLimitStateRepositoryDocumentDB],
        ['postgresql', RateLimitStateRepositoryPrisma],
        ['documentdb', RateLimitStateRepositoryDocumentDB],
    ])('makes the store for %s', (dbType, Store) => {
        const store = createRateLimitStateRepository({ dbType });
        expect(store).toBeInstanceOf(Store);
    });

    it('rejects an unknown database type', () => {
        expect(() =>
            createRateLimitStateRepository({ dbType: 'sqlite' })
        ).toThrow(/Unsupported database type/);
    });
});
