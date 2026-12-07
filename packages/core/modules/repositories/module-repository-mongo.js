const { prisma } = require('../../database/prisma');
const {
    canMergeEntityDataRaw,
    dataUpdatePaths,
    entityDataFields,
    RATE_LIMIT_STATE_FIELD,
} = require('./entity-data');
const { ModuleRepositoryInterface } = require('./module-repository-interface');

/**
 * MongoDB Module Repository Adapter
 * Handles Entity model operations for external service entities with MongoDB
 *
 * MongoDB-specific characteristics:
 * - Uses String IDs (ObjectId)
 * - No ID conversion needed (IDs are already strings)
 *
 * Prisma Migration Notes:
 * - Mongoose discriminator (__t) → moduleName field (module type: salesforce, hubspot, etc.)
 */
class ModuleRepositoryMongo extends ModuleRepositoryInterface {
    constructor() {
        super();
        this.prisma = prisma;
    }

    /**
     * Convert any value to string (handles null/undefined)
     * @private
     * @param {*} value - Value to convert
     * @returns {string|null|undefined} String value or null/undefined
     */
    _toString(value) {
        if (value === null || value === undefined) return value;
        return String(value);
    }

    /**
     * Fetch credential by ID separately to ensure encryption extension processes it
     * This fixes the bug where credentials fetched via include bypass decryption
     * @private
     * @param {string|null|undefined} credentialId - Credential ID
     * @returns {Promise<Object|null>} Decrypted credential or null
     */
    async _fetchCredential(credentialId) {
        if (!credentialId) return null;

        const credential = await this.prisma.credential.findUnique({
            where: { id: credentialId },
        });

        return credential;
    }

    /**
     * Fetch multiple credentials in bulk separately to ensure decryption
     * More efficient than fetching one-by-one for arrays of entities
     * @private
     * @param {Array<string>} credentialIds - Array of credential IDs
     * @returns {Promise<Map<string, Object>>} Map of credentialId -> credential object
     */
    async _fetchCredentialsBulk(credentialIds) {
        if (!credentialIds || credentialIds.length === 0) {
            return new Map();
        }

        const validIds = credentialIds.filter(id => id !== null && id !== undefined);

        if (validIds.length === 0) {
            return new Map();
        }

        const credentials = await this.prisma.credential.findMany({
            where: { id: { in: validIds } },
        });

        const credentialMap = new Map();
        for (const credential of credentials) {
            credentialMap.set(credential.id, credential);
        }

        return credentialMap;
    }

    /**
     * Find entity by ID with credential
     * Replaces: Entity.findById(entityId).populate('credential')
     *
     * @param {string} entityId - Entity ID
     * @returns {Promise<Object>} Entity object with string IDs
     * @throws {Error} If entity not found
     */
    async findEntityById(entityId) {
        const entity = await this.prisma.entity.findUnique({
            where: { id: entityId },
        });

        if (!entity) {
            throw new Error(`Entity ${entityId} not found`);
        }

        const credential = await this._fetchCredential(entity.credentialId);

        return {
            id: entity.id,
            credential,
            userId: entity.userId,
            name: entity.name,
            externalId: entity.externalId,
            moduleName: entity.moduleName,
            ...entityDataFields(entity.data),
        };
    }

    /**
     * Find all entities for a user
     * Replaces: Entity.find({ user: userId }).populate('credential')
     *
     * @param {string} userId - User ID
     * @returns {Promise<Array>} Array of entity objects with string IDs
     */
    async findEntitiesByUserId(userId) {
        const entities = await this.prisma.entity.findMany({
            where: { userId },
        });

        const credentialIds = entities.map(e => e.credentialId).filter(Boolean);
        const credentialMap = await this._fetchCredentialsBulk(credentialIds);

        return entities.map((e) => ({
            id: e.id,
            credential: credentialMap.get(e.credentialId) || null,
            userId: e.userId,
            name: e.name,
            externalId: e.externalId,
            moduleName: e.moduleName,
            ...entityDataFields(e.data),
        }));
    }

