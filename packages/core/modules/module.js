const { Delegate } = require('../core');
const _ = require('lodash');
const { getLogger } = require('../logs');
const { ModuleConstants } = require('./ModuleConstants');
const {
    createCredentialRepository,
} = require('../credential/repositories/credential-repository-factory');
const {
    createModuleRepository,
} = require('./repositories/module-repository-factory');

class Module extends Delegate {
    /**
     *
     * @param {Object} params
     * @param {Object} params.definition The definition of the Api Module
     * @param {string} params.userId The user id
     * @param {Object} params.entity The entity record from the database
     * @param {string} [params.state] Optional OAuth state value forwarded to the API client (round-trips through the OAuth provider).
     */
    constructor({ definition, userId = null, entity: entityObj = null, state = null }) {
        super({ definition, userId, entity: entityObj });

        this.validateDefinition(definition);

        this.userId = userId;
        this.entity = entityObj;
        this.credential = entityObj?.credential;
        this.definition = definition;
        this.name = this.definition.moduleName;
        this.logger = getLogger(`module.${this.name ?? 'unknown'}`).child(() => ({
            entityId: this.entity?.id,
            credentialId:
                this.credential?.id ??
                (typeof this.credential === 'string'
                    ? this.credential
                    : undefined),
        }));
        this.modelName = this.definition.modelName;
        this.apiClass = this.definition.API;

        this.credentialRepository = createCredentialRepository();
        this.moduleRepository = createModuleRepository();

        this.DLGT_CREDENTIAL_INVALIDATED = 'CREDENTIAL_INVALIDATED';
        this.delegateTypes.push(this.DLGT_CREDENTIAL_INVALIDATED);
        this.DLGT_CREDENTIAL_VALIDATED = 'CREDENTIAL_VALIDATED';
        this.delegateTypes.push(this.DLGT_CREDENTIAL_VALIDATED);

        Object.assign(this, this.definition.requiredAuthMethods);

        const apiParams = {
            ...this.definition.env,
            delegate: this,
            logger: this.logger,
            ...(state ? { state } : {}),
            ...(this.credential?.data
                ? this.apiParamsFromCredential(this.credential.data)
                : {}),
            ...this.apiParamsFromEntity(this.entity),
        };
        this.api = new this.apiClass(apiParams);
    }

    getName() {
        return this.name;
    }

    getEntityOptions() {
        return this.definition.getEntityOptions();
    }

    async refreshEntityOptions(options) {
        await this.definition.refreshEntityOptions(options);
        return this.getEntityOptions();
    }

    apiParamsFromCredential(credential) {
        return _.pick(credential, ...this.apiPropertiesToPersist?.credential);
    }

    apiParamsFromEntity(entity) {
        return _.pick(entity, ...this.apiPropertiesToPersist?.entity);
    }

    validateAuthorizationRequirements() {
        const requirements = this.getAuthorizationRequirements();
        let valid = true;
        if (
            ['oauth1', 'oauth2'].includes(requirements.type) &&
            !requirements.url
        ) {
            valid = false;
        }
        return valid;
    }

    getAuthorizationRequirements(params) {
        return this.api.getAuthorizationRequirements();
    }

    async testAuth() {
        let validAuth = false;
        try {
            if (await this.testAuthRequest(this.api)) validAuth = true;
        } catch (e) {
            this.logger.warn('testAuth failed', {
                eventName: `${this.logger.name}.test_auth_failed`,
                error: e,
            });
        }
        return validAuth;
    }

    async onTokenUpdate() {
        const credentialDetails = await this.getCredentialDetails(
            this.api,
            this.userId
        );
        const apiParams = this.apiParamsFromCredential(this.api);

        if (!apiParams.refresh_token && this.api.isRefreshable) {
            this.logger.warn('No refresh_token in apiParams', {
                eventName: `${this.logger.name}.refresh_token_missing`,
            });
        }

        Object.assign(credentialDetails.details, apiParams);
        credentialDetails.details.authIsValid = true;

        const persisted = await this.credentialRepository.upsertCredential(
            credentialDetails
        );
        this.credential = persisted;

        if (this.credential?.id) {
            try {
                await this.notify(this.DLGT_CREDENTIAL_VALIDATED, {
                    credentialId: this.credential.id,
                    moduleName: this.name,
                });
            } catch (err) {
                this.logger.error('Failed to propagate CREDENTIAL_VALIDATED', {
                    eventName: `${this.logger.name}.credential_validated_propagation_failed`,
                    error: err,
                });
            }
        }
    }

