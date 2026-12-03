const {
    EncryptedFieldStoreInterface,
    assertIdentifiers,
    getPath,
} = require('./encrypted-field-store-interface');

const JSON_TYPES = new Set(['jsonb', 'json']);
const INTEGER_TYPES = new Set(['integer', 'bigint', 'smallint']);

/**
 * PostgreSQL EncryptedFieldStore. Raw SQL ($queryRawUnsafe /
 * $executeRawUnsafe), which the field-encryption extension does not
 * intercept. Table and column names are the Prisma model and field names
 * (the prisma-postgresql schema maps none of them); identifiers are checked
 * before they are quoted into SQL, values are always bound parameters.
 */
class EncryptedFieldStorePostgres extends EncryptedFieldStoreInterface {
    constructor({ prismaClient } = {}) {
        super();
        this.prisma = prismaClient || require('../prisma').prisma;
        this.columnTypes = new Map();
    }

    async _columns(model) {
        if (!this.columnTypes.has(model)) {
            const rows = await this.prisma.$queryRawUnsafe(
                `SELECT column_name, data_type FROM information_schema.columns
                 WHERE table_schema = current_schema() AND table_name = $1`,
                model
            );
            if (!rows.length) {
                throw new Error(`Table "${model}" not found`);
            }
            this.columnTypes.set(
                model,
                new Map(rows.map((row) => [row.column_name, row.data_type]))
            );
        }
        return this.columnTypes.get(model);
    }

    _id(columns, id) {
        return INTEGER_TYPES.has(columns.get('id')) ? Number(id) : String(id);
    }

    async scan(model, paths, { after = null, limit }) {
        assertIdentifiers(model, paths);
        const columns = await this._columns(model);
        const selected = [...new Set(paths.map((path) => path.split('.')[0]))];
        const missing = selected.find((column) => !columns.has(column));
        if (missing) {
            throw new Error(`Column "${model}"."${missing}" not found`);
        }
        const select = ['id', ...selected].map((c) => `"${c}"`).join(', ');
        const rows =
            after === null || after === undefined
                ? await this.prisma.$queryRawUnsafe(
                      `SELECT ${select} FROM "${model}" ORDER BY "id" LIMIT $1`,
                      limit
                  )
                : await this.prisma.$queryRawUnsafe(
                      `SELECT ${select} FROM "${model}" WHERE "id" > $1 ORDER BY "id" LIMIT $2`,
                      this._id(columns, after),
                      limit
                  );
        return rows.map((row) => ({
            id: row.id,
            values: Object.fromEntries(
                paths.map((path) => [path, getPath(row, path)])
            ),
        }));
    }

    async replaceIfUnchanged(model, id, path, expected, replacement) {
        assertIdentifiers(model, [path]);
        const columns = await this._columns(model);
        const [column, ...nested] = path.split('.');
        const type = columns.get(column);
        if (!type) {
            throw new Error(`Column "${model}"."${column}" not found`);
        }
        const rowId = this._id(columns, id);

        let count;
        if (nested.length) {
            if (type !== 'jsonb') {
                throw new Error(`Column "${model}"."${column}" is not jsonb`);
            }
            count = await this.prisma.$executeRawUnsafe(
                `UPDATE "${model}"
                 SET "${column}" = jsonb_set("${column}", $4::text[], to_jsonb($1::text))
                 WHERE "id" = $2 AND "${column}" #>> $4::text[] = $3`,
                replacement,
                rowId,
                expected,
                nested
            );
        } else if (JSON_TYPES.has(type)) {
            count = await this.prisma.$executeRawUnsafe(
                `UPDATE "${model}" SET "${column}" = to_jsonb($1::text)
                 WHERE "id" = $2 AND "${column}" #>> '{}' = $3`,
                replacement,
                rowId,
                expected
            );
        } else {
            count = await this.prisma.$executeRawUnsafe(
                `UPDATE "${model}" SET "${column}" = $1
                 WHERE "id" = $2 AND "${column}" = $3`,
                replacement,
                rowId,
                expected
            );
        }
        return count === 1;
    }
}

module.exports = { EncryptedFieldStorePostgres };
