/**
 * The shared rate-limit store (Entity.data) against real databases, with
 * parallel workers. Each worker is its own Prisma client, like a separate
 * Lambda container.
 *
 * Skipped unless a database URL is set:
 * - RATE_LIMIT_STATE_PARITY_MONGO_URL (a replica set) runs the Mongo adapter,
 *   which MongoDB and DocumentDB both use.
 * - RATE_LIMIT_STATE_PARITY_POSTGRES_URL (prisma-postgresql migrations
 *   applied) runs the PostgreSQL adapter.
 */
const {
    RateLimitStateRepositoryMongo,
} = require('./rate-limit-state-repository-mongo');
const {
    RateLimitStateRepositoryPostgres,
} = require('./rate-limit-state-repository-postgres');

const { SLOTS_FULL } = require('./rate-limit-state-repository-interface');

const MONGO_URL = process.env.RATE_LIMIT_STATE_PARITY_MONGO_URL;
const POSTGRES_URL = process.env.RATE_LIMIT_STATE_PARITY_POSTGRES_URL;

const WORKERS = 10;
const PER_WORKER = 5;
const INTERVAL = 100;
const SCOPE = 'acme:credential:1';

const adapters = [
    MONGO_URL && {
        name: 'mongo',
        client: () => {
            const {
                PrismaClient,
            } = require('../../../../generated/prisma-mongodb');
            return new PrismaClient({ datasourceUrl: MONGO_URL });
        },
        Repository: RateLimitStateRepositoryMongo,
        moduleRepositories: () => [
            // The DocumentDB repository is covered by its unit test: its raw
            // ObjectId filters do not match through Prisma's Mongo driver.
            require('../../../repositories/module-repository-mongo')
                .ModuleRepositoryMongo,
        ],
        missingId: '0123456789abcdef01234567',
    },
    POSTGRES_URL && {
        name: 'postgres',
        client: () => {
            const {
                PrismaClient,
            } = require('../../../../generated/prisma-postgresql');
            return new PrismaClient({ datasourceUrl: POSTGRES_URL });
        },
        Repository: RateLimitStateRepositoryPostgres,
        moduleRepositories: () => [
            require('../../../repositories/module-repository-postgres')
                .ModuleRepositoryPostgres,
        ],
        missingId: '2147483000',
    },
].filter(Boolean);

const run =
    adapters.length > 0
        ? describe.each(adapters)
        : describe.skip.each([{ name: 'no database URL set' }]);

