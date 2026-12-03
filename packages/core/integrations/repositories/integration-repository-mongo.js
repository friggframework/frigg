const { prisma } = require('../../database/prisma');
const {
    IntegrationRepositoryInterface,
} = require('./integration-repository-interface');
const { validateConfigPatch } = require('./config-patch-shared');
const {
    messagesOfType,
    sameRateLimitMessage,
} = require('./message-item-shared');

/**
 * MongoDB Integration Repository Adapter
 * Handles integration persistence using Prisma with MongoDB
 *
 * MongoDB-specific characteristics:
 * - Uses scalar fields for relations (userId, entityIds)
 * - IDs are strings with @db.ObjectId
 * - Arrays used for many-to-many relationships
 *
 * Migration from Mongoose:
 * - Constructor injection of Prisma client
 * - populate() → include in Prisma queries
 * - lean: true → No longer needed (Prisma returns plain objects)
 * - toString() conversions → Done automatically by Prisma
 */
class IntegrationRepositoryMongo extends IntegrationRepositoryInterface {
    constructor() {
        super();
        this.prisma = prisma;
    }

    /**
     * Find all integrations for a user
     * Replaces: IntegrationModel.find({ user: userId }).populate('entities')
     *
     * @param {string} userId - User ID (MongoDB ObjectId as string)
     * @returns {Promise<Array>} Array of integration objects
     */
    async findIntegrationsByUserId(userId) {
        const integrations = await this.prisma.integration.findMany({
            where: { userId },
            include: {
                entities: true,
            },
        });

        // Map to domain objects (maintains same API)
        return integrations.map((integration) => ({
            id: integration.id,
            entitiesIds: integration.entities.map((e) => e.id),
            userId: integration.userId,
            config: integration.config,
            version: integration.version,
            status: integration.status,
            messages: integration.messages,
            createdAt: integration.createdAt,
        }));
    }

    /**
     * Find integrations, optionally filtered by config type and/or status.
     *
     * @param {Object} [filter={}]
     * @param {string} [filter.type] - Integration type (config.type)
     * @param {string} [filter.status] - Integration status
     * @returns {Promise<Array>} Array of integration objects (possibly empty)
     */
    async findIntegrations({ type, status } = {}) {
        let where = {};
        if (type) {
            const ids = await this._findIdsByType(type, { status });
            if (ids.length === 0) return [];
            where = { id: { in: ids } };
        } else if (status) {
            where.status = status;
        }

        const integrations = await this.prisma.integration.findMany({
            where,
            include: {
                entities: true,
            },
        });

        return integrations.map((integration) => ({
            id: integration.id,
            entitiesIds: integration.entities.map((e) => e.id),
            userId: integration.userId,
            config: integration.config,
            version: integration.version,
            status: integration.status,
            messages: integration.messages,
            createdAt: integration.createdAt,
        }));
    }

    /**
     * Ids of the integrations whose config.type is `type`. Prisma's MongoDB
     * connector has no JSON path filter (a where on config.type throws), so
     * the filter runs as a raw query and returns the ids only.
     *
     * @param {string} type - Integration type (config.type)
     * @param {Object} [options]
     * @param {string} [options.status] - Integration status
     * @param {number} [options.limit] - Most ids to return
     * @returns {Promise<string[]>}
     * @private
     */
    async _findIdsByType(type, { status, limit } = {}) {
        const filter = { 'config.type': type };
        if (status) filter.status = status;
        const options = { projection: { _id: 1 } };
        if (limit) options.limit = limit;

        const docs = await this.prisma.integration.findRaw({ filter, options });
        return (docs ?? []).map(({ _id }) => String(_id?.$oid ?? _id));
    }

