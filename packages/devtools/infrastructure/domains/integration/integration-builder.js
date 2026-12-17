/**
 * Integration Builder
 *
 * Domain Layer - Hexagonal Architecture
 *
 * Responsible for:
 * - Creating SQS queues for each integration (CloudFormation resources)
 * - Creating InternalErrorQueue (dead letter queue)
 * - Creating Lambda function definitions (serverless template code)
 * - Creating queue worker Lambda functions
 * - Creating webhook handler functions
 * - Configuring integration-specific routes and handlers
 *
 * Uses ownership-based architecture to support both stack-managed
 * and externally-provided SQS queues.
 */

const {
    InfrastructureBuilder,
    ValidationResult,
} = require('../shared/base-builder');
const IntegrationResourceResolver = require('./integration-resolver');
const {
    createEmptyDiscoveryResult,
    ResourceOwnership,
} = require('../shared/types');
const {
    isScopedEnvironmentActive,
    getIntegrationFunctionNames,
    getAdminFunctionNames,
} = require('../shared/function-environments');
const {
    nestedNodeModulesExcludes,
} = require('../shared/utilities/nested-node-modules');
const { queueArnFromUrl } = require('../shared/utilities/sqs-queue-arn');
const {
    queueWorkerConcurrencySource,
    queueWorkerMaximumConcurrency,
} = require('./queue-worker-concurrency');
const {
    bundledPrismaEngineExcludes,
} = require('../shared/lambda-architectures');
const {
    INTEGRATION_QUEUE_MAX_RECEIVE_COUNT,
    QUEUE_MAX_RECEIVE_COUNT_ENV,
} = require('@friggframework/core/queues/queue-delivery');
const {
    getIntegrationResourceNames,
    findIntegrationNameProblems,
} = require('@friggframework/core/integrations/utils/integration-resource-names');

class IntegrationBuilder extends InfrastructureBuilder {
    constructor() {
        super();
        this.name = 'IntegrationBuilder';
    }

    shouldExecute(appDefinition) {
        return (
            Array.isArray(appDefinition.integrations) &&
            appDefinition.integrations.length > 0
        );
    }

    getDependencies() {
        return []; // No dependencies - integrations can run independently
    }

    validate(appDefinition) {
        const result = new ValidationResult();

        if (!appDefinition.integrations) {
            return result; // Not an error, just no integrations
        }

        if (!Array.isArray(appDefinition.integrations)) {
            result.addError('integrations must be an array');
            return result;
        }

        // Validate each integration
        appDefinition.integrations.forEach((integration, index) => {
            if (!integration?.Definition?.name) {
                result.addError(
                    `Integration at index ${index} is missing Definition or name`
                );
            }
        });

        // Names must derive valid, distinct AWS ids. `frigg validate` reports
        // the same problems; this check also covers --skip-validate and
        // direct calls to the infrastructure composer.
        const problems = findIntegrationNameProblems(
            appDefinition.integrations
                .map((integration) => integration?.Definition)
                .filter(Boolean)
        );
        for (const problem of problems) {
            result.addError(problem.message);
        }

        return result;
    }

    /**
     * Build integration infrastructure using ownership-based architecture
     */
    async build(appDefinition, discoveredResources) {
        console.log(`\n[${this.name}] Configuring integrations...`);
        console.log(
            `  Processing ${appDefinition.integrations.length} integrations...`
        );

        const usePrismaLayer = appDefinition.usePrismaLambdaLayer !== false;

        const result = {
            functions: {},
            resources: {},
            environment: {},
            custom: {},
            iamStatements: [],
        };

        // Get structured discovery result
        const discovery =
            discoveredResources._structured ||
            this.convertFlatDiscoveryToStructured(
                discoveredResources,
                appDefinition
            );

        // Use IntegrationResourceResolver to make ownership decisions
        const resolver = new IntegrationResourceResolver();
        const decisions = resolver.resolveAll(appDefinition, discovery);

        console.log('\n  📋 Resource Ownership Decisions:');
        console.log(
            `     InternalErrorQueue: ${decisions.internalErrorQueue.ownership} - ${decisions.internalErrorQueue.reason}`
        );

        // Log per-integration decisions
        Object.keys(decisions.integrations).forEach((integrationName) => {
            const queueDecision = decisions.integrations[integrationName].queue;
            console.log(
                `     ${integrationName}Queue: ${queueDecision.ownership} - ${queueDecision.reason}`
            );
        });

        // Build resources based on ownership decisions
        await this.buildFromDecisions(
            decisions,
            appDefinition,
            result,
            usePrismaLayer
        );

        console.log(`[${this.name}] ✅ Integration configuration completed`);
        return result;
    }

