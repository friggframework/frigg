const { validateAppDefinition } = require('../index');

const withRoutePath = (path) => ({
    integrations: [],
    coreExtensions: [{ name: 'db-credentials', routes: { path } }],
});

describe('app definition: core extension route paths', () => {
    test.each(['/admin/oauth-credentials', '/admin/oauth/credentials', '/admin/audit_log-v2'])(
        'accepts %s',
        (path) => {
            expect(validateAppDefinition(withRoutePath(path)).valid).toBe(true);
        }
    );

    test.each([
        '/api/admin/oauth-credentials',
        '/oauth-credentials',
        '/admin',
        '/admin/',
        '/admin/scripts',
        '/admin/db-migrate/status',
        '/admin/queue',
    ])('rejects %s (admin routes live under /admin, reserved segments excluded)', (path) => {
        expect(validateAppDefinition(withRoutePath(path)).valid).toBe(false);
    });
});

describe('app definition: appDefinition.extensions (ADR-017) beside coreExtensions', () => {
    test("accepts ADR-017's keyed extensions object", () => {
        const def = {
            integrations: [],
            extensions: { alerting: { extension: { name: 'pagerduty' }, config: { serviceKey: 'x' } } },
        };
        expect(validateAppDefinition(def).valid).toBe(true);
    });

    test('rejects the old array shape at extensions (it moved to coreExtensions)', () => {
        const def = { integrations: [], extensions: [{ name: 'db-credentials' }] };
        expect(validateAppDefinition(def).valid).toBe(false);
    });

    test('rejects a binding without an extension', () => {
        const def = { integrations: [], extensions: { alerting: { config: {} } } };
        expect(validateAppDefinition(def).valid).toBe(false);
    });
});

describe('app definition: core extension schemas and migrations', () => {
    const withExtension = (ext) => ({
        integrations: [],
        coreExtensions: [{ name: 'db-credentials', ...ext }],
    });

    test.each([
        ['one schema for every database', { schema: '/x/schema.prisma' }],
        ['a schema per database', { schema: { postgresql: '/x/pg.prisma', mongodb: '/x/mongo.prisma' } }],
        ['a schema for one database only', { schema: { postgresql: '/x/pg.prisma' } }],
        ['the shipped db-credentials extension', require('../../extensions/db-credentials')],
        ['a migrations directory', { schema: { postgresql: '/x/pg.prisma' }, migrations: '/x/migrations' }],
    ])('accepts %s', (_label, ext) => {
        expect(validateAppDefinition(withExtension(ext)).valid).toBe(true);
    });

    test.each([
        ['a schema that is not a .prisma file', { schema: '/x/schema.sql' }],
        ['an unknown database type', { schema: { mysql: '/x/schema.prisma' } }],
        ['a per-database path that is not .prisma', { schema: { postgresql: '/x/pg.sql' } }],
        ['an empty per-database object', { schema: {} }],
        ['migrations that are not a path', { migrations: 42 }],
    ])('rejects %s', (_label, ext) => {
        expect(validateAppDefinition(withExtension(ext)).valid).toBe(false);
    });
});
