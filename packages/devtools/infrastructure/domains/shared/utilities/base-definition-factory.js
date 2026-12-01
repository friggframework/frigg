/**
 * Base Serverless Definition Factory
 * 
 * Utility Layer - Hexagonal Architecture
 * 
 * Creates the base serverless.yml configuration with core functions,
 * resources, plugins, and provider settings.
 */

const { buildEnvironment } = require('../environment-builder');
const { nestedNodeModulesExcludes } = require('./nested-node-modules');
const { buildLoggingProviderConfig } = require('./logging-config');
const {
    resolveLambdaArchitecture,
    bundledPrismaEngineExcludes,
} = require('../lambda-architectures');

/**
 * Create base serverless definition with core functions and resources
 * 
 * This creates the foundation serverless configuration that all
 * Frigg applications need, including:
 * - Core Lambda functions (auth, user, health, dbMigrate)
 * - Error handling infrastructure (SQS, SNS, CloudWatch)
 * - Prisma Lambda Layer (optional)
 * - Base plugins and esbuild configuration
 * 
 * @param {Object} AppDefinition - Application definition
 * @param {Object} appEnvironmentVars - Environment variables from app definition
 * @param {Object} discoveredResources - AWS resources discovered during build
 * @param {boolean} usePrismaLayer - Whether to use the Prisma Lambda Layer (default true)
 * @returns {Object} Base serverless definition
 */
