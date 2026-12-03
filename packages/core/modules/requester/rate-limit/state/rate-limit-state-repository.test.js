const {
    RateLimitStateRepositoryMemory,
} = require('./rate-limit-state-repository-memory');
const {
    RateLimitStateRepositoryMongo,
} = require('./rate-limit-state-repository-mongo');
const {
    RateLimitStateRepositoryPostgres,
} = require('./rate-limit-state-repository-postgres');
const {
    createRateLimitStateRepository,
} = require('./rate-limit-state-repository-factory');

// The parallel behaviour of the database adapters is tested against real
// databases in rate-limit-state-repository.db.test.js.

const KEY = 'acme:credential:c1';
const at = (ms) => new Date(ms);

describe('RateLimitStateRepositoryMemory', () => {
    let repo;
    beforeEach(() => {
        repo = new RateLimitStateRepositoryMemory();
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

    it('rounds a fractional interval up to whole milliseconds', async () => {
        const options = { notBefore: at(0), intervalMs: 1000 / 3 };
        await repo.reserveSlot(KEY, options);
        expect(await repo.reserveSlot(KEY, options)).toEqual(at(334));
    });
});

describe('RateLimitStateRepositoryMongo', () => {
    function repoWith(handler) {
        const prisma = { $runCommandRaw: jest.fn(handler) };
        return { repo: new RateLimitStateRepositoryMongo({ prisma }), prisma };
    }

    it('reads an extended-JSON date by _id', async () => {
        const { repo, prisma } = repoWith(async () => ({
            cursor: {
                firstBatch: [
                    {
                        _id: KEY,
                        blockedUntil: { $date: '2026-12-02T23:00:00.000Z' },
                    },
                ],
            },
        }));
        expect(await repo.read(KEY)).toEqual({
            blockedUntil: new Date('2026-12-02T23:00:00.000Z'),
        });
        expect(prisma.$runCommandRaw.mock.calls[0][0].filter).toEqual({
            _id: KEY,
        });
    });

    it('advances a sequence that is still ahead with one findAndModify', async () => {
        const { repo, prisma } = repoWith(async () => ({
            value: { _id: KEY, nextSlotMs: 10_300 },
        }));
        expect(
            await repo.reserveSlot(KEY, {
                notBefore: at(10_000),
                intervalMs: 100,
            })
        ).toEqual(at(10_300));
        expect(prisma.$runCommandRaw).toHaveBeenCalledTimes(1);
        expect(prisma.$runCommandRaw.mock.calls[0][0]).toMatchObject({
            findAndModify: 'RateLimitScope',
            query: { _id: KEY, nextSlotMs: { $gte: 10_000 } },
            update: { $inc: { nextSlotMs: 100 } },
            new: false,
        });
    });

    it('restarts a stale or missing sequence at notBefore', async () => {
        const { repo, prisma } = repoWith(async (command) =>
            command.upsert ? { value: null } : { value: null }
        );
        expect(
            await repo.reserveSlot(KEY, {
                notBefore: at(50_000),
                intervalMs: 100,
            })
        ).toEqual(at(50_000));
        expect(prisma.$runCommandRaw.mock.calls[1][0]).toMatchObject({
            upsert: true,
            update: { $set: { nextSlotMs: 50_100 } },
        });
    });

    it('takes the next slot when another worker restarted the sequence first', async () => {
        let calls = 0;
        const { repo } = repoWith(async (command) => {
            calls += 1;
            if (calls === 1) return { value: null };
            if (calls === 2) {
                throw Object.assign(new Error('E11000 duplicate key'), {
                    code: 11000,
                });
            }
            return { value: { nextSlotMs: 50_100 } };
        });
        expect(
            await repo.reserveSlot(KEY, {
                notBefore: at(50_000),
                intervalMs: 100,
            })
        ).toEqual(at(50_100));
    });

    it('treats a duplicate key on a block as "already later"', async () => {
        const { repo } = repoWith(async () => ({
            ok: 1,
            writeErrors: [{ code: 11000, errmsg: 'E11000 duplicate key' }],
        }));
        await expect(repo.block(KEY, at(5_000))).resolves.toBeUndefined();
    });

    it('rethrows other write errors', async () => {
        const { repo } = repoWith(async () => ({
            ok: 1,
            writeErrors: [{ code: 13, errmsg: 'not authorized' }],
        }));
        await expect(repo.block(KEY, at(5_000))).rejects.toThrow(
            'not authorized'
        );
    });

    it('stamps updatedAt and createdAt on every write', async () => {
        const { repo, prisma } = repoWith(async () => ({ value: null }));
        await repo.block(KEY, at(5_000));
        await repo.reserveSlot(KEY, { notBefore: at(1_000), intervalMs: 100 });
        const [blockCall, , restartCall] = prisma.$runCommandRaw.mock.calls.map(
            ([command]) => command
        );
        expect(blockCall.updates[0].u.$set.updatedAt).toBeDefined();
        expect(blockCall.updates[0].u.$setOnInsert.createdAt).toBeDefined();
        expect(restartCall.update.$set.updatedAt).toBeDefined();
        expect(restartCall.update.$setOnInsert.createdAt).toBeDefined();
    });
});

describe('createRateLimitStateRepository', () => {
    it.each([
        ['mongodb', RateLimitStateRepositoryMongo],
        ['documentdb', RateLimitStateRepositoryMongo],
        ['postgresql', RateLimitStateRepositoryPostgres],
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
