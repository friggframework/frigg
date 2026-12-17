const { findIntegrationClassForType } = require('../utils/integration-type');
const Boom = require('@hapi/boom');
const {
    mapIntegrationClassToIntegrationDTO,
} = require('../utils/map-integration-dto');

/**
 * Use case for updating a single integration by ID and user.
 * @class UpdateIntegration
 */
class UpdateIntegration {
    /**
     * Creates a new UpdateIntegration instance.
     * @param {Object} params - Configuration parameters.
     * @param {import('../repositories/integration-repository-interface').IntegrationRepositoryInterface} params.integrationRepository - Repository for integration data access
     * @param {Array<import('../integration').Integration>} params.integrationClasses - Array of available integration classes
     * @param {import('../../modules/module-factory').ModuleFactory} params.moduleFactory - Service for module instantiation and management
     */
    constructor({ integrationRepository, integrationClasses, moduleFactory }) {
        this.integrationRepository = integrationRepository;
        this.integrationClasses = integrationClasses;
        this.moduleFactory = moduleFactory;
    }

    /**
     * Executes the integration update process.
     * @async
     * @param {string} integrationId - ID of the integration to update.
     * @param {string} userId - ID of the user requesting the update.
     * @param {Object} config - New configuration object for the integration.
     * @returns {Promise<Object>} The updated integration DTO.
     * @throws {Boom.notFound} When integration is not found or doesn't belong to user.
     * @throws {Error} When integration class is not found.
     */
    async execute(integrationId, userId, config) {
        // 1. Get integration record from repository
        const integrationRecord = await this.integrationRepository
            .findIntegrationById(integrationId)
            .catch((error) => {
                if (error.message?.includes('not found')) return null;
                throw error;
            });

        if (!integrationRecord || integrationRecord.userId !== userId) {
            throw Boom.notFound(
                `Integration with id of ${integrationId} does not exist`
            );
        }

        // 2. Get the correct Integration class by type
        const integrationClass = findIntegrationClassForType(
            this.integrationClasses,
            integrationRecord.config?.type
        );

        if (!integrationClass) {
            throw new Error(
                `No integration class found for type: ${integrationRecord.config?.type}`
            );
        }

        // 3. Load modules based on entity references
        const modules = [];
        for (const entityId of integrationRecord.entitiesIds) {
            const moduleInstance = await this.moduleFactory.getModuleInstance(
                entityId,
                integrationRecord.userId
            );
            modules.push(moduleInstance);
        }

        // 4. Create the Integration domain entity with modules and existing config
        const integrationInstance = new integrationClass({
            id: integrationRecord.id,
            userId: integrationRecord.userId,
            entities: integrationRecord.entitiesIds,
            config: integrationRecord.config,
            status: integrationRecord.status,
            version: integrationRecord.version,
            messages: integrationRecord.messages,
            modules,
        });

        // 5. Complete async initialization and trigger update event
        await integrationInstance.initialize();
        await integrationInstance.send('ON_UPDATE', { config });

        return mapIntegrationClassToIntegrationDTO(integrationInstance);
    }
}

module.exports = { UpdateIntegration };
