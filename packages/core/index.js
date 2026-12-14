const {
    get,
    getAll,
    verifyType,
    getParamAndVerifyParamType,
    getArrayParamAndVerifyParamType,
    getAndVerifyType,
} = require('./assertions/index');
const {
    Delegate,
    Worker,
    loadInstalledModules,
    createHandler,
    runInvocationScope,
    runWithInvocationDeadline,
    remainingInvocationMs,
} = require('./core/index');
const {
    prisma,
    connectPrisma,
    disconnectPrisma,
    TokenRepository,
    WebsocketConnectionRepository,
} = require('./database/index');
const {
    createUserRepository,
    UserRepositoryMongo,
    UserRepositoryPostgres,
} = require('./user/repositories/user-repository-factory');
const {
    createOrganizationMembershipRepository,
    OrganizationMembershipRepositoryMongo,
    OrganizationMembershipRepositoryPostgres,
} = require('./user/repositories/organization-membership-repository-factory');
const {
    EnsureOrganizationMembership,
} = require('./user/use-cases/ensure-organization-membership');
const {
    GetUserFromXFriggHeaders,
} = require('./user/use-cases/get-user-from-x-frigg-headers');
const {
    GetUserFromAdopterJwt,
} = require('./user/use-cases/get-user-from-adopter-jwt');
const { AuthenticateUser } = require('./user/use-cases/authenticate-user');

const {
    CredentialRepository,
} = require('./credential/repositories/credential-repository');
const {
    ModuleRepository,
} = require('./modules/repositories/module-repository');
const {
    IntegrationMappingRepository,
} = require('./integrations/repositories/integration-mapping-repository');
const { CreateProcess } = require('./integrations/use-cases/create-process');
const {
    UpdateProcessState,
} = require('./integrations/use-cases/update-process-state');
const {
    UpdateProcessMetrics,
} = require('./integrations/use-cases/update-process-metrics');
const { GetProcess } = require('./integrations/use-cases/get-process');
const { Cryptor } = require('./encrypt');
const {
    BaseError,
    FetchError,
    HaltError,
    RateLimitError,
    RequiredPropertyError,
    ParameterTypeError,
    MappingAlreadyExistsError,
} = require('./errors/index');
const {
    IntegrationBase,
    Options,
    createIntegrationRouter,
    checkRequiredParams,
    getModulesDefinitionFromIntegrationClasses,
    LoadIntegrationContextUseCase,
} = require('./integrations/index');
const {
    ReportBase,
    IntegrationsReport,
    BUILTIN_REPORTS,
    createReportCommands,
} = require('./reporting/index');
const {
    createTelemetry,
    getTelemetry,
    CANONICAL_COUNTERS,
} = require('./telemetry/index');
const { createUsageRepository } = require('./usage/index');
const { TimeoutCatcher } = require('./lambda/index');
const {
    getLogger,
    createMemorySink,
    resetLoggerForTests,
    serializeError,
    redactValue,
    toSanitizedSurrogate,
    debug,
    initDebugLog,
    flushDebugLog,
} = require('./logs/index');
const {
    Credential,
    Entity,
    ApiKeyRequester,
    BasicAuthRequester,
    OAuth2Requester,
    Requester,
    ModuleConstants,
    ModuleFactory,
    getEntityTypeRegistry,
    EntityRegistryError,
    resolveScope,
    listBindingScopes,
    OwnershipConfigError,
} = require('./modules/index');
const {
    classifyRateLimit,
    parseRetryAfter,
    parseResetHeaders,
    parseIetfRateLimit,
    RateLimitPacer,
    RateLimitStateRepositoryInterface,
    RateLimitStateRepositoryMemory,
    RATE_LIMIT_SLOTS_FULL,
    getRateLimitPacer,
    hashRateLimitScope,
    setRateLimitPacer,
} = require('./modules/requester/rate-limit');
const {
    ManagementApiConfigError,
} = require('./management-api/management-api-config');
const application = require('./application');
const utils = require('./utils');

const {
    QueuerUtil,
    QueueProvider,
    QueueClientInterface,
    createQueueProvider,
    QUEUE_PROVIDERS,
} = require('./queues');
const {
    resolveProvider,
    determineProviderName,
    providerPackageName,
    KNOWN_PROVIDERS,
    isDeployedRuntime,
} = require('./providers');

