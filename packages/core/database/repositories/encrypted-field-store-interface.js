/**
 * Port: raw access to the stored (encrypted) values of encrypted fields.
 *
 * Unlike the model repositories, an EncryptedFieldStore reads and writes the
 * ciphertext as stored, around the field-encryption extension. Only the
 * re-encryption use case uses it.
 *
 * Field paths are the ones of the encryption schema registry: 'hashword',
 * 'mapping', 'data.access_token'.
 */
class EncryptedFieldStoreInterface {
    /**
     * One page of rows of a model, in id order.
     *
     * @param {string} model Prisma model name (table / collection)
     * @param {string[]} paths encrypted field paths
     * @param {{ after: string|number|null, limit: number }} page
     * @returns {Promise<Array<{ id: string|number, values: Object<string, *> }>>}
     *   `values` maps each path to the stored value (undefined when absent)
     */
    async scan(model, paths, page) {
        throw new Error('Method scan must be implemented by subclass');
    }

    /**
     * Set the value at `path` to `replacement`, only if it still is `expected`.
     *
     * @returns {Promise<boolean>} false when the row is gone or the value changed
     */
    async replaceIfUnchanged(model, id, path, expected, replacement) {
        throw new Error(
            'Method replaceIfUnchanged must be implemented by subclass'
        );
    }
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Model names and path segments become SQL identifiers / Mongo keys. */
function assertIdentifiers(model, paths) {
    const names = [model, ...paths.flatMap((path) => path.split('.'))];
    const invalid = names.find((name) => !IDENTIFIER.test(name));
    if (invalid !== undefined) {
        throw new Error(
            `Invalid model or field name: ${JSON.stringify(invalid)}`
        );
    }
}

const getPath = (document, path) =>
    path.split('.').reduce((value, key) => value?.[key], document);

module.exports = { EncryptedFieldStoreInterface, assertIdentifiers, getPath };