    /**
     * Find entities by array of IDs
     * Replaces: Entity.find({ _id: { $in: entitiesIds } }).populate('credential')
     *
     * @param {Array<string>} entitiesIds - Array of entity IDs
     * @returns {Promise<Array>} Array of entity objects with string IDs
     */
    async findEntitiesByIds(entitiesIds) {
        const entities = await this.prisma.entity.findMany({
            where: { id: { in: entitiesIds } },
        });

        const credentialIds = entities.map(e => e.credentialId).filter(Boolean);
        const credentialMap = await this._fetchCredentialsBulk(credentialIds);

        return entities.map((e) => ({
            id: e.id,
            credential: credentialMap.get(e.credentialId) || null,
            userId: e.userId,
            name: e.name,
            externalId: e.externalId,
            moduleName: e.moduleName,
            ...entityDataFields(e.data),
        }));
    }

    /**
     * Find entities by user ID and module name
     * Replaces: Entity.find({ user: userId, moduleName: moduleName }).populate('credential')
     *
     * @param {string} userId - User ID
     * @param {string} moduleName - Module name
     * @returns {Promise<Array>} Array of entity objects with string IDs
     */
    async findEntitiesByUserIdAndModuleName(userId, moduleName) {
        const entities = await this.prisma.entity.findMany({
            where: {
                userId,
                moduleName,
            },
        });

        const credentialIds = entities.map(e => e.credentialId).filter(Boolean);
        const credentialMap = await this._fetchCredentialsBulk(credentialIds);

        return entities.map((e) => ({
            id: e.id,
            credential: credentialMap.get(e.credentialId) || null,
            userId: e.userId,
            name: e.name,
            externalId: e.externalId,
            moduleName: e.moduleName,
            ...entityDataFields(e.data),
        }));
    }

    /**
     * Remove credential reference from entity
     * Replaces: Entity.updateOne({ _id: entityId }, { $unset: { credential: "" } })
     *
     * @param {string} entityId - Entity ID
     * @returns {Promise<boolean>} Success indicator
     */
    async unsetCredential(entityId) {
        await this.prisma.entity.update({
            where: { id: entityId },
            data: { credentialId: null },
        });

        return true;
    }

    /**
     * Find entity by filter criteria
     * Replaces: Entity.findOne(filter).populate('credential')
     *
     * @param {Object} filter - Filter criteria
     * @returns {Promise<Object|null>} Entity object with string IDs or null
     */
    async findEntity(filter) {
        const where = this._convertFilterToWhere(filter);
        const entity = await this.prisma.entity.findFirst({
            where,
        });

        if (!entity) {
            return null;
        }

        const credential = await this._fetchCredential(entity.credentialId);

        return {
            id: entity.id,
            credential,
            userId: entity.userId,
            name: entity.name,
            externalId: entity.externalId,
            moduleName: entity.moduleName,
            ...entityDataFields(entity.data),
        };
    }

    /**
     * Find all entities matching a filter.
     *
     * @param {Object} filter - Filter criteria
     * @returns {Promise<Array>} Array of entity objects with string IDs (empty if no match)
     */
    async findEntities(filter) {
        const where = this._convertFilterToWhere(filter);
        const entities = await this.prisma.entity.findMany({
            where,
        });

        const credentialIds = entities
            .map((e) => e.credentialId)
            .filter(Boolean);
        const credentialMap = await this._fetchCredentialsBulk(credentialIds);

        return entities.map((e) => ({
            id: e.id,
            credential: credentialMap.get(e.credentialId) || null,
            userId: e.userId,
            name: e.name,
            externalId: e.externalId,
            moduleName: e.moduleName,
            ...entityDataFields(e.data),
        }));
    }

    /**
     * Create a new entity
     * Replaces: Entity.create(entityData)
     *
     * @param {Object} entityData - Entity data
     * @returns {Promise<Object>} Created entity object with string IDs
     */
    async createEntity(entityData) {
        const {
            user,
            userId,
            credential,
            credentialId,
            name,
            moduleName,
            externalId,
            ...dynamicData
        } = entityData;

        const data = {
            userId: userId || user,
            credentialId: credentialId || credential,
            name,
            moduleName,
            externalId,
            data: entityDataFields(dynamicData),
        };

        const entity = await this.prisma.entity.create({
            data,
        });

        const credentialObj = await this._fetchCredential(entity.credentialId);

        return {
            id: entity.id,
            credential: credentialObj,
            userId: entity.userId,
            name: entity.name,
            externalId: entity.externalId,
            moduleName: entity.moduleName,
            ...entityDataFields(entity.data),
        };
    }