    /**
     * Convert flat discovery to structured discovery
     * Provides backwards compatibility
     */
    convertFlatDiscoveryToStructured(flatDiscovery, appDefinition = {}) {
        const discovery = createEmptyDiscoveryResult();
        // Map each integration queue's logical id back to its integration
        // name with the same derivation that creates it (MetaLeadsQueue ->
        // meta-leads); lower-casing the id would lose the hyphen. No
        // discovery module writes `<name>QueueUrl` today; it serves
        // hand-built flat discovery only.
        const queueNameByLogicalId = new Map(
            (appDefinition.integrations || [])
                .map((integration) => integration?.Definition?.name)
                .filter(Boolean)
                .map((name) => [
                    getIntegrationResourceNames(name).queueLogicalId,
                    name,
                ])
        );

        if (!flatDiscovery) {
            return discovery;
        }

        // Check if resources are from CloudFormation stack
        if (flatDiscovery.fromCloudFormationStack) {
            discovery.fromCloudFormation = true;
            discovery.stackName = flatDiscovery.stackName || 'assumed-stack';

            // Add stack-managed resources from existingLogicalIds
            const existingLogicalIds = flatDiscovery.existingLogicalIds || [];
            existingLogicalIds.forEach((logicalId) => {
                let resourceType = '';
                let physicalId = '';

                // Determine resource type and physical ID
                if (logicalId === 'InternalErrorQueue') {
                    resourceType = 'AWS::SQS::Queue';
                    physicalId = flatDiscovery.internalErrorQueueUrl;
                } else if (queueNameByLogicalId.has(logicalId)) {
                    // Integration-specific queue (e.g., SlackQueue, MetaLeadsQueue)
                    resourceType = 'AWS::SQS::Queue';
                    const integrationName = queueNameByLogicalId.get(logicalId);
                    // The name as written, then the lower-cased form the
                    // earlier converter read (`zohocrmQueueUrl`).
                    physicalId =
                        flatDiscovery[`${integrationName}QueueUrl`] ??
                        flatDiscovery[
                            `${integrationName.toLowerCase()}QueueUrl`
                        ];
                }

                if (physicalId && typeof physicalId === 'string') {
                    discovery.stackManaged.push({
                        logicalId,
                        physicalId,
                        resourceType,
                    });
                }
            });
        }

        return discovery;
    }

    /**
     * Build integration resources based on ownership decisions
     */
    async buildFromDecisions(
        decisions,
        appDefinition,
        result,
        usePrismaLayer = true
    ) {
        // Create package config first — needed by all Lambda functions including DLQ processor
        const functionPackageConfig = this.createFunctionPackageConfig(
            usePrismaLayer,
            appDefinition
        );

        // Create InternalErrorQueue if ownership = STACK
        const shouldCreateInternalErrorQueue =
            decisions.internalErrorQueue.ownership === ResourceOwnership.STACK;

        if (shouldCreateInternalErrorQueue) {
            console.log('  → Creating InternalErrorQueue in stack');
            this.createInternalErrorQueue(result, functionPackageConfig);
        } else {
            console.log('  → Using external InternalErrorQueue');
            this.useExternalInternalErrorQueue(
                decisions.internalErrorQueue,
                result,
                functionPackageConfig
            );
        }

        for (const integration of appDefinition.integrations) {
            const integrationName = integration.Definition.name;
            const queueDecision = decisions.integrations[integrationName].queue;

            console.log(`\n    Adding integration: ${integrationName}`);

            // Create Lambda function definitions (serverless template code)
            await this.createFunctionDefinitions(
                integration,
                functionPackageConfig,
                result,
                usePrismaLayer
            );

            // Create or reference SQS queue based on ownership decision
            const shouldCreateQueue =
                queueDecision.ownership === ResourceOwnership.STACK;

            if (shouldCreateQueue) {
                console.log(
                    `      ✓ Creating ${integrationName}Queue in stack`
                );
                this.createIntegrationQueue(
                    integrationName,
                    result,
                    appDefinition
                );
            } else {
                console.log(`      ✓ Using external ${integrationName}Queue`);
                this.useExternalIntegrationQueue(
                    integrationName,
                    queueDecision,
                    result,
                    appDefinition
                );
            }
        }
    }

