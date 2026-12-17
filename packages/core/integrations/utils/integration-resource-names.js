/**
 * The names Frigg derives from an integration's `Definition.name`.
 *
 * `Definition.name` is the one canonical integration type: the API
 * (`config.type`), storage and lookups use it as written, hyphens included
 * (`meta-leads`). Each infrastructure target has its own character rules, so
 * the ids for those targets are derived here, in one place, and both core
 * (which reads them at runtime) and devtools (which generates them at build
 * time) use these functions.
 *
 * Derivation rules:
 * - CloudFormation logical ids allow only letters and digits. The name is split
 *   on `-` and `_`, the first character of each part is upper-cased and the
 *   parts are joined: `meta-leads` -> `MetaLeadsQueue`. A name with no
 *   separator keeps the id it always had: `zohoCRM` -> `ZohoCRMQueue`.
 * - Environment variable keys allow letters, digits and `_`: the name is
 *   upper-cased and `-` becomes `_`: `meta-leads` -> `META_LEADS_QUEUE_URL`.
 * - Lambda function keys, handler exports and HTTP paths keep the name as
 *   written (`meta-leadsQueueWorker`, `/api/meta-leads-integration`).
 */

/**
 * A name is parts of letters and digits joined by single `-` or `_`, and
 * starts with a letter: `meta-leads`, `zohoCRM`, `my_app`. Not `meta-`,
 * `a--b` or `-x`.
 */
const INTEGRATION_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*$/;

/** Logical ids of the stack queues that are not integration queues. */
const RESERVED_QUEUE_LOGICAL_IDS = Object.freeze([
    'InternalErrorQueue',
    'AdminScriptQueue',
    'ReportQueue',
    'DbMigrationQueue',
]);

/** Queue URL env keys that Frigg sets for its own queues. */
const RESERVED_QUEUE_URL_ENV_KEYS = Object.freeze([
    'ADMIN_SCRIPT_QUEUE_URL',
    'REPORT_QUEUE_URL',
    'DB_MIGRATION_QUEUE_URL',
]);

/**
 * Function keys that Frigg's own builders define. An integration function
 * with one of these keys would replace Frigg's function when the
 * definitions merge (an integration named `auth` replaces the auth router).
 */
const RESERVED_FUNCTION_KEYS = Object.freeze([
    'auth',
    'user',
    'health',
    'prisma',
    'dbMigrationRouter',
    'dbMigrationWorker',
    'adminScriptExecutor',
    'adminScriptRouter',
    'reportRouter',
    'reportExecutor',
    'defaultWebsocket',
    'dlqProcessor',
]);

/** Lambda's limit on the length of a function's handler string. */
const MAX_LAMBDA_HANDLER_LENGTH = 128;

const HANDLER_PREFIX = 'node_modules/@friggframework/core/handlers';

function isValidIntegrationName(name) {
    return typeof name === 'string' && INTEGRATION_NAME_PATTERN.test(name);
}

