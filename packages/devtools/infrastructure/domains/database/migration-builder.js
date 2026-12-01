/**
 * Migration Infrastructure Builder
 * 
 * Domain Layer - Hexagonal Architecture
 * 
 * Responsible for:
 * - SQS queue for migration jobs
 * - Migration worker Lambda function (triggered by SQS)
 * - Migration router Lambda function (HTTP API)
 * - IAM permissions for SQS
 * 
 * Only creates infrastructure when PostgreSQL is enabled.
 * MongoDB uses `db push` which doesn't require migration queue/worker.
 */

const { InfrastructureBuilder, ValidationResult } = require('../shared/base-builder');
const { isScopedEnvironmentActive } = require('../shared/function-environments');
const { nestedNodeModulesExcludes } = require('../shared/utilities/nested-node-modules');
const {
    resolveLambdaArchitecture,
    PRISMA_ENGINES_PACKAGE_DIR,
    prismaEngineFileNames,
    foreignPrismaEngineExcludes,
} = require('../shared/lambda-architectures');
const { MigrationResourceResolver } = require('./migration-resolver');
const { createEmptyDiscoveryResult, ResourceOwnership } = require('../shared/types');

class MigrationBuilder extends InfrastructureBuilder {
    constructor() {
        super();
        this.name = 'MigrationBuilder';
    }

    shouldExecute(appDefinition) {
        if (process.env.FRIGG_SKIP_AWS_DISCOVERY === 'true') {
            return false;
        }

        return appDefinition.database?.postgres?.enable !== false;
    }

    getDependencies() {
        return [];
    }

    validate(appDefinition) {
        const result = new ValidationResult();

        return result;
    }

    /**
     * Build migration infrastructure using ownership-based architecture
     */
    async build(appDefinition, discoveredResources) {
        console.log(`\n[${this.name}] Configuring database migration infrastructure...`);

        appDefinition = this.translateLegacyConfig(appDefinition, discoveredResources);

        const usePrismaLayer = appDefinition.usePrismaLambdaLayer !== false;

        const result = {
            functions: {},
            resources: {},
            iamStatements: [],
            environment: {},
        };

        const discovery = discoveredResources._structured || this.convertFlatDiscoveryToStructured(discoveredResources, appDefinition);

        const resolver = new MigrationResourceResolver();
        const decisions = resolver.resolveAll(appDefinition, discovery);

        console.log('\n  📋 Resource Ownership Decisions:');
        console.log(`     Bucket: ${decisions.bucket.ownership} - ${decisions.bucket.reason}`);
        console.log(`     Queue: ${decisions.queue.ownership} - ${decisions.queue.reason}`);

        await this.buildFromDecisions(decisions, appDefinition, discoveredResources, result, usePrismaLayer);

        console.log(`[${this.name}] ✅ Migration infrastructure configuration completed`);
        return result;
    }