    /**
     * Create function package exclusion configuration
     */
    createFunctionPackageConfig(usePrismaLayer = true, appDefinition = {}) {
        return {
            exclude: [
                // Exclude AWS SDK (provided by Lambda runtime)
                'node_modules/aws-sdk/**',
                'node_modules/@aws-sdk/**',

                // Exclude Prisma (provided via Lambda Layer)
                ...(usePrismaLayer
                    ? [
                          'node_modules/@prisma/**',
                          'node_modules/.prisma/**',
                          'node_modules/prisma/**',
                          'node_modules/@friggframework/core/generated/**',
                      ]
                    : []),
                ...bundledPrismaEngineExcludes(appDefinition, usePrismaLayer),

                ...nestedNodeModulesExcludes(appDefinition, usePrismaLayer),

                // Exclude build tools (not needed at runtime)
                'node_modules/esbuild/**',
                'node_modules/@esbuild/**',
                'node_modules/typescript/**',
                'node_modules/webpack/**',
                'node_modules/osls/**',
                'node_modules/serverless-esbuild/**',
                'node_modules/serverless-jetpack/**',
                'node_modules/serverless-offline/**',
                'node_modules/serverless-offline-sqs/**',
                'node_modules/serverless-dotenv-plugin/**',
                'node_modules/serverless-kms-grants/**',
                // Note: DO NOT exclude serverless-http - it's a runtime dependency!

                // Exclude dev/test dependencies
                'node_modules/@friggframework/test/**',
                'node_modules/@friggframework/eslint-config/**',
                'node_modules/@friggframework/prettier-config/**',
                'node_modules/jest/**',
                'node_modules/prettier/**',
                'node_modules/eslint/**',

                // Exclude local dev files
                'deploy.log',
                '.env.backup',
                'docker-compose.yml',
                'jest.config.js',
                'jest.unit.config.js',
                '.eslintrc.json',
                '.prettierrc',
                '.prettierignore',
                '.markdownlintignore',
                'package-lock.json',

                // Exclude development/test files (keep src/ - needed for integrations and api-modules)
                'coverage/**',
                'test/**',
                'layers/**',
                // Note: DO NOT exclude src/** - handlers need src/integrations and src/api-modules at runtime
                '**/*.test.js',
                '**/*.spec.js',
                '**/.claude-flow/**',
                '**/.swarm/**',
            ],
        };
    }

