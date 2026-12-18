/**
 * Per-function environment scoping (ADR-027)
 *
 * Builders emit `result.functionEnvironments` — a map of function name to
 * env vars — instead of broadcasting framework vars app-wide through
 * `result.environment`. The composer applies the merged map onto the final
 * function definitions after every function (base + builder) exists.
 */

const {
    getIntegrationFunctions,
} = require('@friggframework/core/integrations/utils/integration-resource-names');

/**
 * Whether builders should scope framework env vars per function. Skipped in
 * local mode: the serverless-plugin injects LocalStack queue URLs at
 * provider level only, and function-level values would shadow them.
 *
 * @param {Object} appDefinition
 * @returns {boolean}
 */
function isScopedEnvironmentActive(appDefinition = {}) {
    if (process.env.FRIGG_SKIP_AWS_DISCOVERY === 'true') return false;
    return appDefinition.lambda?.scopedEnvironment === true;
}

/**
 * Apply a merged functionEnvironments map onto the composed functions.
 * A key a builder already set directly on a function wins (e.g. the
 * admin-script router's own SCHEDULER_ROLE_ARN must not be clobbered by
 * the integration-scheduler value). An unknown function name is a hard
 * error — silently dropping a var would surface as a runtime failure.
 *
 * @param {Object} functions - definition.functions (mutated)
 * @param {Object} functionEnvironments - { fnName: { KEY: value } }
 */
function applyFunctionEnvironments(functions, functionEnvironments = {}) {
    for (const [fnName, env] of Object.entries(functionEnvironments)) {
        const fn = functions[fnName];
        if (!fn) {
            throw new Error(
                `functionEnvironments targets unknown function '${fnName}' (known: ${Object.keys(
                    functions
                ).join(', ')})`
            );
        }
        fn.environment = { ...env, ...(fn.environment || {}) };
    }
}

/**
 * Function names the integration builder creates for one integration.
 * Derived by the same core helper that IntegrationBuilder and core's
 * routers use, so the three cannot drift.
 *
 * @param {Object} integration - entry from appDefinition.integrations
 * @returns {string[]}
 */
function getIntegrationFunctionNames(integration) {
    return getIntegrationFunctions(integration.Definition).map((fn) => fn.key);
}

/**
 * Admin-script functions, when AdminScriptBuilder creates them: the app
 * declares admin scripts, or turns on the built-in scripts. Both can
 * instantiate arbitrary integrations, so they belong in every
 * integration's queue-URL consumer set.
 *
 * @param {Object} appDefinition
 * @returns {string[]}
 */
function getAdminFunctionNames(appDefinition = {}) {
    const hasAppScripts =
        Array.isArray(appDefinition.adminScripts) &&
        appDefinition.adminScripts.length > 0;
    const hasBuiltinScripts =
        appDefinition.admin?.includeBuiltinScripts === true;
    return hasAppScripts || hasBuiltinScripts
        ? ['adminScriptRouter', 'adminScriptExecutor']
        : [];
}

module.exports = {
    isScopedEnvironmentActive,
    applyFunctionEnvironments,
    getIntegrationFunctionNames,
    getAdminFunctionNames,
};