    /**
     * Find every integration in a report-shaped projection.
     *
     * type lives in config.type (a JSON path not portably groupable across
     * DBs); it is left in the row for the caller to bucket.
     *
     * @param {Object} [filter={}]
     * @param {string} [filter.status] - Integration status
     * @param {string} [filter.userId] - Owning user ID (ObjectId as string)
     * @returns {Promise<Array>} Report-shaped integration rows
     */
    async findAllForReport({ status, userId } = {}) {
        const where = {};
        if (status) where.status = status;
        if (userId !== undefined && userId !== null) where.userId = userId;

        const integrations = await this.prisma.integration.findMany({
            where,
            include: { entities: { select: { id: true } } },
        });

        return integrations.map((integration) => ({
            id: integration.id,
            type: integration.config?.type ?? null,
            status: integration.status ?? null,
            userId: integration.userId ?? null,
            version: integration.version ?? null,
            errorCount: Array.isArray(integration.errors)
                ? integration.errors.length
                : 0,
            moduleCount: integration.entities?.length ?? 0,
            createdAt: integration.createdAt ?? null,
            updatedAt: integration.updatedAt ?? null,
        }));
    }

    /**
     * Delete integration by ID
     * Replaces: IntegrationModel.deleteOne({ _id: integrationId })
     *
     * @param {string} integrationId - Integration ID
     * @returns {Promise<Object>} Deletion result
     */
    async deleteIntegrationById(integrationId) {
        await this.prisma.integration.delete({
            where: { id: integrationId },
        });

        // Return Mongoose-compatible result
        return { acknowledged: true, deletedCount: 1 };
    }

    /**
     * Find integration by name
     * Replaces: IntegrationModel.findOne({ 'config.type': name }).populate('entities')
     *
     * @param {string} name - Integration type name
     * @returns {Promise<Object>} Integration object
     */
    async findIntegrationByName(name) {
        const [id] = await this._findIdsByType(name, { limit: 1 });
        const integration = id
            ? await this.prisma.integration.findUnique({
                  where: { id },
                  include: { entities: true },
              })
            : null;

        if (!integration) {
            throw new Error(`Integration with name ${name} not found`);
        }

        return {
            id: integration.id,
            entitiesIds: integration.entities.map((e) => e.id),
            userId: integration.userId,
            config: integration.config,
            version: integration.version,
            status: integration.status,
            messages: integration.messages,
        };
    }

    /**
     * Find integration by ID
     * Replaces: IntegrationModel.findById(id).populate('entities')
     *
     * @param {string} id - Integration ID
     * @returns {Promise<Object>} Integration object
     */
    async findIntegrationById(id) {
        const integration = await this.prisma.integration.findUnique({
            where: { id },
            include: {
                entities: true,
            },
        });

        if (!integration) {
            throw new Error(`Integration with id ${id} not found`);
        }

        return {
            id: integration.id,
            entitiesIds: integration.entities.map((e) => e.id),
            userId: integration.userId,
            config: integration.config,
            version: integration.version,
            status: integration.status,
            messages: integration.messages,
        };
    }

    /**
     * Update integration status
     * Replaces: IntegrationModel.updateOne({ _id: integrationId }, { status })
     *
     * @param {string} integrationId - Integration ID
     * @param {string} status - New status
     * @returns {Promise<boolean>} Success indicator
     */
    async updateIntegrationStatus(integrationId, status) {
        await this.prisma.integration.update({
            where: { id: integrationId },
            data: { status },
        });

        return true; // Mongoose compatibility
    }

    /**
     * Update integration messages
     * Replaces: IntegrationModel.updateOne with $push operator
     *
     * @param {string} integrationId - Integration ID
     * @param {string} messageType - Type of message (errors, warnings, info, logs)
     * @param {Object} item - Message item, stored as it is
     * @param {Object} options
     * @param {number} options.keepLast - How many of the newest items of the type to keep
     * @returns {Promise<boolean>} Success indicator
     */
    async updateIntegrationMessages(
        integrationId,
        messageType,
        item,
        { keepLast }
    ) {
        // Get current integration
        const integration = await this.prisma.integration.findUnique({
            where: { id: integrationId },
        });

        if (!integration) {
            throw new Error(`Integration ${integrationId} not found`);
        }

        // Parse existing messages (JSON field)
        const messageArray = messagesOfType(integration, messageType);

        // Add new message
        messageArray.push(item);

        // Update messages
        await this.prisma.integration.update({
            where: { id: integrationId },
            data: {
                [messageType]: messageArray.slice(-keepLast),
            },
        });

        return true; // Mongoose compatibility
    }