    /**
     * Create Lambda function definitions for an integration
     * These are serverless framework template function definitions
     */
    async createFunctionDefinitions(
        integration,
        functionPackageConfig,
        result,
        usePrismaLayer = true
    ) {
        const integrationName = integration.Definition.name;
        // Wire contract: core's routers and workers export handlers under the
        // keys this helper derives.
        const names = getIntegrationResourceNames(integrationName);
        const defineFunction = (key, definition) => {
            if (Object.prototype.hasOwnProperty.call(result.functions, key)) {
                throw new Error(
                    `Integration "${integrationName}" function conflict: "${key}" is already defined. ` +
                        `Rename one of the integrations.`
                );
            }
            result.functions[key] = definition;
        };

        // Add webhook handler if enabled (BEFORE catch-all proxy route)
        // CRITICAL: Webhook routes must be defined before the catch-all {proxy+} route
        // to ensure proper route matching in AWS API Gateway/HTTP API
        const webhookConfig = integration.Definition.webhooks;
        if (
            webhookConfig &&
            (webhookConfig === true || webhookConfig.enabled === true)
        ) {
            defineFunction(names.webhookFunctionKey, {
                handler: names.webhookHandler,
                skipEsbuild: true, // Nested exports in node_modules - skip esbuild bundling
                package: functionPackageConfig,
                ...(usePrismaLayer && {
                    layers: [{ Ref: 'PrismaLambdaLayer' }],
                }), // Webhook handlers need Prisma for credential lookups
                events: [
                    {
                        httpApi: {
                            path: names.webhookBasePath,
                            method: 'POST',
                        },
                    },
                    {
                        httpApi: {
                            path: `${names.webhookBasePath}/{integrationId}`,
                            method: 'POST',
                        },
                    },
                ],
            });
            console.log(`      ✓ Webhook handler function defined`);
        }

        // Create HTTP API handler for integration (catch-all route AFTER
        // webhooks). Extension routes get their own functions below.
        defineFunction(names.routerFunctionKey, {
            handler: names.routerHandler,
            skipEsbuild: true, // Nested exports in node_modules - skip esbuild bundling
            package: functionPackageConfig,
            ...(usePrismaLayer && { layers: [{ Ref: 'PrismaLambdaLayer' }] }), // HTTP handlers need Prisma for integration queries
            events: [
                {
                    httpApi: {
                        path: `${names.basePath}/{proxy+}`,
                        method: 'ANY',
                    },
                },
            ],
        });
        console.log(`      ✓ HTTP handler function defined`);

        // One serverless function per extension binding, namespaced under
        // /{bindingKey}. Prisma layer attached only when useDatabase is true.
        const extensionEntries = Object.entries(
            integration.Definition.extensions || {}
        );
        for (const [bindingKey, binding] of extensionEntries) {
            const extension = binding && binding.extension;
            const routes = (extension && extension.routes) || [];
            if (routes.length === 0) continue;
            const useDatabase =
                binding.useDatabase ??
                (extension && extension.useDatabase) ??
                false;
            const fnName = names.extensionFunctionKey(bindingKey);
            // Distinct binding keys can sanitize to the same fnName — fail loud rather than overwrite.
            if (
                Object.prototype.hasOwnProperty.call(result.functions, fnName)
            ) {
                throw new Error(
                    `Integration "${integrationName}" extension function conflict: ` +
                        `binding "${bindingKey}" sanitizes to "${fnName}", which is already taken. ` +
                        `Use binding keys that are distinct after stripping non-alphanumeric characters.`
                );
            }
            result.functions[fnName] = {
                handler: names.extensionHandler(bindingKey),
                skipEsbuild: true,
                package: functionPackageConfig,
                ...(usePrismaLayer &&
                    useDatabase && { layers: [{ Ref: 'PrismaLambdaLayer' }] }),
                events: routes.map((route) => ({
                    httpApi: {
                        path: `${names.basePath}/${bindingKey}${route.path}`,
                        method: route.method,
                    },
                })),
            };
            console.log(
                `      ✓ Extension handler function defined: ${fnName} (useDatabase: ${useDatabase})`
            );
        }

        // Create Queue Worker function
        const queueWorkerName = names.queueWorkerFunctionKey;
        const queueWorkerReservedConcurrency = 20;
        // Only the integration caps the queue; a module's maxConcurrency is
        // reported.
        const maximumConcurrency = queueWorkerMaximumConcurrency(
            integration,
            queueWorkerReservedConcurrency
        );
        defineFunction(queueWorkerName, {
            handler: names.queueWorkerHandler,
            skipEsbuild: true, // Nested exports in node_modules - skip esbuild bundling
            package: functionPackageConfig,
            ...(usePrismaLayer && { layers: [{ Ref: 'PrismaLambdaLayer' }] }), // Queue workers need Prisma for database operations
            reservedConcurrency: queueWorkerReservedConcurrency,
            events: [
                {
                    sqs: {
                        arn: {
                            'Fn::GetAtt': [names.queueLogicalId, 'Arn'],
                        },
                        batchSize: 1,
                        functionResponseType: 'ReportBatchItemFailures',
                        ...(maximumConcurrency !== undefined && {
                            maximumConcurrency,
                        }),
                    },
                },
            ],
            timeout: 900, // 15 minutes max for queue workers (Lambda maximum)
        });
        console.log(`      ✓ Queue worker function defined`);
        const concurrencySource = queueWorkerConcurrencySource(integration);
        if (
            maximumConcurrency === undefined &&
            concurrencySource.value !== undefined
        ) {
            console.log(
                `      ⚠ Queue worker maximumConcurrency ${concurrencySource.value} not set: it is not below the reserved concurrency of ${queueWorkerReservedConcurrency}`
            );
        }
        if (maximumConcurrency !== undefined) {
            console.log(
                `      ✓ Queue worker maximumConcurrency ${maximumConcurrency} for the whole queue (Definition.queueWorker.maximumConcurrency)`
            );
        }
        if (
            concurrencySource.source === 'none' &&
            concurrencySource.advised !== undefined
        ) {
            console.log(
                `      ⚠ A module declares maxConcurrency ${concurrencySource.advised} for one provider key. The queue worker has no maximumConcurrency: set Definition.queueWorker.maximumConcurrency to limit the whole queue, for every tenant`
            );
        }
    }

