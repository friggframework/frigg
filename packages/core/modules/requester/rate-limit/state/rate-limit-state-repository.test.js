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
const { SLOTS_FULL } = require('./rate-limit-state-repository-interface');

// The parallel behaviour of the database adapters is tested against real
// databases in rate-limit-state-repository.db.test.js.

const KEY = 'acme:credential:c1';
const LOC = { entityId: 'e1', scopeKey: KEY };
const at = (ms) => new Date(ms);

describe('RateLimitStateRepositoryMemory', () => {
    let repo;
    beforeEach(() => {
        repo = new RateLimitStateRepositoryMemory();
    });

    it('keeps entities apart', async () => {
        await repo.block(LOC, at(5_000));
        expect(await repo.read({ entityId: 'e2', scopeKey: KEY })).toBeNull();
    });

    it('reads nothing for an unknown key', async () => {
        expect(await repo.read(LOC)).toBeNull();
    });

    it('moves the block only later', async () => {
        await repo.block(LOC, at(5_000));
        await repo.block(LOC, at(3_000));
        expect(await repo.read(LOC)).toEqual({ blockedUntil: at(5_000) });
        await repo.block(LOC, at(9_000));
        expect(await repo.read(LOC)).toEqual({ blockedUntil: at(9_000) });
    });

    it('gives slots intervalMs apart from notBefore', async () => {
        const options = { notBefore: at(10_000), intervalMs: 100 };
        const slots = [];
        for (let i = 0; i < 3; i++)
            slots.push(await repo.reserveSlot(LOC, options));
        expect(slots).toEqual([at(10_000), at(10_100), at(10_200)]);
    });

    it('continues the sequence for a later notBefore inside it', async () => {
        await repo.reserveSlot(LOC, { notBefore: at(10_000), intervalMs: 100 });
        await repo.reserveSlot(LOC, { notBefore: at(10_000), intervalMs: 100 });
        expect(
            await repo.reserveSlot(LOC, {
                notBefore: at(10_150),
                intervalMs: 100,
            })
        ).toEqual(at(10_200));
    });

    it('restarts a stale sequence at notBefore', async () => {
        await repo.reserveSlot(LOC, { notBefore: at(10_000), intervalMs: 100 });
        expect(
            await repo.reserveSlot(LOC, {
                notBefore: at(90_000),
                intervalMs: 100,
            })
        ).toEqual(at(90_000));
        expect(
            await repo.reserveSlot(LOC, {
                notBefore: at(90_000),
                intervalMs: 100,
            })
        ).toEqual(at(90_100));
    });

    it('takes no slot past notAfter, and does not move the sequence', async () => {
        const options = {
            notBefore: at(10_000),
            notAfter: at(10_100),
            intervalMs: 100,
        };
        expect(await repo.reserveSlot(LOC, options)).toEqual(at(10_000));
        expect(await repo.reserveSlot(LOC, options)).toEqual(at(10_100));
        expect(await repo.reserveSlot(LOC, options)).toBe(SLOTS_FULL);
        expect(await repo.reserveSlot(LOC, options)).toBe(SLOTS_FULL);
        expect(
            await repo.reserveSlot(LOC, { notBefore: at(0), intervalMs: 100 })
        ).toEqual(at(10_200));
    });

    it('rounds a fractional interval up to whole milliseconds', async () => {
        const options = { notBefore: at(0), intervalMs: 1000 / 3 };
        await repo.reserveSlot(LOC, options);
        expect(await repo.reserveSlot(LOC, options)).toEqual(at(334));
    });
});