    /**
     * Convert flat discovery to structured discovery
     * Provides backwards compatibility for tests
     */
    convertFlatDiscoveryToStructured(flatDiscovery, appDefinition = {}) {
        const discovery = createEmptyDiscoveryResult();

        if (!flatDiscovery) {
            return discovery;
        }

        const isManagedIsolated = appDefinition.managementMode === 'managed' &&
                                   (appDefinition.vpcIsolation === 'isolated' || !appDefinition.vpcIsolation);
        const hasExistingStackResources = isManagedIsolated &&
            (flatDiscovery.migrationStatusBucket || flatDiscovery.migrationQueueUrl);

        if (flatDiscovery.fromCloudFormationStack || hasExistingStackResources) {
            discovery.fromCloudFormation = true;
            discovery.stackName = flatDiscovery.stackName || 'assumed-stack';

            let existingLogicalIds = flatDiscovery.existingLogicalIds || [];

            if (hasExistingStackResources && existingLogicalIds.length === 0) {
                if (flatDiscovery.migrationStatusBucket) existingLogicalIds.push('FriggMigrationStatusBucket');
                if (flatDiscovery.migrationQueueUrl) existingLogicalIds.push('DbMigrationQueue');
            }

            existingLogicalIds.forEach(logicalId => {
                let resourceType = '';
                let physicalId = '';

                if (logicalId === 'FriggMigrationStatusBucket') {
                    resourceType = 'AWS::S3::Bucket';
                    physicalId = flatDiscovery.migrationStatusBucket;
                } else if (logicalId === 'DbMigrationQueue') {
                    resourceType = 'AWS::SQS::Queue';
                    physicalId = flatDiscovery.migrationQueueUrl;
                }

                if (physicalId && typeof physicalId === 'string') {
                    discovery.stackManaged.push({
                        logicalId,
                        physicalId,
                        resourceType
                    });
                }
            });
        } else {
            if (flatDiscovery.migrationStatusBucket && typeof flatDiscovery.migrationStatusBucket === 'string') {
                discovery.external.push({
                    physicalId: flatDiscovery.migrationStatusBucket,
                    resourceType: 'AWS::S3::Bucket',
                    source: 'aws-discovery'
                });
            }

            if (flatDiscovery.migrationQueueUrl && typeof flatDiscovery.migrationQueueUrl === 'string') {
                discovery.external.push({
                    physicalId: flatDiscovery.migrationQueueUrl,
                    resourceType: 'AWS::SQS::Queue',
                    source: 'aws-discovery'
                });
            }
        }

        return discovery;
    }

    /**
     * Translate legacy configuration to ownership-based configuration
     * Provides backwards compatibility
     */
    translateLegacyConfig(appDefinition, discoveredResources) {
        if (appDefinition.migration?.ownership) {
            return appDefinition;
        }

        const translated = JSON.parse(JSON.stringify(appDefinition));

        if (!translated.migration) translated.migration = {};
        if (!translated.migration.ownership) {
            translated.migration.ownership = {};
        }

        const globalMode = appDefinition.managementMode || 'discover';
        const vpcIsolation = appDefinition.vpcIsolation || 'shared';

        if (globalMode === 'managed') {
            if (vpcIsolation === 'isolated') {
                const hasStackResources = discoveredResources?.migrationStatusBucket ||
                                         discoveredResources?.migrationQueueUrl;

                if (hasStackResources) {
                    translated.migration.ownership.bucket = 'auto';
                    translated.migration.ownership.queue = 'auto';
                    console.log(`  managementMode='managed' + vpcIsolation='isolated' → stack has migration resources, reusing`);
                } else {
                    translated.migration.ownership.bucket = 'stack';
                    translated.migration.ownership.queue = 'stack';
                    console.log(`  managementMode='managed' + vpcIsolation='isolated' → no stack migration resources, creating new`);
                }
            } else {
                translated.migration.ownership.bucket = 'auto';
                translated.migration.ownership.queue = 'auto';
                console.log(`  managementMode='managed' + vpcIsolation='shared' → discovering migration resources`);
            }
        } else {
            translated.migration.ownership.bucket = 'stack';
            translated.migration.ownership.queue = 'stack';
        }

        return translated;
    }

    /**
     * Build migration resources based on ownership decisions
     */
    async buildFromDecisions(decisions, appDefinition, discoveredResources, result, usePrismaLayer = true) {
        const shouldCreateBucket = decisions.bucket.ownership === ResourceOwnership.STACK;
        const shouldCreateQueue = decisions.queue.ownership === ResourceOwnership.STACK;

        if (shouldCreateBucket && shouldCreateQueue && !decisions.bucket.physicalId && !decisions.queue.physicalId) {
            console.log('  → Creating new migration infrastructure in stack');
            await this.createMigrationInfrastructure(appDefinition, result, usePrismaLayer);
        } else if ((decisions.bucket.ownership === ResourceOwnership.STACK && decisions.bucket.physicalId) ||
                   (decisions.queue.ownership === ResourceOwnership.STACK && decisions.queue.physicalId)) {
            console.log('  → Adding migration definitions to template (existing in stack)');
            await this.createMigrationInfrastructure(appDefinition, result, usePrismaLayer);
        } else {
            console.log('  → Using external migration resources');
            await this.useExternalMigrationResources(decisions, appDefinition, result, usePrismaLayer);
        }
    }

