class FindIntegrationContextByExternalEntityIdUseCase {
    constructor({
        integrationRepository,
        moduleRepository,
        loadIntegrationContextUseCase,
    } = {}) {
        if (!integrationRepository) {
            throw new Error('integrationRepository is required');
        }
        if (!moduleRepository) {
            throw new Error('moduleRepository is required');
        }
        if (!loadIntegrationContextUseCase) {
            throw new Error('loadIntegrationContextUseCase is required');
        }

        this.integrationRepository = integrationRepository;
        this.moduleRepository = moduleRepository;
        this.loadIntegrationContextUseCase = loadIntegrationContextUseCase;
    }

    async execute({ externalId, type, acceptedTypes }) {
        if (!externalId) {
            const error = new Error('externalId is required');
            error.code = 'EXTERNAL_ID_REQUIRED';
            throw error;
        }

        if (!type) {
            const error = new Error('type is required');
            error.code = 'TYPE_REQUIRED';
            throw error;
        }

        const entity = await this.moduleRepository.findEntity({
            externalId,
        });

        if (!entity) {
            const error = new Error(
                `Entity not found for externalId: ${externalId}`
            );
            error.code = 'ENTITY_NOT_FOUND';
            throw error;
        }

        const integrations =
            await this.integrationRepository.findIntegrationsByEntityId(
                entity.id
            );

        // acceptedTypes lists every config.type of one integration class
        // (Definition.name and its advertised option type). Build it with
        // getAcceptedIntegrationTypes(MyIntegration, appIntegrationClasses) so
        // a type owned by another class is left out. Without it, only an exact
        // match on type counts.
        const types = new Set([type, ...(acceptedTypes ?? [])]);
        const integrationRecord = integrations?.find((i) =>
            types.has(i.config?.type)
        );

        if (!integrationRecord) {
            const error = new Error(
                `Integration of type '${type}' not found for entity: ${entity.id}`
            );
            error.code = 'INTEGRATION_NOT_FOUND';
            throw error;
        }

        const context = await this.loadIntegrationContextUseCase.execute({
            integrationRecord,
        });

        return {
            context,
            entity,
            record: integrationRecord,
        };
    }
}

module.exports = { FindIntegrationContextByExternalEntityIdUseCase };
