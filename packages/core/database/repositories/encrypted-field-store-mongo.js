const {
    EncryptedFieldStoreInterface,
    assertIdentifiers,
    getPath,
} = require('./encrypted-field-store-interface');
const { fromObjectId } = require('../documentdb-utils');

/**
 * MongoDB and DocumentDB EncryptedFieldStore. Raw commands
 * ($runCommandRaw), which the field-encryption extension does not intercept.
 * Only `find` with a range filter, projection, sort and limit, and `update`
 * with `$set`: both are supported by Amazon DocumentDB.
 */
class EncryptedFieldStoreMongo extends EncryptedFieldStoreInterface {
    constructor({ prismaClient } = {}) {
        super();
        this.prisma = prismaClient || require('../prisma').prisma;
    }

    async scan(model, paths, { after = null, limit }) {
        assertIdentifiers(model, paths);
        // Project whole top-level fields: projecting both 'data' and
        // 'data.x' would be a path collision.
        const projection = Object.fromEntries(
            [...new Set(paths.map((path) => path.split('.')[0]))].map(
                (field) => [field, 1]
            )
        );
        const result = await this.prisma.$runCommandRaw({
            find: model,
            filter:
                after === null || after === undefined
                    ? {}
                    : { _id: { $gt: { $oid: String(after) } } },
            projection,
            sort: { _id: 1 },
            limit,
            batchSize: limit,
        });
        const documents = result?.cursor?.firstBatch || [];
        return documents.map((document) => ({
            id: fromObjectId(document._id),
            values: Object.fromEntries(
                paths.map((path) => [path, getPath(document, path)])
            ),
        }));
    }

    async replaceIfUnchanged(model, id, path, expected, replacement) {
        assertIdentifiers(model, [path]);
        const result = await this.prisma.$runCommandRaw({
            update: model,
            updates: [
                {
                    q: { _id: { $oid: String(id) }, [path]: expected },
                    u: { $set: { [path]: replacement } },
                },
            ],
        });
        if (result?.writeErrors?.length) {
            throw new Error(
                `Update of ${model}.${path} failed: ${result.writeErrors[0].errmsg}`
            );
        }
        return result?.n === 1;
    }
}

module.exports = { EncryptedFieldStoreMongo };