    /**
     * Create Lambda function definitions for database migrations
     * Based on refactor/add-better-support-for-commands branch implementation
     */
    async createFunctionDefinitions(result, usePrismaLayer = true, appDefinition = {}) {
        console.log('  🔍 DEBUG: createFunctionDefinitions called');
        console.log('  🔍 DEBUG: result.functions is:', typeof result.functions, result.functions);
        const architecture = resolveLambdaArchitecture(appDefinition);
        const engineExcludes = foreignPrismaEngineExcludes(architecture.name);
        const engines = prismaEngineFileNames(architecture.prismaBinaryTarget);
        const migrationWorkerPackageConfig = {
            individually: true,
            exclude: [
                ...(usePrismaLayer ? [
                    'node_modules/@prisma/client/**',
                    'node_modules/.prisma/**',
                    'node_modules/@friggframework/core/generated/**',
                ] : []),

                ...nestedNodeModulesExcludes(appDefinition, usePrismaLayer),

                'node_modules/aws-sdk/**',
                'node_modules/@aws-sdk/**',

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

                'node_modules/@friggframework/test/**',
                'node_modules/@friggframework/eslint-config/**',
                'node_modules/@friggframework/prettier-config/**',
                'node_modules/@friggframework/devtools/**',
                'node_modules/@friggframework/serverless-plugin/**',
                'node_modules/jest/**',
                'node_modules/prettier/**',
                'node_modules/eslint/**',

                'node_modules/@friggframework/core/generated/prisma-mongodb/**',
                'node_modules/@friggframework/core/integrations/**',
                'node_modules/@friggframework/core/user/**',

                'node_modules/@friggframework/core/handlers/routers/auth.js',
                'node_modules/@friggframework/core/handlers/routers/health.js',
                'node_modules/@friggframework/core/handlers/routers/user.js',
                'node_modules/@friggframework/core/handlers/routers/websocket.js',
                'node_modules/@friggframework/core/handlers/routers/integration-*.js',
                'node_modules/@friggframework/core/handlers/workers/integration-*.js',

                '**/query-engine-darwin*',
                '**/schema-engine-darwin*',
                '**/libquery_engine-darwin*',
                '**/*-darwin-arm64*',
                '**/*-darwin*',
                ...engineExcludes,

                '**/runtime/*.wasm',

                '**/*.map',
                '**/*.md',
                '**/LICENSE*',
                '**/*.d.ts',
                '**/*.d.mts',
                '**/examples/**',
                '**/docs/**',
                'src/**',
                'test/**',
                'layers/**',
                'coverage/**',
                'deploy.log',
                '.env.backup',
                'docker-compose.yml',
                'jest.config.js',
                'jest.unit.config.js',
                'package-lock.json',
                '**/*.test.js',
                '**/*.spec.js',
                '**/.claude-flow/**',
                '**/.swarm/**',
            ],
        };

        const migrationRouterPackageConfig = {
            individually: true,
            exclude: [
                ...(usePrismaLayer ? [
                    'node_modules/@prisma/client/**',
                    'node_modules/.prisma/**',
                    'node_modules/@friggframework/core/generated/**',
                ] : []),

                ...(usePrismaLayer ? ['node_modules/prisma/**'] : []),

                ...nestedNodeModulesExcludes(appDefinition, usePrismaLayer),

                'node_modules/aws-sdk/**',
                'node_modules/@aws-sdk/**',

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

                'node_modules/@friggframework/test/**',
                'node_modules/@friggframework/eslint-config/**',
                'node_modules/@friggframework/prettier-config/**',
                'node_modules/@friggframework/devtools/**',
                'node_modules/@friggframework/serverless-plugin/**',
                'node_modules/jest/**',
                'node_modules/prettier/**',
                'node_modules/eslint/**',

                'node_modules/@friggframework/core/generated/prisma-mongodb/**',
                'node_modules/@friggframework/core/integrations/**',
                'node_modules/@friggframework/core/user/**',

                'node_modules/@friggframework/core/handlers/routers/auth.js',
                'node_modules/@friggframework/core/handlers/routers/health.js',
                'node_modules/@friggframework/core/handlers/routers/user.js',
                'node_modules/@friggframework/core/handlers/routers/websocket.js',
                'node_modules/@friggframework/core/handlers/routers/integration-*.js',
                'node_modules/@friggframework/core/handlers/workers/**',

                '**/query-engine-darwin*',
                '**/schema-engine-darwin*',
                '**/libquery_engine-darwin*',
                '**/*-darwin-arm64*',
                '**/*-darwin*',
                ...engineExcludes,

                '**/runtime/*.wasm',
                '**/*.wasm*',

                '**/*.map',
                '**/*.md',
                '**/LICENSE*',
                '**/*.d.ts',
                '**/*.d.mts',
                '**/test/**',
                '**/tests/**',
                '**/__tests__/**',
                '**/examples/**',
                '**/docs/**',
                'src/**',
                'test/**',
                'layers/**',
                'coverage/**',
                'deploy.log',
                '.env.backup',
                'docker-compose.yml',
                'jest.config.js',
                'jest.unit.config.js',
                'package-lock.json',
                '**/*.test.js',
                '**/*.spec.js',
                '**/.claude-flow/**',
                '**/.swarm/**',
            ],
        };

        console.log('  🔍 DEBUG: About to create dbMigrationWorker...');
        result.functions.dbMigrationWorker = {
            handler: 'node_modules/@friggframework/core/handlers/workers/db-migration.handler',
            ...(usePrismaLayer && { layers: [{ Ref: 'PrismaLambdaLayer' }] }),
            skipEsbuild: true,
            timeout: 900,
            memorySize: 1024,
            reservedConcurrency: 1,
            description: 'Database migration worker (triggered by SQS queue)',
            package: migrationWorkerPackageConfig,
            environment: {
                PRISMA_SCHEMA_ENGINE_BINARY: `/var/task/${PRISMA_ENGINES_PACKAGE_DIR}/${engines.schemaEngine}`,
                PRISMA_QUERY_ENGINE_LIBRARY: `/var/task/${PRISMA_ENGINES_PACKAGE_DIR}/${engines.queryEngineLibrary}`,
            },
            events: [
                {
                    sqs: {
                        arn: { 'Fn::GetAtt': ['DbMigrationQueue', 'Arn'] },
                        batchSize: 1,
                    },
                },
            ],
        };
        console.log('  ✓ Created dbMigrationWorker function');
        console.log('  🔍 DEBUG: result.functions.dbMigrationWorker is:', !!result.functions.dbMigrationWorker);

        console.log('  🔍 DEBUG: About to create dbMigrationRouter...');
        result.functions.dbMigrationRouter = {
            handler: 'node_modules/@friggframework/core/handlers/routers/db-migration.handler',
            skipEsbuild: true,
            timeout: 30,
            memorySize: 512,
            description: 'Database migration HTTP API (POST to trigger, GET to check status)',
            package: migrationRouterPackageConfig,
            environment: {
            },
            events: [
                {
                    httpApi: {
                        path: '/admin/db-migrate/status',
                        method: 'GET',
                    },
                },
                { httpApi: { path: '/admin/db-migrate', method: 'POST' } },
                {
                    httpApi: {
                        path: '/admin/db-migrate/resolve',
                        method: 'POST',
                    },
                },
                {
                    httpApi: {
                        path: '/admin/db-migrate/{processId}',
                        method: 'GET',
                    },
                },
            ],
        };
        console.log('  ✓ Created dbMigrationRouter function');

        if (!result.functions.dbMigrationRouter.environment) {
            result.functions.dbMigrationRouter.environment = {};
        }
        result.functions.dbMigrationRouter.environment.WORKER_FUNCTION_NAME = {
            Ref: 'DbMigrationWorkerLambdaFunction',
        };
        console.log('  ✓ Added WORKER_FUNCTION_NAME environment variable to router');
        console.log('  🔍 DEBUG: result.functions keys:', Object.keys(result.functions));
        console.log('  🔍 DEBUG: Exiting createFunctionDefinitions');
    }

