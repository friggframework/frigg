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
const LOC = { scopeKey: KEY };
const at = (ms) => new Date(ms);

describe('RateLimitStateRepositoryMemory', () => {
    let repo;
    beforeEach(() => {
        repo = new RateLimitStateRepositoryMemory();
    });

    it('keeps scope keys apart', async () => {
        await repo.block(LOC, at(5_000));
        expect(await repo.read({ scopeKey: 'other:app' })).toEqual({
            blockedUntil: null,
        });
    });

    it('reads no block for an unknown key', async () => {
        expect(await repo.read(LOC)).toEqual({ blockedUntil: null });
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
    const NOW = 1_000_000;

    function repoWith(handler) {
        const prisma = { $runCommandRaw: jest.fn(handler) };
        return { repo: new RateLimitStateRepositoryMongo({ prisma }), prisma };
    }
    // The commands sent, without the TTL index that the first write creates.
    const commands = (prisma) =>
        prisma.$runCommandRaw.mock.calls
            .map(([command]) => command)
            .filter((command) => !command.createIndexes && !command.collMod);

    it('reads the block of the key from its own document', async () => {
        const { repo, prisma } = repoWith(async () => ({
            cursor: {
                firstBatch: [
                    { _id: KEY, blockedUntil: { $numberLong: '5000' } },
                ],
            },
        }));
        expect(await repo.read(LOC)).toEqual({ blockedUntil: at(5_000) });
        expect(commands(prisma)[0]).toMatchObject({
            find: 'RateLimitState',
            filter: { _id: KEY },
        });
    });

    it('reads no block for a key with no document', async () => {
        const { repo } = repoWith(async () => ({ cursor: { firstBatch: [] } }));
        expect(await repo.read(LOC)).toEqual({ blockedUntil: null });
    });

    it('creates the TTL index once, on the first write', async () => {
        const { repo, prisma } = repoWith(async () => ({ ok: 1 }));
        await repo.block(LOC, at(5_000));
        await repo.block(LOC, at(6_000));
        const indexes = prisma.$runCommandRaw.mock.calls
            .map(([command]) => command)
            .filter((command) => command.createIndexes);
        expect(indexes).toEqual([
            {
                createIndexes: 'RateLimitState',
                indexes: [
                    {
                        key: { expiresAt: 1 },
                        name: 'RateLimitState_expiresAt_ttl',
                        expireAfterSeconds: 0,
                        background: true,
                    },
                ],
            },
        ]);
    });

    it('makes the plain index from prisma db push a TTL index', async () => {
        const { repo, prisma } = repoWith(async (command) => {
            if (command.createIndexes) {
                throw Object.assign(
                    new Error(
                        'An equivalent index already exists with the same name but different options'
                    ),
                    { code: 85 }
                );
            }
            return { ok: 1 };
        });
        await repo.block(LOC, at(5_000));
        await repo._ttlIndex;
        const collMod = prisma.$runCommandRaw.mock.calls
            .map(([command]) => command)
            .filter((command) => command.collMod);
        expect(collMod).toEqual([
            {
                collMod: 'RateLimitState',
                index: {
                    name: 'RateLimitState_expiresAt_ttl',
                    expireAfterSeconds: 0,
                },
            },
        ]);
    });

    it('waits 10 minutes before it tries a failed index again', async () => {
        let nowMs = 1_000;
        const prisma = {
            $runCommandRaw: jest.fn(async (command) => {
                if (command.createIndexes) throw new Error('not authorized');
                return { ok: 1 };
            }),
        };
        const repo = new RateLimitStateRepositoryMongo({
            prisma,
            now: () => nowMs,
        });
        const tries = () =>
            prisma.$runCommandRaw.mock.calls.filter(
                ([command]) => command.createIndexes
            ).length;
        await repo.block(LOC, at(5_000));
        await repo._ttlIndex;
        await repo.block(LOC, at(5_000));
        expect(tries()).toBe(1);
        nowMs += 10 * 60 * 1000;
        await repo.block(LOC, at(5_000));
        expect(tries()).toBe(2);
    });

    it('blocks with one $max upsert, so a block only moves later', async () => {
        const { repo, prisma } = repoWith(async () => ({ ok: 1, n: 1 }));
        await repo.block(LOC, at(5_000));
        const [update] = commands(prisma)[0].updates;
        expect(update).toEqual({
            q: { _id: KEY },
            u: {
                $max: {
                    blockedUntil: 5_000,
                    expiresAt: { $date: at(5_000 + 3_600_000).toISOString() },
                },
            },
            upsert: true,
        });
    });

    it('writes the block again when a parallel first insert won', async () => {
        let calls = 0;
        const { repo, prisma } = repoWith(async (command) => {
            if (command.createIndexes) return { ok: 1 };
            calls += 1;
            if (calls === 1) {
                throw Object.assign(new Error('E11000 duplicate key'), {
                    code: 11000,
                });
            }
            return { ok: 1, n: 1 };
        });
        await repo.block(LOC, at(5_000));
        expect(commands(prisma)).toHaveLength(2);
    });

    it('advances a sequence that is still ahead with one $inc', async () => {
        const { repo, prisma } = repoWith(async () => ({
            value: { _id: KEY, nextSlotMs: 10_300 },
        }));
        expect(
            await repo.reserveSlot(LOC, {
                notBefore: at(10_000),
                intervalMs: 100,
            })
        ).toEqual(at(10_300));
        expect(commands(prisma)).toHaveLength(1);
        expect(commands(prisma)[0]).toMatchObject({
            findAndModify: 'RateLimitState',
            query: { _id: KEY, nextSlotMs: { $gte: 10_000 } },
            update: { $inc: { nextSlotMs: 100 } },
            new: false,
        });
    });

    it('restarts a stale or missing sequence at notBefore, with an upsert', async () => {
        const { repo, prisma } = repoWith(async (command) =>
            command.update?.$set
                ? { value: null, lastErrorObject: { upserted: KEY } }
                : { value: null }
        );
        expect(
            await repo.reserveSlot(LOC, {
                notBefore: at(50_000),
                intervalMs: 100,
            })
        ).toEqual(at(50_000));
        const restart = commands(prisma)[1];
        expect(restart.update.$set).toEqual({ nextSlotMs: 50_100 });
        expect(restart.upsert).toBe(true);
    });

    it('tries again when another worker moved the sequence between the commands', async () => {
        let calls = 0;
        const { repo } = repoWith(async (command) => {
            if (command.createIndexes) return { ok: 1 };
            calls += 1;
            if (calls <= 2) return { value: null };
            return { value: { _id: KEY, nextSlotMs: 50_100 } };
        });
        expect(
            await repo.reserveSlot(LOC, {
                notBefore: at(50_000),
                intervalMs: 100,
            })
        ).toEqual(at(50_100));
    });

    it('gives SLOTS_FULL when the sequence is past notAfter', async () => {
        const { repo } = repoWith(async (command) =>
            command.find
                ? { cursor: { firstBatch: [{ _id: KEY, nextSlotMs: 60_000 }] } }
                : { value: null }
        );
        expect(
            await repo.reserveSlot(LOC, {
                notBefore: at(50_000),
                notAfter: at(55_000),
                intervalMs: 100,
            })
        ).toBe(SLOTS_FULL);
    });

    it('takes a call slot with one $inc while the sequence is ahead', async () => {
        const { repo, prisma } = repoWith(async () => ({
            value: { _id: KEY, nextCallMs: NOW + 300 },
        }));
        expect(
            await repo.reserveCallSlot(LOC, {
                nowMs: NOW,
                intervalMs: 100,
                horizonMs: 5_000,
            })
        ).toEqual({ slotMs: NOW + 300 });
        expect(commands(prisma)).toHaveLength(1);
        expect(commands(prisma)[0]).toMatchObject({
            findAndModify: 'RateLimitState',
            query: {
                _id: KEY,
                $or: [{ blockedUntil: null }, { blockedUntil: { $lte: NOW } }],
                nextCallMs: { $gte: NOW, $lte: NOW + 5_000 },
            },
            update: { $inc: { nextCallMs: 100 } },
        });
    });

    it('restarts a stale call sequence at now', async () => {
        const { repo, prisma } = repoWith(async (command) =>
            command.update?.$set ? { value: { _id: KEY } } : { value: null }
        );
        expect(
            await repo.reserveCallSlot(LOC, {
                nowMs: NOW,
                intervalMs: 100,
                horizonMs: 5_000,
            })
        ).toEqual({ slotMs: NOW });
        expect(commands(prisma)[1].update.$set).toEqual({
            nextCallMs: NOW + 100,
        });
    });

    it('gives "full" when the slot is past the horizon', async () => {
        const { repo, prisma } = repoWith(async (command) =>
            command.find
                ? {
                      cursor: {
                          firstBatch: [{ _id: KEY, nextCallMs: NOW + 9_000 }],
                      },
                  }
                : { value: null }
        );
        expect(
            await repo.reserveCallSlot(LOC, {
                nowMs: NOW,
                intervalMs: 100,
                horizonMs: 5_000,
            })
        ).toEqual({ full: true, nextAtMs: NOW + 9_000 });
        // Both writes have filters that the state does not match.
        expect(commands(prisma).at(-1).find).toBe('RateLimitState');
    });

    it('takes a slot at the end of a block, on that exact block', async () => {
        const blocked = NOW + 2_000;
        const { repo, prisma } = repoWith(async (command) => {
            if (command.find) {
                return {
                    cursor: {
                        firstBatch: [{ _id: KEY, blockedUntil: blocked }],
                    },
                };
            }
            if (
                command.query?.blockedUntil === blocked &&
                command.update.$set
            ) {
                return { value: { _id: KEY } };
            }
            return { value: null };
        });
        expect(
            await repo.reserveCallSlot(LOC, {
                nowMs: NOW,
                intervalMs: 100,
                horizonMs: 5_000,
            })
        ).toEqual({ slotMs: blocked });
        const restart = commands(prisma).at(-1);
        expect(restart.update.$set).toEqual({ nextCallMs: blocked + 100 });
        expect(restart.upsert).toBe(false);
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

    it('accepts dots and dollars in the scope key, as the _id', async () => {
        const { repo, prisma } = repoWith(async () => ({ ok: 1 }));
        await repo.block({ scopeKey: 'a.b:$c' }, at(1));
        expect(commands(prisma)[0].updates[0].q).toEqual({ _id: 'a.b:$c' });
    });
});

describe('RateLimitStateRepositoryPostgres', () => {
    function repoWith({
        query = async () => [],
        execute = async () => 1,
    } = {}) {
        const prisma = {
            $queryRaw: jest.fn(query),
            $executeRaw: jest.fn(execute),
        };
        let now = 0;
        const repo = new RateLimitStateRepositoryPostgres({
            prisma,
            now: () => now,
        });
        return { repo, prisma, setNow: (ms) => (now = ms) };
    }

    it('reads no block for a key with no row', async () => {
        const { repo } = repoWith();
        expect(await repo.read(LOC)).toEqual({ blockedUntil: null });
    });

    it('gives SLOTS_FULL when the upsert updates no row', async () => {
        const { repo } = repoWith({ query: async () => [] });
        expect(
            await repo.reserveSlot(LOC, {
                notBefore: at(10_000),
                notAfter: at(20_000),
                intervalMs: 100,
            })
        ).toBe(SLOTS_FULL);
    });

    it('gives SLOTS_FULL without a query when notBefore is past notAfter', async () => {
        const { repo, prisma } = repoWith();
        expect(
            await repo.reserveSlot(LOC, {
                notBefore: at(30_000),
                notAfter: at(20_000),
                intervalMs: 100,
            })
        ).toBe(SLOTS_FULL);
        expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('deletes expired rows at most once every ten minutes', async () => {
        const { repo, prisma, setNow } = repoWith();
        setNow(1_000);
        await repo.block(LOC, at(5_000));
        await repo.block(LOC, at(6_000));
        await new Promise((resolve) => setImmediate(resolve));
        const deletes = () =>
            prisma.$executeRaw.mock.calls.filter(([sql]) =>
                sql.join('').includes('DELETE')
            );
        expect(deletes()).toHaveLength(1);
        setNow(1_000 + 10 * 60 * 1000);
        await repo.block(LOC, at(7_000));
        await new Promise((resolve) => setImmediate(resolve));
        expect(deletes()).toHaveLength(2);
    });

    it('never fails a write because the delete fails', async () => {
        const { repo } = repoWith({
            execute: async (sql) => {
                if (sql.join('').includes('DELETE')) throw new Error('locked');
                return 1;
            },
        });
        await expect(repo.block(LOC, at(5_000))).resolves.toBeUndefined();
        await new Promise((resolve) => setImmediate(resolve));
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
