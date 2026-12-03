jest.mock('../../../database/prisma', () => ({
    prisma: { $runCommandRaw: jest.fn() },
}));
jest.mock('../../../database/documentdb-encryption-service');

const { ObjectId } = require('bson');
const { prisma } = require('../../../database/prisma');
const {
    ModuleRepositoryDocumentDB,
} = require('../module-repository-documentdb');
const { dataSetPaths, entityDataFields } = require('../entity-data');

// Entity.data also holds the pacer's shared rate-limit state
// (`friggRateLimit`, ADR-049 section 6). Entity reads and updates must never
// show it or write it back. The PostgreSQL and Prisma-Mongo repositories are
// tested against real databases in rate-limit-state-repository.db.test.js.

const STATE = {
    'acme:credential:1': { blockedUntil: 9_000, nextSlotMs: 7_000 },
};

describe('entityDataFields', () => {
    it('leaves out the rate-limit state', () => {
        expect(entityDataFields({ a: 1, friggRateLimit: STATE })).toEqual({
            a: 1,
        });
    });

    it('returns the data unchanged when there is no state', () => {
        const data = { a: 1 };
        expect(entityDataFields(data)).toBe(data);
    });

    it.each([null, undefined, 'x', [1]])('gives {} for %p', (data) => {
        expect(entityDataFields(data)).toEqual({});
    });
});

describe('dataSetPaths', () => {
    it('gives one data.<key> path for each field, as JSON', () => {
        const at = new Date('2026-12-03T00:00:00.000Z');
        expect(dataSetPaths({ a: 1, b: { c: at } })).toEqual({
            'data.a': 1,
            'data.b': { c: '2026-12-03T00:00:00.000Z' },
        });
    });

    it.each(['a.b', '$set', ''])('gives null for the key %p', (key) => {
        expect(dataSetPaths({ [key]: 1 })).toBeNull();
    });
});

describe('ModuleRepositoryDocumentDB updateEntity and the rate-limit state', () => {
    const id = new ObjectId();
    let repository;
    let stored;

    beforeEach(() => {
        jest.clearAllMocks();
        stored = {
            _id: id,
            name: 'e',
            data: { other: 'kept', friggRateLimit: STATE },
        };
        prisma.$runCommandRaw.mockImplementation(async (command) => {
            if (command.find) return { cursor: { firstBatch: [stored] } };
            return { ok: 1, n: 1, nModified: 1 };
        });
        repository = new ModuleRepositoryDocumentDB();
    });

    const updateCommand = () =>
        prisma.$runCommandRaw.mock.calls
            .map(([command]) => command)
            .find((command) => command.update === 'Entity');

    it('sets each field by path, so the state is never written', async () => {
        await repository.updateEntity(id.toHexString(), {
            other: 'changed',
            friggRateLimit: { stale: true },
        });
        const { $set } = updateCommand().updates[0].u;
        expect($set).toEqual({ 'data.other': 'changed' });
    });

    it('keeps the state as read when a key cannot be a path', async () => {
        await repository.updateEntity(id.toHexString(), { 'a.b': 1 });
        const { $set } = updateCommand().updates[0].u;
        expect($set.data).toEqual({
            other: 'kept',
            'a.b': 1,
            friggRateLimit: STATE,
        });
    });

    it('does not show the state on a read', async () => {
        const entity = await repository.findEntityById(id.toHexString());
        expect(entity.other).toBe('kept');
        expect(entity).not.toHaveProperty('friggRateLimit');
    });
});