function createBaseDefinition(
    AppDefinition,
    appEnvironmentVars,
    discoveredResources,
    usePrismaLayer = true
) {
    const region = process.env.AWS_REGION || 'us-east-1';
    const loggingConfig = buildLoggingProviderConfig(AppDefinition.logging);
    const architecture = resolveLambdaArchitecture(AppDefinition);
    const bundledEngineExcludes = bundledPrismaEngineExcludes(AppDefinition, usePrismaLayer);

    // Package config for handlers that skip esbuild (need node_modules dependencies)
    // Include backend src/ and index.js since handlers load the app definition
    const skipEsbuildPackageConfig = {
        include: [
            ...(AppDefinition.database?.documentDB?.tlsCAFile 
                ? [AppDefinition.database.documentDB.tlsCAFile.replace(/^\.\//, '')] 
                : []),
        ],
        exclude: [
            ...(usePrismaLayer ? [
                'node_modules/@prisma/**',
                'node_modules/.prisma/**',
                'node_modules/prisma/**',
                'node_modules/@friggframework/core/generated/**',
            ] : []),
            ...bundledEngineExcludes,

            'node_modules/aws-sdk/**',
            'node_modules/@aws-sdk/**',

            'node_modules/@friggframework/test/**',
            'node_modules/@friggframework/eslint-config/**',
            'node_modules/@friggframework/prettier-config/**',
            'node_modules/jest/**',
            'node_modules/prettier/**',
            'node_modules/eslint/**',

            ...nestedNodeModulesExcludes(AppDefinition, usePrismaLayer),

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

            '.env',
            '.env.*',
            '.env.local',
            '.env.*.local',
            '**/.env',
            '**/.env.*',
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

            'test/**',
            'layers/**',
            'coverage/**',
            '**/*.test.js',
            '**/*.spec.js',
            '**/.claude-flow/**',
            '**/.swarm/**',
        ],
    };

    const functionPackageConfig = {
        exclude: [
            'node_modules/aws-sdk/**',
            'node_modules/@aws-sdk/**',

            ...(usePrismaLayer ? [
                'node_modules/@prisma/**',
                'node_modules/.prisma/**',
                'node_modules/prisma/**',
                'node_modules/@friggframework/core/generated/**',
            ] : []),
            ...bundledEngineExcludes,

            // Exclude nested node_modules from symlinked frigg packages (for npm link development)
            'node_modules/@friggframework/core/node_modules/**',
            'node_modules/@friggframework/devtools/node_modules/**',

            '.env',
            '.env.*',
            '.env.local',
            '.env.*.local',
            '**/.env',
            '**/.env.*',

            'coverage/**',
            'test/**',
            'src/**',
            'layers/**',
            '**/*.test.js',
            '**/*.spec.js',
            '.git/**',
            '.github/**',

            '**/.claude-flow/**',
            '**/.swarm/**',
            '**/CLAUDE.md',
            '**/README.md',
            '**/*.md',

            'node_modules/@friggframework/core/.eslintrc.json',
            'node_modules/@friggframework/core/.gitignore',
            'node_modules/@friggframework/core/jest.config.js',
            'node_modules/@friggframework/core/CHANGELOG.md',
        ],
    };

    return {
        frameworkVersion: loggingConfig.frameworkVersion || '>=3.17.0',
        service: AppDefinition.name || 'create-frigg-app',
        package: {
            individually: true,
        },
        useDotenv: process.argv.includes('offline'),
        provider: {
            name: AppDefinition.provider || 'aws',
            ...(process.env.AWS_PROFILE && { profile: process.env.AWS_PROFILE }),
            runtime: 'nodejs22.x',
            ...(architecture.explicit && { architecture: architecture.name }),
            timeout: 29,
            region,
            stage: '${opt:stage}',
            environment: buildEnvironment(appEnvironmentVars, discoveredResources),
            iamRoleStatements: [
                {
                    Effect: 'Allow',
                    Action: ['sns:Publish'],
                    Resource: { Ref: 'InternalErrorBridgeTopic' },
                },
                {
                    Effect: 'Allow',
                    Action: [
                        'sqs:SendMessage',
                        'sqs:SendMessageBatch',
                        'sqs:GetQueueUrl',
                        'sqs:GetQueueAttributes',
                        'sqs:ChangeMessageVisibility',
                    ],
                    Resource: [
                        { 'Fn::GetAtt': ['InternalErrorQueue', 'Arn'] },
                        {
                            'Fn::Join': [
                                ':',
                                [
                                    'arn:aws:sqs:${self:provider.region}:*:${self:service}--${self:provider.stage}-*Queue',
                                ],
                            ],
                        },
                    ],
                },
            ],
            httpApi: {
                payload: '2.0',
                cors: {
                    allowedOrigins: ['*'],
                    allowedHeaders: ['*'],
                    allowedMethods: ['*'],
                    allowCredentials: false,
                },
                name: '${opt:stage, "dev"}-${self:service}',
                disableDefaultEndpoint: false,
            },
            ...loggingConfig.provider,
        },
        plugins: [
            'serverless-esbuild',
            ...(process.argv.includes('offline') ? ['serverless-dotenv-plugin'] : []),
            'serverless-offline-sqs',
            'serverless-offline',
            '@friggframework/serverless-plugin',
        ],
        custom: {
            esbuild: {
                bundle: true,
                minify: true,
                sourcemap: true,
                target: 'node22',
                platform: 'node',
                format: 'cjs',
                external: [
                    '@aws-sdk/*',
                    'aws-sdk',
                    ...(usePrismaLayer ? [
                        '@prisma/client',
                        'prisma',
                        '.prisma/*',
                    ] : []),
                ],
                packager: 'npm',
                keepNames: true,
                keepOutputDirectory: true,
                exclude: [
                    'aws-sdk',
                    '@aws-sdk/*',
                    ...(usePrismaLayer ? [
                        '@prisma/client',
                        'prisma',
                    ] : []),
                ],
                // Reduce file scanning overhead - tell esbuild to skip these during watch/scan but still bundle them
                watch: {
                    ignore: ['node_modules/@aws-sdk/**', 'node_modules/@babel/**', 'node_modules/@smithy/**']
                },
            },
            'serverless-offline': {
                httpPort: 3001,
                lambdaPort: 4001,
                websocketPort: 3002,
                location: '.',
                skipCacheInvalidation: false,
            },
            'serverless-offline-sqs': {
                autoCreate: false,
                apiVersion: '2012-11-05',
                endpoint: 'http://localhost:4566',
                region,
                accessKeyId: 'root',
                secretAccessKey: 'root',
                skipCacheInvalidation: false,
            },
        },
        functions: {
            auth: {
                handler: 'node_modules/@friggframework/core/handlers/routers/auth.handler',
                ...(usePrismaLayer && { layers: [{ Ref: 'PrismaLambdaLayer' }] }),
                skipEsbuild: true,
                package: skipEsbuildPackageConfig,
                events: [
                    { httpApi: { path: '/api/integrations', method: 'ANY' } },
                    {
                        httpApi: {
                            path: '/api/integrations/{proxy+}',
                            method: 'ANY',
                        },
                    },
                    { httpApi: { path: '/api/authorize', method: 'ANY' } },
                    { httpApi: { path: '/api/entity', method: 'ANY' } },
                    {
                        httpApi: {
                            path: '/api/entity/{proxy+}',
                            method: 'ANY',
                        },
                    },
                    { httpApi: { path: '/api/entities', method: 'ANY' } },
                    {
                        httpApi: {
                            path: '/api/entities/{proxy+}',
                            method: 'ANY',
                        },
                    },
                ],
            },
            user: {
                handler: 'node_modules/@friggframework/core/handlers/routers/user.handler',
                ...(usePrismaLayer && { layers: [{ Ref: 'PrismaLambdaLayer' }] }),
                skipEsbuild: true,
                package: skipEsbuildPackageConfig,
                events: [{ httpApi: { path: '/user/{proxy+}', method: 'ANY' } }],
            },
            health: {
                handler: 'node_modules/@friggframework/core/handlers/routers/health.handler',
                ...(usePrismaLayer && { layers: [{ Ref: 'PrismaLambdaLayer' }] }),
                skipEsbuild: true,
                package: skipEsbuildPackageConfig,
                events: [
                    { httpApi: { path: '/health', method: 'GET' } },
                    { httpApi: { path: '/health/{proxy+}', method: 'GET' } },
                ],
            },
            // Reporting is an admin operation (ADR-010): the report router runs on the admin-scripts Lambda, not as a standalone function here.
        },
        layers: usePrismaLayer ? {
            prisma: {
                path: 'layers/prisma',
                name: '${self:service}-prisma-${sls:stage}',
                description: 'Prisma runtime client only (NO CLI) with the query engine for the deployed Lambda architecture (~10-15MB). CLI packaged separately in dbMigrate function.',
                compatibleRuntimes: ['nodejs20.x', 'nodejs22.x'],
                ...(architecture.explicit && {
                    compatibleArchitectures: [architecture.name],
                }),
                retain: false,
            },
        } : {},
        resources: {
            Resources: {
                InternalErrorQueue: {
                    Type: 'AWS::SQS::Queue',
                    Properties: {
                        QueueName:
                            '${self:service}-internal-error-queue-${self:provider.stage}',
                        MessageRetentionPeriod: 300,
                    },
                },
                InternalErrorBridgeTopic: {
                    Type: 'AWS::SNS::Topic',
                    Properties: {
                        Subscription: [
                            {
                                Protocol: 'sqs',
                                Endpoint: {
                                    'Fn::GetAtt': ['InternalErrorQueue', 'Arn'],
                                },
                            },
                        ],
                    },
                },
                InternalErrorBridgePolicy: {
                    Type: 'AWS::SQS::QueuePolicy',
                    Properties: {
                        Queues: [{ Ref: 'InternalErrorQueue' }],
                        PolicyDocument: {
                            Version: '2012-10-17',
                            Statement: [
                                {
                                    Sid: 'Allow Dead Letter SNS to publish to SQS',
                                    Effect: 'Allow',
                                    Principal: { Service: 'sns.amazonaws.com' },
                                    Resource: {
                                        'Fn::GetAtt': [
                                            'InternalErrorQueue',
                                            'Arn',
                                        ],
                                    },
                                    Action: [
                                        'SQS:SendMessage',
                                        'SQS:SendMessageBatch',
                                    ],
                                    Condition: {
                                        ArnEquals: {
                                            'aws:SourceArn': {
                                                Ref: 'InternalErrorBridgeTopic',
                                            },
                                        },
                                    },
                                },
                            ],
                        },
                    },
                },
                ApiGatewayAlarm5xx: {
                    Type: 'AWS::CloudWatch::Alarm',
                    Properties: {
                        AlarmDescription: 'API Gateway 5xx Errors',
                        Namespace: 'AWS/ApiGateway',
                        MetricName: '5xx',
                        Statistic: 'Sum',
                        Threshold: 0,
                        ComparisonOperator: 'GreaterThanThreshold',
                        EvaluationPeriods: 1,
                        Period: 60,
                        AlarmActions: [{ Ref: 'InternalErrorBridgeTopic' }],
                        Dimensions: [
                            { Name: 'ApiId', Value: { Ref: 'HttpApi' } },
                        ],
                    },
                },
            },
        },
    };
}

module.exports = {
    createBaseDefinition,
};

