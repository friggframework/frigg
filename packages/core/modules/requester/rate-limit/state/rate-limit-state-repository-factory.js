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
        case 'mongodb':
        case 'postgresql': {
            const {
                RateLimitStateRepositoryPrisma,
            } = require('./rate-limit-state-repository-prisma');
            return new RateLimitStateRepositoryPrisma();
        }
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
