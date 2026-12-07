jest.mock('../../../database/prisma', () => ({
    prisma: { entity: { findUnique: jest.fn(), update: jest.fn() } },
}));

const { prisma } = require('../../../database/prisma');
const { ModuleRepository } = require('../module-repository');

// The legacy ModuleRepository is still exported. Like the adapters, it never
// shows the pacer's shared rate-limit state (ADR-049 section 6) and never
// takes it from the caller.

const STATE = {
    'acme:credential:1': { blockedUntil: 9_000, nextCallMs: 7_000 },
};

describe('ModuleRepository (legacy) and the rate-limit state', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        const row = {
            id: 'e1',
            name: 'e',
            credential: null,
            data: { other: 'kept', friggRateLimit: STATE },
        };
        prisma.entity.findUnique.mockResolvedValue(row);
        prisma.entity.update.mockImplementation(async ({ data }) => ({
            ...row,
            ...data,
            data: data.data ?? row.data,
        }));
    });

    it('does not show the state on a read', async () => {
        const entity = await new ModuleRepository().findEntityById('e1');
        expect(entity.other).toBe('kept');
        expect(entity).not.toHaveProperty('friggRateLimit');
    });

    it('keeps the stored state and ignores a state from the caller', async () => {
        const updated = await new ModuleRepository().updateEntity('e1', {
            other: 'changed',
            friggRateLimit: { stale: true },
        });
        const { data } = prisma.entity.update.mock.calls[0][0].data;
        expect(data).toEqual({ other: 'changed', friggRateLimit: STATE });
        expect(updated).not.toHaveProperty('friggRateLimit');
    });
});
