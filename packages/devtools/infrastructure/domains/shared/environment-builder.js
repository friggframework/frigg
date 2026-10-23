/**
 * Environment Builder Service
 *
 * Domain Service - Hexagonal Architecture
 *
 * Builds Lambda environment variable configuration from:
 * 1. AppDefinition environment flags
 * 2. Discovered AWS resources (VPC IDs, KMS keys, etc.)
 * 3. Generated resource references
 */

const {
    isSsmOffloadActive,
    getOffloadedKeys,
} = require('../parameters/offload-utils');
const { normalizeLogLevel } = require('./utilities/logging-config');

// OTLP-family exporters read their endpoint/headers from these standard env
// vars (ADR-011). When such an exporter is configured — or when the adopter
// opts into zero-code OTLP by setting OTEL_EXPORTER_OTLP_ENDPOINT (or marking
// it for SSM offload) with no Definition.telemetry.exporter — we auto-register
// them as Serverless passthroughs so the deployed Lambda inherits them from
// the deploy environment. An explicit exporter.type always wins: 'none' /
// 'console' do NOT register passthroughs even if the deploy shell has the env.
//
// NOTE (VPC egress): a Lambda in a private subnet needs a NAT gateway or a VPC
// endpoint to reach an external OTLP backend (Honeycomb/Datadog). Without egress
// the exporter fails silently within its flush timeout — see the deploy docs.
const OTLP_EXPORTER_TYPES = new Set(['otlp', 'honeycomb', 'datadog']);
const OTEL_PASSTHROUGH_VARS = [
    'OTEL_EXPORTER_OTLP_ENDPOINT',
    'OTEL_EXPORTER_OTLP_HEADERS',
];

function hasOtlpEndpointEnv() {
    const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    return typeof endpoint === 'string' && endpoint.trim().length > 0;
}

/**
 * Zero-code OTLP is active when Definition.telemetry.exporter is omitted and
 * either the deploy shell has a non-empty OTEL_EXPORTER_OTLP_ENDPOINT or that
 * key is declared for SSM offload (`environment: 'ssm'` / `ssm.parameters`).
 */
function isZeroCodeOtlpActive(appDefinition) {
    if (hasOtlpEndpointEnv()) return true;
    return getOffloadedKeys(appDefinition).includes(
        'OTEL_EXPORTER_OTLP_ENDPOINT'
    );
}

function addTelemetryEnvPassthrough(appDefinition, envVars) {
    const exporterType = appDefinition?.telemetry?.exporter?.type;
    if (exporterType !== undefined) {
        // Explicit Definition.telemetry.exporter.type wins over the env var.
        if (!OTLP_EXPORTER_TYPES.has(exporterType)) return;
    } else if (!isZeroCodeOtlpActive(appDefinition)) {
        return;
    }

    // Skip offloaded keys here: baking '${env:KEY, ''}' resolves to '' at
    // deploy (the value lives only in SSM), and '' !== undefined then blocks
    // the SSM loader from ever fetching the real value.
    const offloadedKeys = isSsmOffloadActive(appDefinition)
        ? new Set(getOffloadedKeys(appDefinition))
        : null;
    for (const key of OTEL_PASSTHROUGH_VARS) {
        if (offloadedKeys?.has(key)) continue;
        envVars[key] = `\${env:${key}, ''}`;
    }
}

// ADR-048 §12: logging.level wins over an `environment` passthrough. INFO is
// the core default, so it emits no env var.
function addLoggingEnv(appDefinition, envVars) {
    const level = appDefinition?.logging?.level;
    const normalized =
        level === undefined ? undefined : normalizeLogLevel(level);

    // serverless-offline copies only AWS_* shell vars into handlers, so under
    // frigg start the shell level must travel through provider.environment.
    if (process.env.FRIGG_SKIP_AWS_DISCOVERY === 'true') {
        const shellLevel = process.env.FRIGG_LOG_LEVEL?.trim();
        if (shellLevel) {
            envVars.FRIGG_LOG_LEVEL = shellLevel;
            return;
        }
        // Emit INFO too: without it the local DEBUG default (IS_OFFLINE) wins.
        if (normalized) envVars.FRIGG_LOG_LEVEL = normalized;
        return;
    }

    if (normalized === undefined) return;
    if (normalized === 'INFO') {
        delete envVars.FRIGG_LOG_LEVEL;
        return;
    }
    envVars.FRIGG_LOG_LEVEL = normalized;
}

// Field-level encryption fails closed in a deployed stage with no key (core's
// encryption-config.js). `fieldLevelEncryptionMethod: 'none'` is the explicit,
// documented way to run a stage in plaintext; core logs a warning on every
// cold start while it is set.
function addEncryptionEnv(appDefinition, envVars) {
    if (appDefinition?.encryption?.fieldLevelEncryptionMethod === 'none') {
        envVars.FRIGG_ENCRYPTION_DISABLED = 'true';
    }
}

