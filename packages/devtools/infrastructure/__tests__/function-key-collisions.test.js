/**
 * An integration function must never replace a Frigg function when the
 * composer merges the builders' functions into the base definition.
 * An integration named `auth` would otherwise replace the auth router.
 *
 * Validation refuses such a name; these tests also check the composer's own
 * guard, which holds when validation is bypassed.
 */

jest.mock('../domains/shared/resource-discovery', () => ({
    ...jest.requireActual('../domains/shared/resource-discovery'),
    gatherDiscoveredResources: jest.fn().mockResolvedValue({}),
}));
jest.mock('../domains/shared/utilities/prisma-layer-manager', () => ({
    ensurePrismaLayerExists: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../domains/database/migration-engines', () => ({
    ensureMigrationEngines: jest.fn().mockResolvedValue(undefined),
}));

const { composeServerlessDefinition } = require('../infrastructure-composer');
const {
    IntegrationBuilder,
} = require('../domains/integration/integration-builder');
const { ValidationResult } = require('../domains/shared/base-builder');

const app = (name) => ({
    name: 'test-app',
    integrations: [{ Definition: { name } }],
});

describe('function key collisions with Frigg functions', () => {
    let originalSkip;

    beforeEach(() => {
        originalSkip = process.env.FRIGG_SKIP_AWS_DISCOVERY;
        process.env.FRIGG_SKIP_AWS_DISCOVERY = 'true';
        jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
        jest.restoreAllMocks();
        if (originalSkip === undefined) {
            delete process.env.FRIGG_SKIP_AWS_DISCOVERY;
        } else {
            process.env.FRIGG_SKIP_AWS_DISCOVERY = originalSkip;
        }
    });

    it('refuses an integration named auth at validation', async () => {
        await expect(composeServerlessDefinition(app('auth'))).rejects.toThrow(
            'Infrastructure validation failed'
        );
    });

    it('refuses to replace the auth router even when validation passes', async () => {
        jest.spyOn(IntegrationBuilder.prototype, 'validate').mockReturnValue(
            new ValidationResult()
        );
        await expect(composeServerlessDefinition(app('auth'))).rejects.toThrow(
            'Function "auth" is already a Frigg function'
        );
    });

    it('keeps the auth router for an ordinary integration', async () => {
        const definition = await composeServerlessDefinition(app('hubspot'));
        expect(definition.functions.auth.handler).toContain('auth');
        expect(definition.functions.hubspot).toBeDefined();
    });
});
