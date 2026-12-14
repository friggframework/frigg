const dbCredentials = require('../index');

describe('@friggframework/extension-db-credentials', () => {
    it('should export a valid extension definition', () => {
        expect(dbCredentials.name).toBe('db-credentials');
        expect(dbCredentials.schema.mongodb).toMatch(/\.prisma$/);
        expect(dbCredentials.schema.postgresql).toMatch(/\.prisma$/);
        expect(dbCredentials.encryption).toBeDefined();
        expect(dbCredentials.encryption.OAuthAppCredential.fields).toContain('clientSecret');
        expect(dbCredentials.routes.path).toBe('/admin/oauth-credentials');
        expect(typeof dbCredentials.routes.handler).toBe('function');
        expect(typeof dbCredentials.bootstrap).toBe('function');
    });

    it('should have a schema for each database, each pointing to an existing file', () => {
        const fs = require('fs');
        expect(fs.existsSync(dbCredentials.schema.mongodb)).toBe(true);
        expect(fs.existsSync(dbCredentials.schema.postgresql)).toBe(true);
    });

    it('keeps MongoDB-only syntax out of the PostgreSQL model', () => {
        const fs = require('fs');
        const pg = fs.readFileSync(dbCredentials.schema.postgresql, 'utf-8');
        expect(pg).toMatch(/model OAuthAppCredential/);
        expect(pg).not.toMatch(/@db\.ObjectId|auto\(\)|@map\("_id"\)/);
    });

    it('ships the PostgreSQL migration that creates the table', () => {
        const fs = require('fs');
        const path = require('path');
        const dirs = fs.readdirSync(dbCredentials.migrations);
        expect(dirs.length).toBeGreaterThan(0);
        const sql = dirs
            .map((d) => fs.readFileSync(path.join(dbCredentials.migrations, d, 'migration.sql'), 'utf-8'))
            .join('\n');
        expect(sql).toMatch(/CREATE TABLE "OAuthAppCredential"/);
    });

    it('should be usable directly in appDefinition.coreExtensions', () => {
        // Verify it matches the ExtensionDefinition shape
        const ext = dbCredentials;

        expect(ext).toEqual(
            expect.objectContaining({
                name: expect.any(String),
                schema: expect.objectContaining({
                    mongodb: expect.any(String),
                    postgresql: expect.any(String),
                }),
                migrations: expect.any(String),
                encryption: expect.any(Object),
                routes: expect.objectContaining({
                    path: expect.any(String),
                    handler: expect.any(Function),
                }),
                bootstrap: expect.any(Function),
            })
        );
    });
});