    /**
     * Update an entity by ID
     * Replaces: Entity.findByIdAndUpdate(entityId, updates, { new: true })
     *
     * @param {string} entityId - Entity ID to update
     * @param {Object} updates - Fields to update
     * @returns {Promise<Object|null>} Updated entity object with string IDs or null if not found
     */
    async updateEntity(entityId, updates) {
        const existing = await this.prisma.entity.findUnique({
            where: { id: entityId },
        });

        if (!existing) {
            return null;
        }

        const {
            user,
            userId,
            credential,
            credentialId,
            name,
            moduleName,
            externalId,
            ...dynamicData
        } = updates;

        const schemaUpdates = {};
        if (user !== undefined || userId !== undefined) {
            schemaUpdates.userId = userId || user;
        }
        if (credential !== undefined || credentialId !== undefined) {
            schemaUpdates.credentialId = credentialId || credential;
        }
        if (name !== undefined) schemaUpdates.name = name;
        if (moduleName !== undefined) schemaUpdates.moduleName = moduleName;
        if (externalId !== undefined) schemaUpdates.externalId = externalId;

        // A shallow merge with one `$set` path for each field (an undefined
        // value `$unset`s its key): the rate-limit state that the pacer
        // writes in the same document is never written back. A key that cannot be a path segment, or an app that encrypts
        // an Entity field (a raw command skips encryption), falls back to a
        // whole `data` write through the Prisma model, which keeps the state
        // as it was read.
        const fields = entityDataFields(dynamicData);
        if (Object.keys(fields).length > 0) {
            const paths =
                existing.data &&
                typeof existing.data === 'object' &&
                canMergeEntityDataRaw()
                    ? dataUpdatePaths(fields)
                    : null;
            if (paths) {
                const result = await this.prisma.$runCommandRaw({
                    update: 'Entity',
                    updates: [
                        { q: { _id: { $oid: entityId } }, u: paths },
                    ],
                });
                const writeError =
                    result?.writeErrors?.[0] || result?.writeConcernError;
                if (writeError || (result && result.ok !== undefined && !result.ok)) {
                    throw new Error(
                        `Entity data update failed: ${
                            writeError?.errmsg || 'command not acknowledged'
                        }`
                    );
                }
            } else {
                const state = existing.data?.[RATE_LIMIT_STATE_FIELD];
                schemaUpdates.data = {
                    ...entityDataFields(existing.data),
                    ...fields,
                    ...(state !== undefined && {
                        [RATE_LIMIT_STATE_FIELD]: state,
                    }),
                };
            }
        }

        try {
            const entity = await this.prisma.entity.update({
                where: { id: entityId },
                data: schemaUpdates,
            });

            const credentialObj = await this._fetchCredential(entity.credentialId);

            return {
                id: entity.id,
                credential: credentialObj,
                userId: entity.userId,
                name: entity.name,
                externalId: entity.externalId,
                moduleName: entity.moduleName,
                ...entityDataFields(entity.data),
            };
        } catch (error) {
            if (error.code === 'P2025') {
                return null;
            }
            throw error;
        }
    }

    /**
     * Delete an entity by ID
     * Replaces: Entity.deleteOne({ _id: entityId })
     *
     * @param {string} entityId - Entity ID to delete
     * @returns {Promise<boolean>} True if deleted successfully
     */
    async deleteEntity(entityId) {
        try {
            await this.prisma.entity.delete({
                where: { id: entityId },
            });
            return true;
        } catch (error) {
            if (error.code === 'P2025') {
                // Record not found
                return false;
            }
            throw error;
        }
    }

    /**
     * Convert Mongoose-style filter to Prisma where clause
     * @private
     * @param {Object} filter - Mongoose filter
     * @returns {Object} Prisma where clause
     */
    _convertFilterToWhere(filter) {
        const where = {};

        // Handle _id field (Mongoose uses _id, Prisma uses id)
        if (filter._id) {
            where.id = filter._id;
        }

        // Handle user field (Mongoose uses user, Prisma uses userId)
        if (filter.user) {
            where.userId = filter.user;
        }

        // Handle credential field (Mongoose uses credential, Prisma uses credentialId)
        if (filter.credential) {
            where.credentialId = filter.credential;
        }

        // Copy other fields directly
        if (filter.id) where.id = filter.id;
        if (filter.userId) where.userId = filter.userId;
        if (filter.credentialId) where.credentialId = filter.credentialId;
        if (filter.name) where.name = filter.name;
        if (filter.moduleName) where.moduleName = filter.moduleName;
        if (filter.externalId) where.externalId = this._toString(filter.externalId);

        return where;
    }
}

module.exports = { ModuleRepositoryMongo };
