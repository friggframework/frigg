/**
 * @friggframework/admin-scripts
 *
 * Admin Script Runner for Frigg - Execute maintenance and operational scripts
 * in hosted environments with VPC/KMS secured database connections.
 */

// Application Services
const { ScriptFactory } = require('./src/application/script-factory');
const { AdminScriptBase } = require('./src/application/admin-script-base');
const {
    AdminScriptContext,
    createAdminScriptContext,
} = require('./src/application/admin-script-context');
const {
    ScriptRunner,
    createScriptRunner,
} = require('./src/application/script-runner');
const {
    ReportRunner,
    createReportRunner,
} = require('./src/application/report-runner');

// Built-in scripts
const {
    BUILTIN_SCRIPTS,
    RefreshOAuthTokensScript,
} = require('./src/builtin-scripts');

// Infrastructure
const {
    validateAdminApiKey,
} = require('./src/infrastructure/admin-auth-middleware');
const {
    router,
    app,
    handler: routerHandler,
} = require('./src/infrastructure/admin-script-router');
const {
    handler: reportRouterHandler,
} = require('./src/infrastructure/report-router');
const {
    handler: executorHandler,
} = require('./src/infrastructure/script-executor-handler');
const {
    handler: reportExecutorHandler,
} = require('./src/infrastructure/report-executor-handler');

// Built-in scripts (opt-in: add to the app definition's adminScripts)
const {
    ReencryptLegacyFieldsScript,
} = require('./src/builtins/reencrypt-legacy-fields-script');

// Adapters
const { SchedulerAdapter } = require('./src/adapters/scheduler-adapter');
const { AWSSchedulerAdapter } = require('./src/adapters/aws-scheduler-adapter');
const {
    LocalSchedulerAdapter,
} = require('./src/adapters/local-scheduler-adapter');
const {
    createSchedulerAdapter,
} = require('./src/adapters/scheduler-adapter-factory');

module.exports = {
    // Application layer
    AdminScriptBase,
    ScriptFactory,
    AdminScriptContext,
    createAdminScriptContext,
    ScriptRunner,
    createScriptRunner,
    ReportRunner,
    createReportRunner,

    // Built-in scripts
    BUILTIN_SCRIPTS,
    RefreshOAuthTokensScript,

    // Infrastructure layer
    validateAdminApiKey,
    router,
    app,
    routerHandler,
    reportRouterHandler,
    executorHandler,
    reportExecutorHandler,

    // Built-in scripts
    ReencryptLegacyFieldsScript,

    // Adapters
    SchedulerAdapter,
    AWSSchedulerAdapter,
    LocalSchedulerAdapter,
    createSchedulerAdapter,
};
