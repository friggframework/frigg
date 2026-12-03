const {
    RateLimitStateRepositoryMemory,
} = require('./rate-limit-state-repository-memory');

/**
 * The shared store for the app's database type. Required lazily, so a
 * requester that never uses shared state never loads Prisma.
 *
 * Returns null when the app encrypts the whole Entity `data` field: the
 * column then holds ciphertext, and pacing stays in process.
 */
function createRateLimitStateRepository({ dbType } = {}) {
    const {
        entityDataHoldsRateLimitState,
    } = require('../../../repositories/entity-data');
    if (!entityDataHoldsRateLimitState()) return null;
    const type = dbType ?? require('../../../../database/config').DB_TYPE;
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
