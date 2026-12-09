const {
    RateLimitStateRepositoryMemory,
} = require('./rate-limit-state-repository-memory');

/** Adapters load lazily, so Prisma loads only when shared state is used. */
function createRateLimitStateRepository({ dbType } = {}) {
    const type = dbType ?? require('../../database/config').DB_TYPE;
    switch (type) {
        case 'postgresql': {
            const {
                RateLimitStateRepositoryPostgres,
            } = require('./rate-limit-state-repository-postgres');
            return new RateLimitStateRepositoryPostgres();
        }
        case 'mongodb':
        case 'documentdb': {
            const {
                RateLimitStateRepositoryMongo,
            } = require('./rate-limit-state-repository-mongo');
            return new RateLimitStateRepositoryMongo();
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