    /**
     * Find the stored messages of one type
     *
     * @param {string} integrationId - Integration ID
     * @param {string} messageType - Type of message (errors, warnings, info, logs)
     * @returns {Promise<Array>} The stored message items of that type, oldest first
     */
    async findIntegrationMessages(integrationId, messageType) {
        const integration = await this.prisma.integration.findUnique({
            where: { id: integrationId },
            select: { [messageType]: true },
        });

        if (!integration) {
            throw new Error(`Integration ${integrationId} not found`);
        }

        return messagesOfType(integration, messageType);
    }

    /**
     * Append a rate-limit message item unless the same limit is stored.
     * One update command, so concurrent workers store one item.
     *
     * @param {string} integrationId - Integration ID
     * @param {string} messageType - Type of message (errors, warnings, info, logs)
     * @param {Object} item - Message item with `code`, `module` and an ISO UTC `retryAt`
     * @param {Object} options
     * @param {string} options.retryAtFrom - ISO UTC start of the window, inclusive
     * @param {string} options.retryAtTo - ISO UTC end of the window, inclusive
     * @param {number} options.keepLast - How many of the newest items of the type to keep
     * @returns {Promise<boolean>} True when it appended the item
     */
    async appendRateLimitMessage(
        integrationId,
        messageType,
        item,
        { retryAtFrom, retryAtTo, keepLast }
    ) {
        const result = await this.prisma.$runCommandRaw({
            update: 'Integration',
            updates: [
                {
                    q: {
                        _id: { $oid: integrationId },
                        $nor: [
                            {
                                [messageType]: sameRateLimitMessage(item, {
                                    retryAtFrom,
                                    retryAtTo,
                                }),
                            },
                        ],
                    },
                    u: {
                        $push: {
                            [messageType]: {
                                $each: [item],
                                $slice: -keepLast,
                            },
                        },
                        $set: {
                            updatedAt: { $date: new Date().toISOString() },
                        },
                    },
                },
            ],
        });
        if (result?.writeErrors?.length) {
            throw new Error(
                `Failed to append rate-limit message: ${result.writeErrors[0].errmsg}`
            );
        }
        return result?.n === 1;
    }

    /**
     * Find all integrations whose entity set includes the given entity ID.
     *
     * @param {string} entityId - Entity ID (MongoDB ObjectId as string)
     * @returns {Promise<Array>} Array of integration objects (possibly empty)
     */
    async findIntegrationsByEntityId(entityId) {
        const integrations = await this.prisma.integration.findMany({
            where: {
                entityIds: { has: entityId },
            },
            include: {
                entities: true,
            },
        });

        return integrations.map((integration) => ({
            id: integration.id,
            entitiesIds: integration.entities.map((e) => e.id),
            userId: integration.userId,
            config: integration.config,
            version: integration.version,
            status: integration.status,
            messages: integration.messages,
        }));
    }

    /**
     * Create a new integration
     * Replaces: IntegrationModel.create({ entities, user, config })
     *
     * MongoDB-specific: Uses scalar fields for relations
     *
     * @param {Array<string>} entities - Array of entity IDs (MongoDB ObjectIds)
     * @param {string} userId - User ID (MongoDB ObjectId)
     * @param {Object} config - Integration configuration
     * @returns {Promise<Object>} Created integration object
     */
    async createIntegration(entities, userId, config) {
        const data = {
            config,
            version: '0.0.0',
            userId: userId,
            entityIds: entities,
        };

        const integration = await this.prisma.integration.create({
            data,
            include: {
                entities: true,
            },
        });

        return {
            id: integration.id,
            entitiesIds: integration.entities.map((e) => e.id),
            userId: integration.userId,
            config: integration.config,
            version: integration.version,
            status: integration.status,
            messages: integration.messages,
        };
    }