function toPascalIdentifier(name) {
    return String(name)
        .split(/[-_]/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join('');
}

function toEnvKeySegment(name) {
    return String(name).toUpperCase().replaceAll('-', '_');
}

/** `{BindingKey}` part of an extension function key: letters and digits only. */
function sanitizeBindingKey(bindingKey) {
    return String(bindingKey).replace(/[^A-Za-z0-9]/g, '');
}

/**
 * Every id Frigg derives from one integration name.
 *
 * @param {string} name - the integration's Definition.name
 */
function getIntegrationResourceNames(name) {
    const queueLogicalId = `${toPascalIdentifier(name)}Queue`;
    const routerFunctionKey = name;
    const webhookFunctionKey = `${name}Webhook`;
    const queueWorkerFunctionKey = `${name}QueueWorker`;
    // Key of the worker module's `handlers` export (core's
    // integration-defined-workers.js).
    const queueWorkerExportKey = name;

    return {
        name,
        queueLogicalId,
        queueUrlEnvKey: `${toEnvKeySegment(name)}_QUEUE_URL`,
        basePath: `/api/${name}-integration`,
        webhookBasePath: `/api/${name}-integration/webhooks`,
        routerFunctionKey,
        webhookFunctionKey,
        queueWorkerFunctionKey,
        queueWorkerExportKey,
        extensionFunctionKey: (bindingKey) =>
            `${name}__${sanitizeBindingKey(bindingKey)}`,
        routerHandler: `${HANDLER_PREFIX}/routers/integration-defined-routers.handlers.${routerFunctionKey}.handler`,
        webhookHandler: `${HANDLER_PREFIX}/routers/integration-webhook-routers.handlers.${webhookFunctionKey}.handler`,
        queueWorkerHandler: `${HANDLER_PREFIX}/workers/integration-defined-workers.handlers.${queueWorkerExportKey}.queueWorker`,
        extensionHandler: (bindingKey) =>
            `${HANDLER_PREFIX}/routers/integration-defined-routers.handlers.${name}__${sanitizeBindingKey(
                bindingKey
            )}.handler`,
    };
}

/** The env key that holds an integration's queue URL. */
function getIntegrationQueueUrlEnvKey(name) {
    return getIntegrationResourceNames(name).queueUrlEnvKey;
}

function webhooksEnabled(webhooks) {
    return webhooks === true || webhooks?.enabled === true;
}

/**
 * The Lambda functions devtools creates for one integration, in the order it
 * creates them, each with the handler string core exports for it. Core's
 * routers and workers export the same keys.
 *
 * @param {Object} definition - the integration's static Definition
 * @returns {{ key: string, handler: string }[]}
 */
function getIntegrationFunctions(definition) {
    const names = getIntegrationResourceNames(definition.name);
    const functions = [
        { key: names.routerFunctionKey, handler: names.routerHandler },
    ];
    if (webhooksEnabled(definition.webhooks)) {
        functions.push({
            key: names.webhookFunctionKey,
            handler: names.webhookHandler,
        });
    }
    functions.push({
        key: names.queueWorkerFunctionKey,
        handler: names.queueWorkerHandler,
    });
    for (const [bindingKey, binding] of Object.entries(
        definition.extensions || {}
    )) {
        const routes = binding?.extension?.routes || [];
        if (routes.length === 0) continue;
        functions.push({
            key: names.extensionFunctionKey(bindingKey),
            handler: names.extensionHandler(bindingKey),
        });
    }
    return functions;
}

/**
 * Handler strings of an integration's functions that are longer than Lambda
 * accepts (a deploy would fail on them).
 *
 * @param {Object} definition - the integration's static Definition
 * @returns {string[]}
 */
function findOverlongHandlers(definition) {
    return getIntegrationFunctions(definition)
        .map((fn) => fn.handler)
        .filter((handler) => handler.length > MAX_LAMBDA_HANDLER_LENGTH);
}

/**
 * Problems with the integrations of one app: names that break the pattern,
 * handlers that are too long, and two integrations (or an integration and a
 * Frigg queue) that would derive the same queue logical id, queue URL env key
 * or function key. Exact duplicate names are left to the caller's own
 * duplicate check.
 *
 * @param {Object[]} definitions - each integration's static Definition
 * @returns {{ code: string, name: string, message: string }[]}
 */
function findIntegrationNameProblems(definitions) {
    const problems = [];
    const seen = new Set();
    const unique = [];
    for (const definition of definitions) {
        const name = definition?.name;
        if (typeof name !== 'string' || seen.has(name)) continue;
        seen.add(name);
        unique.push(definition);
    }

    const valid = [];
    for (const definition of unique) {
        const { name } = definition;
        if (!isValidIntegrationName(name)) {
            problems.push({
                code: 'integration-name-invalid',
                name,
                message: `Integration name "${name}" is not valid: use letters and digits, with single "-" or "_" between parts, starting with a letter (for example "meta-leads")`,
            });
            continue;
        }
        valid.push(definition);
        for (const handler of findOverlongHandlers(definition)) {
            problems.push({
                code: 'integration-name-too-long',
                name,
                message: `Integration name "${name}" makes the Lambda handler "${handler}" ${handler.length} characters long; Lambda allows ${MAX_LAMBDA_HANDLER_LENGTH}. Use a shorter name`,
            });
        }
    }

    const owners = {
        queueLogicalId: new Map(
            RESERVED_QUEUE_LOGICAL_IDS.map((id) => [id, 'a Frigg queue'])
        ),
        queueUrlEnvKey: new Map(
            RESERVED_QUEUE_URL_ENV_KEYS.map((key) => [key, 'a Frigg queue'])
        ),
        functionKey: new Map(
            RESERVED_FUNCTION_KEYS.map((key) => [key, 'a Frigg function'])
        ),
    };
    const labels = {
        queueLogicalId: 'queue logical id',
        queueUrlEnvKey: 'queue URL env key',
        functionKey: 'function key',
    };
    const claim = (field, value, name) => {
        const owner = owners[field].get(value);
        if (owner) {
            problems.push({
                code: 'integration-name-collision',
                name,
                message: `Integration name "${name}" gives the ${labels[field]} "${value}", which ${owner} already uses`,
            });
            return;
        }
        owners[field].set(value, `integration "${name}"`);
    };

    for (const definition of valid) {
        const { name } = definition;
        const derived = getIntegrationResourceNames(name);
        claim('queueLogicalId', derived.queueLogicalId, name);
        claim('queueUrlEnvKey', derived.queueUrlEnvKey, name);
        // Two binding keys of one integration that sanitize alike are the
        // builder's own check (it names both keys); only count each key once
        // per integration here.
        for (const key of new Set(
            getIntegrationFunctions(definition).map((fn) => fn.key)
        )) {
            claim('functionKey', key, name);
        }
    }

    return problems;
}

module.exports = {
    INTEGRATION_NAME_PATTERN,
    RESERVED_QUEUE_LOGICAL_IDS,
    RESERVED_QUEUE_URL_ENV_KEYS,
    RESERVED_FUNCTION_KEYS,
    MAX_LAMBDA_HANDLER_LENGTH,
    isValidIntegrationName,
    toPascalIdentifier,
    sanitizeBindingKey,
    getIntegrationResourceNames,
    getIntegrationQueueUrlEnvKey,
    getIntegrationFunctions,
    findIntegrationNameProblems,
    findOverlongHandlers,
};