/**
 * Get environment variables from AppDefinition
 *
 * Extracts environment variable definitions where value is true,
 * and creates Serverless variable references.
 *
 * A value of 'ssm' offloads the variable to Parameter Store when offload is
 * active (see SsmBuilder), keeping it out of the Lambda env map. When offload
 * is not active (local mode / ssm disabled) it falls back to the same
 * `${env:KEY, ''}` reference as `true` so `frigg start` + dotenv keeps working.
 *
 * @param {Object} appDefinition - Application definition
 * @returns {Object} Environment variable mappings
 */
function getAppEnvironmentVars(appDefinition) {
    const envVars = {};
    const reservedVars = new Set([
        '_HANDLER',
        '_X_AMZN_TRACE_ID',
        'AWS_DEFAULT_REGION',
        'AWS_EXECUTION_ENV',
        'AWS_REGION',
        'AWS_LAMBDA_FUNCTION_NAME',
        'AWS_LAMBDA_FUNCTION_MEMORY_SIZE',
        'AWS_LAMBDA_FUNCTION_VERSION',
        'AWS_LAMBDA_INITIALIZATION_TYPE',
        'AWS_LAMBDA_LOG_GROUP_NAME',
        'AWS_LAMBDA_LOG_STREAM_NAME',
        'AWS_ACCESS_KEY',
        'AWS_ACCESS_KEY_ID',
        'AWS_SECRET_ACCESS_KEY',
        'AWS_SESSION_TOKEN',
    ]);

    addTelemetryEnvPassthrough(appDefinition, envVars);

    const environment = appDefinition.environment || {};

    console.log('📋 Loading environment variables from appDefinition...');
    const envKeys = [];
    const skippedKeys = [];
    const offloadedKeys = [];
    const offloadActive = isSsmOffloadActive(appDefinition);

    for (const [key, value] of Object.entries(environment)) {
        if (value === 'ssm' && offloadActive) {
            offloadedKeys.push(key);
            continue;
        }
        if (value !== true && value !== 'ssm') continue;
        if (reservedVars.has(key)) {
            skippedKeys.push(key);
            continue;
        }
        envVars[key] = `\${env:${key}, ''}`;
        envKeys.push(key);
    }

    // Keys declared only in ssm.parameters (no matching `environment` entry)
    // get the same local-fallback treatment as `environment`-valued 'ssm' keys.
    const ssmOnlyKeys = getOffloadedKeys(appDefinition).filter(
        (key) => !(key in environment)
    );
    for (const key of ssmOnlyKeys) {
        if (offloadActive) {
            offloadedKeys.push(key);
            continue;
        }
        if (reservedVars.has(key)) {
            skippedKeys.push(key);
            continue;
        }
        envVars[key] = `\${env:${key}, ''}`;
        envKeys.push(key);
    }

    addLoggingEnv(appDefinition, envVars);
    addEncryptionEnv(appDefinition, envVars);

    if (envKeys.length > 0) {
        console.log(
            `   Found ${envKeys.length} environment variables: ${envKeys.join(
                ', '
            )}`
        );
    }
    if (skippedKeys.length > 0) {
        console.log(
            `   ⚠️  Skipped ${
                skippedKeys.length
            } reserved AWS Lambda variables: ${skippedKeys.join(', ')}`
        );
    }
    if (offloadedKeys.length > 0) {
        console.log(
            `   🔒 Offloaded ${
                offloadedKeys.length
            } variables to SSM: ${offloadedKeys.join(', ')}`
        );
    }

    return envVars;
}

/**
 * Build complete environment configuration for Lambda functions
 *
 * Combines app environment vars with discovered AWS resource references
 *
 * @param {Object} appEnvironmentVars - Environment vars from AppDefinition
 * @param {Object} discoveredResources - Discovered AWS resources
 * @returns {Object} Complete environment configuration
 */
function buildEnvironment(appEnvironmentVars, discoveredResources) {
    const environment = {
        ...appEnvironmentVars,
        STAGE: '${self:provider.stage}', // Read by core: e.g. the local-only encryption bypass
        FRIGG_STACK: '${self:service}',
        FRIGG_STAGE: '${self:provider.stage}',
        FRIGG_REGION: '${self:provider.region}',
    };

    // Add KMS key if discovered or created
    if (discoveredResources.kmsKeyId) {
        environment.KMS_KEY_ARN = discoveredResources.kmsKeyId;
    } else if (discoveredResources.kmsKeyArn) {
        environment.KMS_KEY_ARN = discoveredResources.kmsKeyArn;
    }

    // Add database connection info if discovered
    if (discoveredResources.auroraClusterEndpoint) {
        environment.DATABASE_HOST = discoveredResources.auroraClusterEndpoint;
        environment.DATABASE_PORT = String(
            discoveredResources.auroraPort || 5432
        );
    }

    // Add secrets manager secret ARN if discovered
    if (discoveredResources.databaseSecretArn) {
        environment.DATABASE_SECRET_ARN = discoveredResources.databaseSecretArn;
    }

    return environment;
}

module.exports = {
    getAppEnvironmentVars,
    buildEnvironment,
};