    async receiveNotification(notifier, delegateString, object = null) {
        if (delegateString === this.api.DLGT_TOKEN_UPDATE) {
            await this.onTokenUpdate();
        } else if (delegateString === this.api.DLGT_TOKEN_DEAUTHORIZED) {
            await this.deauthorize();
        } else if (delegateString === this.api.DLGT_INVALID_AUTH) {
            await this.markCredentialsInvalid(object);
        } else if (delegateString === this.api.DLGT_CREDENTIAL_RELOAD) {
            return this.reloadCredential();
        }
    }

    /**
     * Re-reads the credential row from the database. The requester can then
     * adopt a concurrent invocation's refresh and does not race it.
     * @returns {Promise<Object|null>} The persisted token fields, or null
     *   when no credential row is available. The requester treats null as
     *   "nothing to adopt" and continues with its own refresh.
     */
    async reloadCredential() {
        if (!this.credential?.id) return null;
        const freshFromDatabase =
            await this.credentialRepository.findCredentialById(
                this.credential.id
            );
        if (!freshFromDatabase) return null;
        this.credential = freshFromDatabase;
        return this.apiParamsFromCredential(freshFromDatabase);
    }

    async markCredentialsInvalid(diagnosticInfo = null) {
        if (!this.credential) return;

        if (!this.credential.id) return;

        if (diagnosticInfo) {
            this.logger.warn('Credentials rejected', {
                eventName: `${this.logger.name}.credentials_rejected`,
                statusCode: diagnosticInfo.statusCode,
                error: diagnosticInfo,
            });
        }

        await this.credentialRepository.updateAuthenticationStatus(
            this.credential.id,
            false
        );

        this.credential.authIsValid = false;

        try {
            await this.notify(this.DLGT_CREDENTIAL_INVALIDATED, {
                credentialId: this.credential.id,
                moduleName: this.name,
                ...(diagnosticInfo && {
                    reason: diagnosticInfo.message,
                    statusCode: diagnosticInfo.statusCode,
                }),
            });
        } catch (err) {
            this.logger.error('Failed to propagate CREDENTIAL_INVALIDATED', {
                eventName: `${this.logger.name}.credential_invalidated_propagation_failed`,
                error: err,
            });
        }
    }

    async deauthorize() {
        this.api = new this.apiClass();
        this.api.logger = this.logger;

        if (this.entity?.credential) {
            const credentialId =
                this.entity.credential.id || this.entity.credential;

            await this.credentialRepository.deleteCredentialById(credentialId);
            this.credential = undefined;

            const entityId = this.entity.id;
            if (entityId) {
                await this.moduleRepository.unsetCredential(entityId);
            }

            this.entity.credential = undefined;
        }
    }

    validateDefinition(definition) {
        if (!definition) {
            throw new Error('Module definition is required');
        }
        if (!definition.moduleName) {
            throw new Error('Module definition requires moduleName');
        }
        if (!definition.API) {
            throw new Error('Module definition requires API class');
        }
        if (!definition.requiredAuthMethods) {
            throw new Error('Module definition requires requiredAuthMethods');
        } else {
            if (
                definition.API.requesterType ===
                    ModuleConstants.authType.oauth2 &&
                !definition.requiredAuthMethods.getToken
            ) {
                throw new Error(
                    'Module definition requires requiredAuthMethods.getToken'
                );
            }
            if (!definition.requiredAuthMethods.getEntityDetails) {
                throw new Error(
                    'Module definition requires requiredAuthMethods.getEntityDetails'
                );
            }
            if (!definition.requiredAuthMethods.getCredentialDetails) {
                throw new Error(
                    'Module definition requires requiredAuthMethods.getCredentialDetails'
                );
            }
            if (!definition.requiredAuthMethods.apiPropertiesToPersist) {
                throw new Error(
                    'Module definition requires requiredAuthMethods.apiPropertiesToPersist'
                );
            } else if (definition.Credential) {
                for (const prop of definition.requiredAuthMethods
                    .apiPropertiesToPersist?.credential) {
                    if (
                        !definition.Credential.schema.paths.hasOwnProperty(prop)
                    ) {
                        throw new Error(
                            `Module definition requires Credential schema to have property ${prop}`
                        );
                    }
                }
            }
            if (!definition.requiredAuthMethods.testAuthRequest) {
                throw new Error(
                    'Module definition requires requiredAuthMethods.testAuth'
                );
            }
        }
    }
}

module.exports = { Module };
