/**
 * @friggframework/extension-db-credentials
 *
 * Frigg extension that stores OAuth app credentials (client_id, client_secret)
 * in the database, managed via an admin API.
 *
 * Usage in your app definition:
 *
 *   const dbCredentials = require('@friggframework/extension-db-credentials');
 *
 *   const appDefinition = {
 *       name: 'my-app',
 *       integrations: [...],
 *       coreExtensions: [dbCredentials],
 *   };
 *
 * What it provides:
 * - A Prisma model `OAuthAppCredential` for storing client_id/client_secret per module
 * - A bootstrap hook that replaces static `definition.env` with DB-backed lookups
 * - Admin API routes at `/admin/oauth-credentials` for CRUD operations
 * - Encryption for the `clientSecret` field via Frigg's field-level encryption
 */

const path = require('path');
const bootstrap = require('./bootstrap');
const createRouter = require('./routes');

module.exports = {
    name: 'db-credentials',

    // One model per database: the MongoDB one uses ObjectId ids, which do not
    // compile for PostgreSQL. The composer picks the one for each database the
    // app uses.
    schema: {
        mongodb: path.join(__dirname, 'prisma', 'schema.prisma'),
        postgresql: path.join(__dirname, 'prisma', 'postgresql', 'schema.prisma'),
    },

    // PostgreSQL creates tables only from migrations; the build copies these
    // beside core's so `prisma migrate deploy` creates OAuthAppCredential.
    migrations: path.join(__dirname, 'prisma', 'migrations'),

    encryption: {
        OAuthAppCredential: {
            fields: ['clientSecret'],
        },
    },

    routes: {
        path: '/admin/oauth-credentials',
        handler: createRouter,
    },

    bootstrap,
};
