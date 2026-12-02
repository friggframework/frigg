const {
    RateLimitStateRepositoryMemory,
} = require('./rate-limit-state-repository-memory');

/**
 * The shared store for the app's database type. Required lazily, so a
 * requester that never uses shared state never loads Prisma.
 */
function createRateLimitStateRepository({ dbType } = {}) {
    const type = dbType ?? require('../../../../database/config').DB_TYPE;
    switch (type) {
        // PostgreSQL: Prisma runs this upsert as one INSERT ... ON CONFLICT
        // DO UPDATE ... RETURNING, so each caller gets its own ticket.
        case 'postgresql': {
            const {
                RateLimitStateRepositoryPrisma,
            } = require('./rate-limit-state-repository-prisma');
            return new RateLimitStateRepositoryPrisma();
        }
        // MongoDB: Prisma's Mongo upsert is not one command, so it uses the
        // raw findAndModify ($inc, returnNew) of the DocumentDB adapter. It
        // is atomic on MongoDB and on DocumentDB.
        case 'mongodb':
        case 'documentdb': {
            const {
                RateLimitStateRepositoryDocumentDB,
            } = require('./rate-limit-state-repository-documentdb');
            return new RateLimitStateRepositoryDocumentDB();
        }
        default:
            throw new Error(
                `Unsupported database type: ${type}. Supported values: 'mongodb', 'documentdb', 'postgresql'`
            );
    }
}

module.exports = {
    createRateLimitStateRepository,
    RateLimitStateRepositoryMemory,
};
