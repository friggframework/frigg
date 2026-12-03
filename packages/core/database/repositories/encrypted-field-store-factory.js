const {
    EncryptedFieldStorePostgres,
} = require('./encrypted-field-store-postgres');
const { EncryptedFieldStoreMongo } = require('./encrypted-field-store-mongo');
const config = require('../config');

function createEncryptedFieldStore({ prismaClient } = {}) {
    const dbType = config.DB_TYPE;

    switch (dbType) {
        case 'postgresql':
            return new EncryptedFieldStorePostgres({ prismaClient });
        case 'mongodb':
        case 'documentdb':
            return new EncryptedFieldStoreMongo({ prismaClient });
        default:
            throw new Error(
                `Unsupported database type: ${dbType}. Supported values: 'mongodb', 'documentdb', 'postgresql'`
            );
    }
}

module.exports = {
    createEncryptedFieldStore,
    EncryptedFieldStorePostgres,
    EncryptedFieldStoreMongo,
};
