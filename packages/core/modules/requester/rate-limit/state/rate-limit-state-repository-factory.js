const {
    RateLimitStateRepositoryMemory,
} = require('./rate-limit-state-repository-memory');

/**
 * The shared store for the app's database type. Required lazily, so a
 * requester that never uses shared state never loads Prisma.
 *
 * Returns null when the app encrypts the whole Entity `data` field: the
 * column then holds ciphertext, and pacing stays in process. When it encrypts
 * another Entity field, the store has no call slots.
 */
function createRateLimitStateRepository({ dbType } = {}) {
    const {
        canMergeEntityDataRaw,
        entityDataHoldsRateLimitState,
    } = require('../../../repositories/entity-data');
    if (!entityDataHoldsRateLimitState()) return null;
    // Call slots are written about once per call. With any Entity field
    // encrypted, updateEntity writes `data` back as it read it, which would
    // move a call slot back: such apps keep the block and retry slots only.
    const callSlots = canMergeEntityDataRaw();
    const type = dbType ?? require('../../../../database/config').DB_TYPE;
    switch (type) {
        case 'postgresql': {
            const {
                RateLimitStateRepositoryPostgres,
            } = require('./rate-limit-state-repository-postgres');
            return new RateLimitStateRepositoryPostgres({ callSlots });
        }
        case 'mongodb':
        case 'documentdb': {
            const {
                RateLimitStateRepositoryMongo,
            } = require('./rate-limit-state-repository-mongo');
            return new RateLimitStateRepositoryMongo({ callSlots });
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