    /**
     * Create migration infrastructure CloudFormation resources
     * Creates S3 bucket, SQS queue, and Lambda function definitions
     */
    async createMigrationInfrastructure(appDefinition, result, usePrismaLayer = true) {
        console.log('  🔍 DEBUG: createMigrationInfrastructure called');
        console.log('  🔍 DEBUG: result object before createFunctionDefinitions:', Object.keys(result));

        await this.createFunctionDefinitions(result, usePrismaLayer, appDefinition);

        console.log('  🔍 DEBUG: result.functions after createFunctionDefinitions:', Object.keys(result.functions || {}));

        result.resources.FriggMigrationStatusBucket = {
            Type: 'AWS::S3::Bucket',
            DeletionPolicy: 'Retain',
            UpdateReplacePolicy: 'Retain',
            Properties: {
                VersioningConfiguration: {
                    Status: 'Enabled',
                },
                LifecycleConfiguration: {
                    Rules: [
                        {
                            Id: 'DeleteOldMigrations',
                            Status: 'Enabled',
                            ExpirationInDays: 90,
                        },
                    ],
                },
                PublicAccessBlockConfiguration: {
                    BlockPublicAcls: true,
                    BlockPublicPolicy: true,
                    IgnorePublicAcls: true,
                    RestrictPublicBuckets: true,
                },
                Tags: [
                    { Key: 'ManagedBy', Value: 'Frigg' },
                    { Key: 'Purpose', Value: 'MigrationStatusTracking' },
                ],
            },
        };

        console.log('  ✓ Created FriggMigrationStatusBucket resource');

        result.resources.DbMigrationQueue = {
            Type: 'AWS::SQS::Queue',
            Properties: {
                QueueName: '${self:service}-${self:provider.stage}-DbMigrationQueue',
                VisibilityTimeout: 900,
                MessageRetentionPeriod: 1209600,
                ReceiveMessageWaitTimeSeconds: 20,
            },
        };

        console.log('  ✓ Created DbMigrationQueue resource');

        const migrationEnvironment = {
            S3_BUCKET_NAME: { Ref: 'FriggMigrationStatusBucket' },
            MIGRATION_STATUS_BUCKET: { Ref: 'FriggMigrationStatusBucket' },
            DB_MIGRATION_QUEUE_URL: { Ref: 'DbMigrationQueue' },
        };

        if (isScopedEnvironmentActive(appDefinition)) {
            result.functionEnvironments = result.functionEnvironments || {};
            for (const fnName of ['dbMigrationRouter', 'dbMigrationWorker']) {
                result.functionEnvironments[fnName] = {
                    ...result.functionEnvironments[fnName],
                    ...migrationEnvironment,
                };
            }
        } else {
            Object.assign(result.environment, migrationEnvironment);
        }

        result.environment.DB_TYPE = 'postgresql';

        console.log('  ✓ Added S3_BUCKET_NAME, DB_MIGRATION_QUEUE_URL, and DB_TYPE environment variables');

        result.iamStatements.push({
            Effect: 'Allow',
            Action: [
                'sqs:SendMessage',
                'sqs:GetQueueUrl',
                'sqs:GetQueueAttributes',
            ],
            Resource: { 'Fn::GetAtt': ['DbMigrationQueue', 'Arn'] },
        });

        console.log('  ✓ Added SQS IAM permissions');

        result.iamStatements.push({
            Effect: 'Allow',
            Action: [
                's3:PutObject',
                's3:GetObject',
                's3:DeleteObject',
            ],
            Resource: {
                'Fn::Join': [
                    '',
                    [
                        { 'Fn::GetAtt': ['FriggMigrationStatusBucket', 'Arn'] },
                        '/migrations/*',
                    ],
                ],
            },
        });

        result.iamStatements.push({
            Effect: 'Allow',
            Action: ['s3:ListBucket'],
            Resource: { 'Fn::GetAtt': ['FriggMigrationStatusBucket', 'Arn'] },
        });

        console.log('  ✓ Added S3 IAM permissions for migration status tracking');

        result.iamStatements.push({
            Effect: 'Allow',
            Action: ['lambda:InvokeFunction'],
            Resource: {
                'Fn::Sub': 'arn:aws:lambda:${AWS::Region}:${AWS::AccountId}:function:${AWS::StackName}-dbMigrationWorker',
            },
        });

        console.log('  ✓ Added Lambda invocation permissions for router → worker');
    }