describe('RateLimitStateRepositoryMongo', () => {
    const ENTITY = '0123456789abcdef01234567';
    const LOC = { entityId: ENTITY, scopeKey: KEY };
    const PATH = 'data.friggRateLimit.acme:credential:c1';
    const state = (fields) => ({
        _id: { $oid: ENTITY },
        data: { $not: { $type: 'string' } },
        data: { friggRateLimit: { [KEY]: fields } },
    });

    function repoWith(handler) {
        const prisma = { $runCommandRaw: jest.fn(handler) };
        return { repo: new RateLimitStateRepositoryMongo({ prisma }), prisma };
    }

    it('reads the block of the key from the entity document', async () => {
        const { repo, prisma } = repoWith(async () => ({
            cursor: {
                firstBatch: [state({ blockedUntil: { $numberLong: '5000' } })],
            },
        }));
        expect(await repo.read(LOC)).toEqual({ blockedUntil: at(5_000) });
        expect(prisma.$runCommandRaw.mock.calls[0][0]).toMatchObject({
            find: 'Entity',
            filter: {
                _id: { $oid: ENTITY },
                data: { $not: { $type: 'string' } },
            },
        });
    });

    it('has no state without a valid entity id', async () => {
        const { repo, prisma } = repoWith(async () => ({}));
        const loc = { entityId: undefined, scopeKey: KEY };
        expect(await repo.read(loc)).toBeNull();
        await repo.block(loc, at(5_000));
        expect(
            await repo.reserveSlot(
                { entityId: '42', scopeKey: KEY },
                { notBefore: at(0), intervalMs: 100 }
            )
        ).toBeNull();
        expect(prisma.$runCommandRaw).not.toHaveBeenCalled();
    });

    it('advances a sequence that is still ahead with one findAndModify', async () => {
        const { repo, prisma } = repoWith(async () => ({
            value: state({ nextSlotMs: 10_300 }),
        }));
        expect(
            await repo.reserveSlot(LOC, {
                notBefore: at(10_000),
                intervalMs: 100,
            })
        ).toEqual(at(10_300));
        expect(prisma.$runCommandRaw).toHaveBeenCalledTimes(1);
        expect(prisma.$runCommandRaw.mock.calls[0][0]).toMatchObject({
            findAndModify: 'Entity',
            query: {
                _id: { $oid: ENTITY },
                data: { $not: { $type: 'string' } },
                [`${PATH}.nextSlotMs`]: { $gte: 10_000 },
            },
            update: { $inc: { [`${PATH}.nextSlotMs`]: 100 } },
            new: false,
        });
    });

    it('restarts a stale or missing sequence at notBefore, with no upsert', async () => {
        const { repo, prisma } = repoWith(async (command) =>
            command.update?.$set ? { value: { _id: ENTITY } } : { value: null }
        );
        expect(
            await repo.reserveSlot(LOC, {
                notBefore: at(50_000),
                intervalMs: 100,
            })
        ).toEqual(at(50_000));
        const restart = prisma.$runCommandRaw.mock.calls[1][0];
        expect(restart.update).toEqual({
            $set: { [`${PATH}.nextSlotMs`]: 50_100 },
        });
        expect(restart.upsert).toBeUndefined();
    });

    it('tries again when another worker moved the sequence between the commands', async () => {
        let calls = 0;
        const { repo } = repoWith(async (command) => {
            calls += 1;
            if (command.find) return { cursor: { firstBatch: [{}] } };
            if (calls <= 2) return { value: null };
            return { value: state({ nextSlotMs: 50_100 }) };
        });
        expect(
            await repo.reserveSlot(LOC, {
                notBefore: at(50_000),
                intervalMs: 100,
            })
        ).toEqual(at(50_100));
    });

    it('returns null when the entity is gone', async () => {
        const { repo } = repoWith(async (command) =>
            command.find ? { cursor: { firstBatch: [] } } : { value: null }
        );
        expect(
            await repo.reserveSlot(LOC, {
                notBefore: at(50_000),
                intervalMs: 100,
            })
        ).toBeNull();
    });

    it('blocks with one conditional update and no upsert', async () => {
        const { repo, prisma } = repoWith(async () => ({ ok: 1, n: 1 }));
        await repo.block(LOC, at(5_000));
        const [update] = prisma.$runCommandRaw.mock.calls[0][0].updates;
        expect(update).toEqual({
            q: {
                _id: { $oid: ENTITY },
                data: { $not: { $type: 'string' } },
                $or: [
                    { [`${PATH}.blockedUntil`]: null },
                    { [`${PATH}.blockedUntil`]: { $lt: 5_000 } },
                ],
            },
            u: { $set: { [`${PATH}.blockedUntil`]: 5_000 } },
        });
    });

    it('rethrows write errors', async () => {
        const { repo } = repoWith(async () => ({
            ok: 1,
            writeErrors: [{ code: 13, errmsg: 'not authorized' }],
        }));
        await expect(repo.block(LOC, at(5_000))).rejects.toThrow(
            'not authorized'
        );
    });

    it('replaces dots in the scope key for the field path', async () => {
        const { repo, prisma } = repoWith(async () => ({ ok: 1 }));
        await repo.block({ entityId: ENTITY, scopeKey: 'a.b:$c' }, at(1));
        const { u } = prisma.$runCommandRaw.mock.calls[0][0].updates[0];
        expect(Object.keys(u.$set)).toEqual([
            'data.friggRateLimit.a_b:_c.blockedUntil',
        ]);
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