    /**
     * Create InternalErrorQueue CloudFormation resource
     */
    createInternalErrorQueue(result, functionPackageConfig) {
        const queueName =
            '${self:service}-${self:provider.stage}-InternalErrorQueue';

        result.custom.InternalErrorQueue = queueName;

        result.resources.InternalErrorQueue = {
            Type: 'AWS::SQS::Queue',
            Properties: {
                QueueName: '${self:custom.InternalErrorQueue}',
                MessageRetentionPeriod: 1209600, // 14 days
                VisibilityTimeout: 300, // 5 minutes — must be >= 6x DLQ processor Lambda timeout (30s × 6 = 180s)
            },
        };

        this.createDLQObservability(
            result,
            functionPackageConfig,
            {
                'Fn::GetAtt': ['InternalErrorQueue', 'Arn'],
            },
            {
                'Fn::GetAtt': ['InternalErrorQueue', 'QueueName'],
            }
        );

        console.log('  ✓ Created InternalErrorQueue resource');
    }

    /**
     * Use external InternalErrorQueue
     */
    useExternalInternalErrorQueue(decision, result, functionPackageConfig) {
        // Add ARN to environment for Lambda functions
        result.environment.INTERNAL_ERROR_QUEUE_ARN = decision.physicalId;

        // Extract queue name from ARN for CloudWatch dimensions
        const arnParts = decision.physicalId.split(':');
        const queueName = arnParts[arnParts.length - 1];

        this.createDLQObservability(
            result,
            functionPackageConfig,
            decision.physicalId,
            queueName
        );

        console.log(
            `  ✓ Using external InternalErrorQueue: ${decision.physicalId}`
        );
    }

    /**
     * Create DLQ observability resources (alarm + processor Lambda).
     * Called for both stack-owned and external InternalErrorQueues.
     */
    createDLQObservability(result, functionPackageConfig, queueArn, queueName) {
        // CloudWatch Alarm: fires when any message lands in the DLQ
        result.resources.DLQMessageAlarm = {
            Type: 'AWS::CloudWatch::Alarm',
            Properties: {
                AlarmDescription:
                    'Messages in dead-letter queue — integration queue processing failures',
                Namespace: 'AWS/SQS',
                MetricName: 'ApproximateNumberOfMessagesVisible',
                Statistic: 'Maximum',
                Threshold: 500,
                ComparisonOperator: 'GreaterThanThreshold',
                EvaluationPeriods: 1,
                Period: 300,
                AlarmActions: [{ Ref: 'InternalErrorBridgeTopic' }],
                Dimensions: [{ Name: 'QueueName', Value: queueName }],
            },
        };

        // DLQ processor Lambda: logs failed messages with structured context
        result.functions.dlqProcessor = {
            handler:
                'node_modules/@friggframework/core/handlers/workers/dlq-processor.dlqProcessor',
            skipEsbuild: true,
            package: functionPackageConfig,
            reservedConcurrency: 1,
            timeout: 30,
            events: [
                {
                    sqs: {
                        arn: queueArn,
                        batchSize: 10,
                        functionResponseType: 'ReportBatchItemFailures',
                    },
                },
            ],
        };

        console.log('  ✓ Created DLQ CloudWatch alarm');
        console.log('  ✓ Created DLQ processor Lambda');
    }