    /**
     * Use external migration resources (S3 bucket and SQS queue)
     * Only references external resources - Lambda functions are defined in serverless.yml
     */
    async useExternalMigrationResources(decisions, appDefinition, result, usePrismaLayer = true) {
        const bucketName = decisions.bucket.physicalId;
        if (!bucketName) {
            throw new Error('External bucket specified but no migrationStatusBucket discovered');
        }

        const queueUrl = decisions.queue.physicalId;
        if (!queueUrl) {
            throw new Error('External queue specified but no migrationQueueUrl discovered');
        }

        console.log(`  ✓ Using external S3 bucket: ${bucketName}`);
        console.log(`  ✓ Using external SQS queue: ${queueUrl}`);

        const queueArn = queueUrl.replace('https://sqs.', 'arn:aws:sqs:')
                                  .replace('.amazonaws.com/', ':')
                                  .replace(/\//g, ':');

        const migrationEnvironment = {
            S3_BUCKET_NAME: bucketName,
            MIGRATION_STATUS_BUCKET: bucketName,
            DB_MIGRATION_QUEUE_URL: queueUrl,
        };

        if (isScopedEnvironmentActive(appDefinition)) {
            result.functionEnvironments = result.functionEnvironments || {};
            for (const fnName of ['dbMigrationRouter', 'dbMigrationWorker']) {
                result.functionEnvironments[fnName] = {
                    ...result.functionEnvironments[fnName],
                    ...migrationEnvironment,
                };
            }
        } else {
            Object.assign(result.environment, migrationEnvironment);
        }

        result.environment.DB_TYPE = 'postgresql';

        console.log('  ✓ Added S3_BUCKET_NAME, DB_MIGRATION_QUEUE_URL, and DB_TYPE environment variables');

        result.iamStatements.push({
            Effect: 'Allow',
            Action: [
                'sqs:SendMessage',
                'sqs:GetQueueUrl',
                'sqs:GetQueueAttributes',
            ],
            Resource: queueArn,
        });

        console.log('  ✓ Added SQS IAM permissions');

        const bucketArn = `arn:aws:s3:::${bucketName}`;
        result.iamStatements.push({
            Effect: 'Allow',
            Action: [
                's3:PutObject',
                's3:GetObject',
                's3:DeleteObject',
            ],
            Resource: `${bucketArn}/migrations/*`,
        });

        result.iamStatements.push({
            Effect: 'Allow',
            Action: ['s3:ListBucket'],
            Resource: bucketArn,
        });

        console.log('  ✓ Added S3 IAM permissions for migration status tracking');

        result.iamStatements.push({
            Effect: 'Allow',
            Action: ['lambda:InvokeFunction'],
            Resource: {
                'Fn::Sub': 'arn:aws:lambda:${AWS::Region}:${AWS::AccountId}:function:${AWS::StackName}-dbMigrationWorker',
            },
        });

        console.log('  ✓ Added Lambda invocation permissions for router → worker');
    }
}

module.exports = {
    MigrationBuilder,
};