run(
    'rate-limit state in Entity.data on a real database ($name)',
    ({ client, Repository, missingId, moduleRepositories }) => {
        let clients;
        let repos;
        let entity;
        let loc;
        const created = [];

        beforeAll(async () => {
            clients = Array.from({ length: WORKERS }, () => client());
            await Promise.all(clients.map((c) => c.$connect()));
            repos = clients.map((prisma) => new Repository({ prisma }));
        });

        afterAll(async () => {
            await clients[0].entity.deleteMany({
                where: { id: { in: created } },
            });
            await Promise.all(clients.map((c) => c.$disconnect()));
        });

        beforeEach(async () => {
            entity = await clients[0].entity.create({
                data: {
                    name: 'dbtest',
                    moduleName: 'acme',
                    data: { other: 'kept' },
                },
            });
            created.push(entity.id);
            loc = { entityId: String(entity.id), scopeKey: SCOPE };
        });

        // Every worker reserves PER_WORKER slots at once.
        const fanOut = (fn) =>
            Promise.all(
                repos.flatMap((repo) =>
                    Array.from({ length: PER_WORKER }, () => fn(repo))
                )
            );

        const offsets = (slots, notBefore) =>
            slots
                .map((d) => d.getTime() - notBefore.getTime())
                .sort((a, b) => a - b);

        const contiguous = (count) =>
            Array.from({ length: count }, (_, i) => i * INTERVAL);

        const reserveAll = (notBefore) =>
            fanOut((repo) =>
                repo.reserveSlot(loc, { notBefore, intervalMs: INTERVAL })
            );

        it('reads no block for an entity without state', async () => {
            expect(await repos[0].read(loc)).toEqual({ blockedUntil: null });
        });

        it('has no state for an entity that does not exist', async () => {
            const gone = { entityId: missingId, scopeKey: SCOPE };
            expect(await repos[0].read(gone)).toBeNull();
            await repos[0].block(gone, new Date(Date.now() + 1_000));
            expect(
                await repos[0].reserveSlot(gone, {
                    notBefore: new Date(),
                    intervalMs: INTERVAL,
                })
            ).toBeNull();
        });

        it('gives every parallel reservation on a new key its own slot', async () => {
            const notBefore = new Date(Date.now() + 5_000);
            expect(offsets(await reserveAll(notBefore), notBefore)).toEqual(
                contiguous(WORKERS * PER_WORKER)
            );
        });

        it('gives every parallel reservation its own slot after the sequence went stale', async () => {
            await repos[0].reserveSlot(loc, {
                notBefore: new Date(Date.now() - 600_000),
                intervalMs: INTERVAL,
            });
            const notBefore = new Date(Date.now() + 5_000);
            expect(offsets(await reserveAll(notBefore), notBefore)).toEqual(
                contiguous(WORKERS * PER_WORKER)
            );
        });

        it('gives every parallel reservation its own slot after a block', async () => {
            await repos[0].block(loc, new Date(Date.now() + 1_000));
            const notBefore = new Date(Date.now() + 5_000);
            expect(offsets(await reserveAll(notBefore), notBefore)).toEqual(
                contiguous(WORKERS * PER_WORKER)
            );
        });

        it('never hands out the same slot in a long parallel stream', async () => {
            const notBefore = new Date(Date.now() + 5_000);
            const slots = [];
            for (let round = 0; round < 10; round++) {
                slots.push(...(await reserveAll(notBefore)));
            }
            const ms = slots.map((d) => d.getTime());
            expect(new Set(ms).size).toBe(ms.length);
        });

        it('takes no slot past notAfter, also in parallel', async () => {
            const notBefore = new Date(Date.now() + 5_000);
            const notAfter = new Date(notBefore.getTime() + 9 * INTERVAL);
            const results = await fanOut((repo) =>
                repo.reserveSlot(loc, {
                    notBefore,
                    notAfter,
                    intervalMs: INTERVAL,
                })
            );
            const taken = results.filter((r) => r instanceof Date);
            expect(offsets(taken, notBefore)).toEqual(contiguous(10));
            expect(results.filter((r) => r === SLOTS_FULL)).toHaveLength(
                WORKERS * PER_WORKER - 10
            );
            const row = await clients[0].entity.findUnique({
                where: { id: entity.id },
            });
            expect(row.data.friggRateLimit[SCOPE].nextSlotMs).toBe(
                notBefore.getTime() + 10 * INTERVAL
            );
        });

        it('keeps the latest of parallel blocks', async () => {
            const base = Date.now() + 10_000;
            await fanOut((repo) =>
                repo.block(
                    loc,
                    new Date(base + Math.floor(Math.random() * 1_000))
                )
            );
            const latest = new Date(base + 5_000);
            await repos[3].block(loc, latest);
            await repos[4].block(loc, new Date(base));

            expect(await repos[0].read(loc)).toEqual({ blockedUntil: latest });
        });

        it('keeps scope keys apart, and accepts dots in a key', async () => {
            const other = { entityId: loc.entityId, scopeKey: 'acme.v2:app' };
            const until = new Date(Date.now() + 3_000);
            await repos[0].block(other, until);
            expect(await repos[1].read(other)).toEqual({ blockedUntil: until });
            expect(await repos[1].read(loc)).toEqual({ blockedUntil: null });
        });

        it('keeps the other fields of Entity.data, and does not touch updatedAt', async () => {
            await repos[0].reserveSlot(loc, {
                notBefore: new Date(),
                intervalMs: INTERVAL,
            });
            await repos[1].block(loc, new Date(Date.now() + 1_000));

            const row = await clients[0].entity.findUnique({
                where: { id: entity.id },
            });

            expect(row.data.other).toBe('kept');
            expect(Object.keys(row.data.friggRateLimit)).toEqual([
                'acme:credential:1',
            ]);
            expect(row.data.friggRateLimit['acme:credential:1']).toEqual({
                blockedUntil: expect.any(Number),
                nextSlotMs: expect.any(Number),
            });
            expect(row.updatedAt).toEqual(entity.updatedAt);
        });
        it('keeps every slot when entity updates run at the same time', async () => {
            const ModuleRepository = moduleRepositories()[0];
            const moduleRepo = new ModuleRepository();
            moduleRepo.prisma = clients[0];
            const notBefore = new Date(Date.now() + 5_000);

            const [slots] = await Promise.all([
                reserveAll(notBefore),
                Promise.all(
                    Array.from({ length: 10 }, (_, i) =>
                        moduleRepo.updateEntity(loc.entityId, { [`f${i}`]: i })
                    )
                ),
            ]);

            expect(offsets(slots, notBefore)).toEqual(
                contiguous(WORKERS * PER_WORKER)
            );
            const row = await clients[0].entity.findUnique({
                where: { id: entity.id },
            });
            expect(row.data.friggRateLimit[SCOPE].nextSlotMs).toBe(
                notBefore.getTime() + WORKERS * PER_WORKER * INTERVAL
            );
            expect(row.data.f9).toBe(9);
            expect(row.data.other).toBe('kept');
        });

        describe('call slots (reserveCallSlot)', () => {
            const callState = async () => {
                const row = await clients[0].entity.findUnique({
                    where: { id: entity.id },
                });
                return row.data.friggRateLimit?.[SCOPE] ?? {};
            };
            const reserveCalls = (nowMs, horizonMs = 60_000) =>
                fanOut((repo) =>
                    repo.reserveCallSlot(loc, {
                        nowMs,
                        intervalMs: INTERVAL,
                        horizonMs,
                    })
                );
            const granted = (results) =>
                results
                    .filter((r) => r && typeof r.slotMs === 'number')
                    .map((r) => r.slotMs)
                    .sort((a, b) => a - b);

            it('gives parallel callers distinct slots one interval apart', async () => {
                const nowMs = Date.now();
                const results = await reserveCalls(nowMs);
                const slots = granted(results);

                // No result is lost: each is a slot or "full".
                expect(
                    results.every(
                        (r) => r && (r.slotMs !== undefined || r.full)
                    )
                ).toBe(true);
                expect(slots.length).toBeGreaterThan(0);
                expect(slots[0]).toBe(nowMs);
                for (let i = 1; i < slots.length; i++) {
                    expect(slots[i] - slots[i - 1]).toBeGreaterThanOrEqual(
                        INTERVAL
                    );
                }
                expect((await callState()).nextCallMs).toBe(
                    slots[slots.length - 1] + INTERVAL
                );
            });

            it('gives every parallel caller a slot on PostgreSQL, in one statement', async () => {
                if (Repository !== RateLimitStateRepositoryPostgres) return;
                const nowMs = Date.now();
                expect(granted(await reserveCalls(nowMs))).toEqual(
                    contiguous(WORKERS * PER_WORKER).map((o) => nowMs + o)
                );
            });

            it('gives no slot before a block', async () => {
                const nowMs = Date.now();
                const until = nowMs + 2_000;
                await repos[0].block(loc, new Date(until));
                const slots = granted(await reserveCalls(nowMs));
                expect(slots.length).toBeGreaterThan(0);
                expect(slots[0]).toBe(until);
            });

            it('writes nothing when the slot is past the horizon', async () => {
                const nowMs = Date.now();
                await repos[0].reserveCallSlot(loc, {
                    nowMs,
                    intervalMs: 10_000,
                    horizonMs: 60_000,
                });
                const before = (await callState()).nextCallMs;

                const results = await reserveCalls(nowMs, 1_000);

                expect(results.every((r) => r.full === true)).toBe(true);
                expect(results[0].nextAtMs).toBeGreaterThanOrEqual(
                    before - 1_000
                );
                expect((await callState()).nextCallMs).toBe(before);
            });

            it('keeps nextCallMs when entity updates run at the same time', async () => {
                const ModuleRepository = moduleRepositories()[0];
                const moduleRepo = new ModuleRepository();
                moduleRepo.prisma = clients[0];
                const nowMs = Date.now();

                const [results] = await Promise.all([
                    reserveCalls(nowMs),
                    Promise.all(
                        Array.from({ length: 10 }, (_, i) =>
                            moduleRepo.updateEntity(loc.entityId, {
                                [`f${i}`]: i,
                            })
                        )
                    ),
                ]);

                const slots = granted(results);
                const state = await callState();
                expect(state.nextCallMs).toBe(
                    slots[slots.length - 1] + INTERVAL
                );
                const row = await clients[0].entity.findUnique({
                    where: { id: entity.id },
                });
                expect(row.data.f9).toBe(9);
                expect(row.data.other).toBe('kept');
            });

            it('has no call state for an entity that does not exist', async () => {
                expect(
                    await repos[0].reserveCallSlot(
                        { entityId: missingId, scopeKey: SCOPE },
                        {
                            nowMs: Date.now(),
                            intervalMs: INTERVAL,
                            horizonMs: 1_000,
                        }
                    )
                ).toBeNull();
            });
        });

        it('module repository: an update keeps encrypted Entity fields encrypted', async () => {
            const {
                registerCustomSchema,
                resetCustomSchema,
            } = require('../../../../database/encryption/encryption-schema-registry');
            const {
                createEncryptionExtension,
            } = require('../../../../database/encryption/prisma-encryption-extension');
            const { Cryptor } = require('../../../../encrypt/Cryptor');
            const saved = {
                id: process.env.AES_KEY_ID,
                key: process.env.AES_KEY,
            };
            process.env.AES_KEY_ID = 'db-test-key';
            process.env.AES_KEY = 'db-test-aes-key-32-characters-ok';
            registerCustomSchema({ Entity: { fields: ['data.secret'] } });
            try {
                const [ModuleRepository] = moduleRepositories();
                const moduleRepo = new ModuleRepository();
                moduleRepo.prisma = clients[0].$extends(
                    createEncryptionExtension({
                        cryptor: new Cryptor({ shouldUseAws: false }),
                    })
                );
                const until = new Date(Date.now() + 60_000);
                await repos[0].block(loc, until);

                const updated = await moduleRepo.updateEntity(loc.entityId, {
                    secret: 'plain-value',
                });

                const row = await clients[0].entity.findUnique({
                    where: { id: entity.id },
                });
                expect(typeof row.data.secret).toBe('string');
                expect(row.data.secret).not.toBe('plain-value');
                expect(row.data.other).toBe('kept');
                expect(updated.secret).toBe('plain-value');
                expect(await repos[1].read(loc)).toEqual({
                    blockedUntil: until,
                });
            } finally {
                resetCustomSchema();
                process.env.AES_KEY_ID = saved.id;
                process.env.AES_KEY = saved.key;
                if (saved.id === undefined) delete process.env.AES_KEY_ID;
                if (saved.key === undefined) delete process.env.AES_KEY;
            }
        });

        it('module repository: an update keeps old rows whose whole data field was encrypted', async () => {
            const registry = require('../../../../database/encryption/encryption-schema-registry');
            const {
                createEncryptionExtension,
            } = require('../../../../database/encryption/prisma-encryption-extension');
            const { Cryptor } = require('../../../../encrypt/Cryptor');
            const saved = {
                id: process.env.AES_KEY_ID,
                key: process.env.AES_KEY,
            };
            process.env.AES_KEY_ID = 'db-test-key';
            process.env.AES_KEY = 'db-test-aes-key-32-characters-ok';
            registry.registerCustomSchema({ Entity: { fields: ['data'] } });
            try {
                const encrypted = clients[0].$extends(
                    createEncryptionExtension({
                        cryptor: new Cryptor({ shouldUseAws: false }),
                    })
                );
                const old = await encrypted.entity.create({
                    data: {
                        name: 'dbtest',
                        moduleName: 'acme',
                        data: { other: 'kept' },
                    },
                });
                created.push(old.id);
                const raw = await clients[0].entity.findUnique({
                    where: { id: old.id },
                });
                expect(typeof raw.data).toBe('string');

                // The app opts out: old rows keep their ciphertext.
                registry.registerEncryptionOptOut({ Entity: ['data'] });
                const [ModuleRepository] = moduleRepositories();
                const moduleRepo = new ModuleRepository();
                moduleRepo.prisma = encrypted;
                const oldLoc = { entityId: String(old.id), scopeKey: SCOPE };

                await repos[0].block(oldLoc, new Date(Date.now() + 60_000));
                const updated = await moduleRepo.updateEntity(String(old.id), {
                    foo: 'bar',
                });

                expect(updated).toMatchObject({ other: 'kept', foo: 'bar' });
                const found = await moduleRepo.findEntityById(String(old.id));
                expect(found).toMatchObject({ other: 'kept', foo: 'bar' });
            } finally {
                registry.resetEncryptionOptOut();
                registry.resetCustomSchema();
                process.env.AES_KEY_ID = saved.id;
                process.env.AES_KEY = saved.key;
                if (saved.id === undefined) delete process.env.AES_KEY_ID;
                if (saved.key === undefined) delete process.env.AES_KEY;
            }
        });

        it('module repository: an update never writes the state, and a read never shows it', async () => {
            const [ModuleRepository] = moduleRepositories();
            const moduleRepo = new ModuleRepository();
            moduleRepo.prisma = clients[0];
            const until = new Date(Date.now() + 60_000);
            await repos[0].block(loc, until);

            const updated = await moduleRepo.updateEntity(loc.entityId, {
                other: 'changed',
                added: { nested: true },
                friggRateLimit: { [SCOPE]: { blockedUntil: 1 } },
            });
            const found = await moduleRepo.findEntityById(loc.entityId);

            expect(await repos[1].read(loc)).toEqual({
                blockedUntil: until,
            });
            for (const view of [updated, found]) {
                expect(view).toMatchObject({
                    other: 'changed',
                    added: { nested: true },
                });
                expect(view).not.toHaveProperty('friggRateLimit');
            }
        });

        it('module repository: an undefined value removes the key, and keeps the state', async () => {
            const [ModuleRepository] = moduleRepositories();
            const moduleRepo = new ModuleRepository();
            moduleRepo.prisma = clients[0];
            const until = new Date(Date.now() + 60_000);
            await repos[0].block(loc, until);
            await moduleRepo.updateEntity(loc.entityId, {
                cursor: 'stale',
                kept: 1,
            });

            const updated = await moduleRepo.updateEntity(loc.entityId, {
                cursor: undefined,
                added: 2,
            });
            const found = await moduleRepo.findEntityById(loc.entityId);

            for (const view of [updated, found]) {
                expect(view).toMatchObject({ kept: 1, added: 2 });
                expect(view).not.toHaveProperty('cursor');
            }
            expect(await repos[1].read(loc)).toEqual({ blockedUntil: until });

            // Only undefined values: the keys go, nothing else changes.
            await moduleRepo.updateEntity(loc.entityId, { added: undefined });
            const after = await moduleRepo.findEntityById(loc.entityId);
            expect(after).toMatchObject({ kept: 1 });
            expect(after).not.toHaveProperty('added');
            expect(await repos[1].read(loc)).toEqual({ blockedUntil: until });
        });
    }
);