    /**
     * Create integration-specific SQS queue CloudFormation resource
     */
    createIntegrationQueue(integrationName, result, appDefinition) {
        const queueReference =
            getIntegrationResourceNames(integrationName).queueLogicalId;
        const queueName = `\${self:service}--\${self:provider.stage}-${queueReference}`;

        result.resources[queueReference] = {
            Type: 'AWS::SQS::Queue',
            Properties: {
                QueueName: `\${self:custom.${queueReference}}`,
                MessageRetentionPeriod: 345600, // 4 days (SQS default)
                VisibilityTimeout: 1800,
                RedrivePolicy: {
                    maxReceiveCount: INTEGRATION_QUEUE_MAX_RECEIVE_COUNT,
                    deadLetterTargetArn: {
                        'Fn::GetAtt': ['InternalErrorQueue', 'Arn'],
                    },
                },
            },
        };

        const queueWorker = result.functions[`${integrationName}QueueWorker`];
        queueWorker.environment = {
            ...queueWorker.environment,
            [QUEUE_MAX_RECEIVE_COUNT_ENV]: String(
                INTEGRATION_QUEUE_MAX_RECEIVE_COUNT
            ),
        };

        // Add queue URL to environment
        this.setQueueUrlEnvironment(
            integrationName,
            { Ref: queueReference },
            result,
            appDefinition
        );

        // Add queue name to custom section
        result.custom[queueReference] = queueName;

        console.log(`  ✓ Created ${queueReference} resource`);
    }

    /**
     * Use external integration queue
     */
    useExternalIntegrationQueue(
        integrationName,
        decision,
        result,
        appDefinition
    ) {
        // Add queue URL to environment for Lambda functions
        this.setQueueUrlEnvironment(
            integrationName,
            decision.physicalId,
            result,
            appDefinition
        );

        // The base role grants these only on the queues the stack names, and
        // the queue worker sends, looks up and defers rate-limited messages
        // on this queue too (ADR-049).
        result.iamStatements.push({
            Effect: 'Allow',
            Action: [
                'sqs:SendMessage',
                'sqs:GetQueueUrl',
                'sqs:GetQueueAttributes',
                'sqs:ChangeMessageVisibility',
            ],
            Resource: [queueArnFromUrl(decision.physicalId)],
        });

        console.log(`  ✓ Using external queue: ${decision.physicalId}`);
    }

    /**
     * Broadcast the queue URL app-wide, or — with lambda.scopedEnvironment —
     * scope it to the functions that can actually enqueue: the shared auth
     * router (dispatches integration actions synchronously), the admin-script
     * functions (instantiate arbitrary integrations), and the owning
     * integration's own functions.
     */
    setQueueUrlEnvironment(integrationName, value, result, appDefinition) {
        const key = getIntegrationResourceNames(integrationName).queueUrlEnvKey;

        if (!isScopedEnvironmentActive(appDefinition)) {
            result.environment[key] = value;
            return;
        }

        const integration = appDefinition.integrations.find(
            (entry) => entry.Definition.name === integrationName
        );
        const targets = [
            'auth',
            ...getAdminFunctionNames(appDefinition),
            ...getIntegrationFunctionNames(integration),
        ];

        result.functionEnvironments = result.functionEnvironments || {};
        for (const fnName of targets) {
            result.functionEnvironments[fnName] = {
                ...result.functionEnvironments[fnName],
                [key]: value,
            };
        }
        console.log(`  ✓ Scoped ${key} to: ${targets.join(', ')}`);
    }
}

module.exports = { IntegrationBuilder };