    /**
     * Attach entities to an existing integration. Entities already attached
     * are left as they are.
     *
     * @param {string} integrationId - Integration ID
     * @param {Array<string>} entityIds - Entity IDs to attach
     * @returns {Promise<Object|null>} Updated integration, or null when the integration does not exist
     */
    async addEntitiesToIntegration(integrationId, entityIds) {

        try {
            await this.prisma.integration.update({
                where: { id: integrationId },
                data: {
                    entities: {
                        connect: entityIds.map((id) => ({ id })),
                    },
                },
            });
        } catch (error) {
            if (error.code === 'P2025') return null;
            throw error;
        }
        return this.findIntegrationById(integrationId);
    }

    /**
     * Detach entities from an integration. Entities that are not attached
     * are ignored. The entities themselves are not deleted.
     *
     * @param {string} integrationId - Integration ID
     * @param {Array<string>} entityIds - Entity IDs to detach
     * @returns {Promise<Object|null>} Updated integration, or null when the integration does not exist
     */
    async removeEntitiesFromIntegration(integrationId, entityIds) {

        try {
            await this.prisma.integration.update({
                where: { id: integrationId },
                data: {
                    entities: {
                        disconnect: entityIds.map((id) => ({ id })),
                    },
                },
            });
        } catch (error) {
            if (error.code === 'P2025') return null;
            throw error;
        }
        return this.findIntegrationById(integrationId);
    }

    /**
     * Find integration by user ID (returns single integration)
     * Replaces: IntegrationModel.findOne({ user: userId }).populate('entities')
     *
     * @param {string} userId - User ID
     * @returns {Promise<Object|null>} Integration object or null
     */
    async findIntegrationByUserId(userId) {
        const integration = await this.prisma.integration.findFirst({
            where: { userId },
            include: {
                entities: true,
            },
        });

        if (!integration) {
            return null;
        }

        return {
            id: integration.id,
            entitiesIds: integration.entities.map((e) => e.id),
            userId: integration.userId,
            config: integration.config,
            version: integration.version,
            status: integration.status,
            messages: integration.messages,
        };
    }

    /**
     * Update integration configuration
     * Replaces: IntegrationModel.updateOne({ _id: integrationId }, { config })
     *
     * @param {string} integrationId - Integration ID (MongoDB ObjectId as string)
     * @param {Object} config - Updated configuration object
     * @returns {Promise<Object>} Updated integration object
     */
    async updateIntegrationConfig(integrationId, config) {
        if (config === null || config === undefined) {
            throw new Error('Config parameter is required');
        }

        const integration = await this.prisma.integration.update({
            where: { id: integrationId },
            data: { config },
            include: {
                entities: true,
            },
        });

        return {
            id: integration.id,
            entitiesIds: integration.entities.map((e) => e.id),
            userId: integration.userId,
            config: integration.config,
            version: integration.version,
            status: integration.status,
            messages: integration.messages,
        };
    }

    /**
     * Atomically merge a patch into the existing config via findAndModify,
     * so the write and the post-write read happen in one server-side round
     * trip with no JS-side read-modify-write to race on. entityIds is a
     * scalar array directly on the Integration document in Mongo, so the
     * raw document already carries everything needed to shape the return
     * value — no follow-up findUnique.
     *
     * @param {string} integrationId - Integration ID
     * @param {Object} patch - Keys to merge into the existing config
     * @returns {Promise<Object>} Updated integration object
     */
    async patchIntegrationConfig(integrationId, patch) {
        validateConfigPatch(patch);

        const $set = {};
        for (const [key, value] of Object.entries(patch)) {
            $set[`config.${key}`] = value;
        }
        $set.updatedAt = { $date: new Date().toISOString() };

        const result = await this.prisma.$runCommandRaw({
            findAndModify: 'Integration',
            query: { _id: { $oid: integrationId } },
            update: { $set },
            new: true,
        });

        const doc = result && result.value;
        if (!doc) {
            throw new Error(`Integration with id ${integrationId} not found`);
        }

        return {
            id: doc._id.$oid ?? doc._id,
            entitiesIds: (doc.entityIds || []).map(
                (entityId) => entityId.$oid ?? entityId
            ),
            userId: doc.userId?.$oid ?? doc.userId ?? null,
            config: doc.config,
            version: doc.version,
            status: doc.status,
            messages: doc.messages,
        };
    }
}

module.exports = { IntegrationRepositoryMongo };