// App-level core extensions (appDefinition.coreExtensions): Prisma models, encrypted
// fields, admin routes and bootstrap hooks (friggframework/frigg#545).
const extensions = require('./extensions');

module.exports = {
    // assertions
    get,
    getAll,
    verifyType,
    getParamAndVerifyParamType,
    getArrayParamAndVerifyParamType,
    getAndVerifyType,

    // core
    Delegate,
    Worker,
    loadInstalledModules,
    createHandler,
    runInvocationScope,
    runWithInvocationDeadline,
    remainingInvocationMs,

    // database
    prisma,
    connectPrisma,
    disconnectPrisma,
    TokenRepository,
    WebsocketConnectionRepository,
    createUserRepository,
    UserRepositoryMongo,
    UserRepositoryPostgres,
    createOrganizationMembershipRepository,
    OrganizationMembershipRepositoryMongo,
    OrganizationMembershipRepositoryPostgres,
    EnsureOrganizationMembership,
    GetUserFromXFriggHeaders,
    GetUserFromAdopterJwt,
    AuthenticateUser,
    CredentialRepository,
    ModuleRepository,
    IntegrationMappingRepository,
    Cryptor,

    // errors
    BaseError,
    FetchError,
    HaltError,
    RateLimitError,
    RequiredPropertyError,
    ParameterTypeError,
    MappingAlreadyExistsError,

    // rate limit
    classifyRateLimit,
    parseRetryAfter,
    parseResetHeaders,
    parseIetfRateLimit,
    RateLimitPacer,
    RateLimitStateRepositoryInterface,
    RateLimitStateRepositoryMemory,
    RATE_LIMIT_SLOTS_FULL,
    getRateLimitPacer,
    hashRateLimitScope,
    setRateLimitPacer,

    // integrations
    IntegrationBase,
    Options,
    checkRequiredParams,
    createIntegrationRouter,
    // Deprecated (ADR-059): use getEntityTypeRegistry.
    getModulesDefinitionFromIntegrationClasses,
    LoadIntegrationContextUseCase,
    CreateProcess,
    UpdateProcessState,
    UpdateProcessMetrics,
    GetProcess,

    // reporting
    ReportBase,
    IntegrationsReport,
    BUILTIN_REPORTS,
    createReportCommands,

    // telemetry
    createTelemetry,
    getTelemetry,
    CANONICAL_COUNTERS,
    createUsageRepository,

    // application - Command factories for integration developers
    application,
    createFriggCommands: application.createFriggCommands,
    createIntegrationCommands: application.createIntegrationCommands,
    createUserCommands: application.createUserCommands,
    createEntityCommands: application.createEntityCommands,
    createCredentialCommands: application.createCredentialCommands,
    createProcessCommands: application.createProcessCommands,
    createSchedulerCommands: application.createSchedulerCommands,
    createUsageCommands: application.createUsageCommands,
    findIntegrationContextByExternalEntityId:
        application.findIntegrationContextByExternalEntityId,
    integrationCommands: application.integrationCommands,

    // lambda
    TimeoutCatcher,

    // logs
    getLogger,
    createMemorySink,
    resetLoggerForTests,
    serializeError,
    redactValue,
    toSanitizedSurrogate,
    debug,
    initDebugLog,
    flushDebugLog,

    // module plugin
    Credential,
    Entity,
    ApiKeyRequester,
    BasicAuthRequester,
    OAuth2Requester,
    Requester,
    ModuleConstants,
    ModuleFactory,
    getEntityTypeRegistry,
    EntityRegistryError,
    resolveScope,
    listBindingScopes,
    OwnershipConfigError,
    ManagementApiConfigError,
    // queues
    QueuerUtil,
    QueueProvider,
    QueueClientInterface,
    createQueueProvider,
    QUEUE_PROVIDERS,

    // provider plugins (appDefinition.provider)
    resolveProvider,
    determineProviderName,
    providerPackageName,
    KNOWN_PROVIDERS,
    isDeployedRuntime,

    // app-level extensions
    extensions,
    loadExtensions: extensions.loadExtensions,
    composeSchemas: extensions.composeSchemas,
    composeExtensionPrisma: extensions.composeExtensionPrisma,
    mountExtensionRoutes: extensions.mountExtensionRoutes,
    createExtensionRoutesRouter: extensions.createExtensionRoutesRouter,
    runExtensionBootstraps: extensions.runExtensionBootstraps,
    initializeApp: extensions.initializeApp,

    // utils
    ...utils,
};
