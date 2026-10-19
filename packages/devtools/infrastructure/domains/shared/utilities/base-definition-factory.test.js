/**
 * Tests for Base Definition Factory
 * 
 * Tests creation of base serverless configuration
 */

const { createBaseDefinition } = require('./base-definition-factory');
const { itBundlesOnlyTheTargetPrismaEngine } = require('../../../__tests__/helpers/bundled-prisma-engine-excludes');

describe('Base Definition Factory', () => {
    beforeEach(() => {
        delete process.env.AWS_REGION;
        delete process.env.AWS_PROFILE;
    });

    describe('createBaseDefinition()', () => {
        it('should create base serverless definition with minimal app definition', () => {
            const appDefinition = {
                name: 'test-app',
            };
            const appEnvironmentVars = {};
            const discoveredResources = {};

            const result = createBaseDefinition(appDefinition, appEnvironmentVars, discoveredResources);

            expect(result.service).toBe('test-app');
            expect(result.frameworkVersion).toBe('>=3.17.0');
            expect(result.provider.name).toBe('aws');
            expect(result.provider.runtime).toBe('nodejs22.x');
            expect(result.provider.timeout).toBe(29);
            expect(result.provider.stage).toBe('${opt:stage}');
        });

        it('should default service name to create-frigg-app', () => {
            const result = createBaseDefinition({}, {}, {});

            expect(result.service).toBe('create-frigg-app');
        });

        it('should use custom provider if specified', () => {
            const appDefinition = {
                provider: 'custom-provider',
            };

            const result = createBaseDefinition(appDefinition, {}, {});

            expect(result.provider.name).toBe('custom-provider');
        });

        it('should use AWS_REGION environment variable', () => {
            process.env.AWS_REGION = 'eu-west-1';

            const result = createBaseDefinition({}, {}, {});

            expect(result.provider.region).toBe('eu-west-1');
            expect(result.custom['serverless-offline-sqs'].region).toBe('eu-west-1');
        });

        it('should default to us-east-1 region', () => {
            delete process.env.AWS_REGION;

            const result = createBaseDefinition({}, {}, {});

            expect(result.provider.region).toBe('us-east-1');
        });

        it('should include AWS_PROFILE if set', () => {
            process.env.AWS_PROFILE = 'my-profile';

            const result = createBaseDefinition({}, {}, {});

            expect(result.provider.profile).toBe('my-profile');
        });

        it('should not include AWS_PROFILE if not set', () => {
            delete process.env.AWS_PROFILE;

            const result = createBaseDefinition({}, {}, {});

            expect(result.provider.profile).toBeUndefined();
        });

        it('should include core Lambda functions', () => {
            const result = createBaseDefinition({}, {}, {});

            expect(result.functions.auth).toBeDefined();
            expect(result.functions.user).toBeDefined();
            expect(result.functions.health).toBeDefined();
            // dbMigrate removed - MigrationBuilder now handles migration infrastructure
            expect(result.functions.dbMigrate).toBeUndefined();
        });

        it('should configure auth function correctly', () => {
            const result = createBaseDefinition({}, {}, {});

            expect(result.functions.auth.handler).toBe('node_modules/@friggframework/core/handlers/routers/auth.handler');
            expect(result.functions.auth.layers).toEqual([{ Ref: 'PrismaLambdaLayer' }]);
            expect(
                result.functions.auth.events.map(
                    (e) => `${e.httpApi.method} ${e.httpApi.path}`
                )
            ).toEqual([
                // v1 (deprecated, ADR-053)
                'ANY /api/integrations',
                'ANY /api/integrations/{proxy+}',
                'ANY /api/authorize',
                'ANY /api/entity',
                'ANY /api/entity/{proxy+}',
                'ANY /api/entities/{proxy+}',
                // v2, per resource: never ANY /api/v2/{proxy+}, which would
                // shadow /api/v2/reports on the admin-scripts Lambda
                'ANY /api/v2/integrations',
                'ANY /api/v2/integrations/{proxy+}',
                'ANY /api/v2/entities',
                'ANY /api/v2/entities/{proxy+}',
                'ANY /api/v2/credentials',
                'ANY /api/v2/credentials/{proxy+}',
                'ANY /api/v2/authorize',
            ]);
        });

        it('takes the Management API routes from the core route registry', () => {
            const { getGatewayRoutes } = require('@friggframework/core/management-api/route-registry');
            const result = createBaseDefinition({}, {}, {});
            const declared = (fn) =>
                result.functions[fn].events
                    .map((e) => `${e.httpApi.method} ${e.httpApi.path}`)
                    .filter((route) => route.includes('/api/'));
            const registry = (fn) =>
                getGatewayRoutes()
                    .filter((r) => r.function === fn)
                    .map((r) => `${r.method} ${r.path}`);
            expect(declared('auth')).toEqual(registry('auth'));
            expect(declared('health')).toEqual(registry('health'));
        });

        it('serves /api/meta from the DB-free health function', () => {
            const result = createBaseDefinition({}, {}, {});
            expect(
                result.functions.health.events.map((e) => `${e.httpApi.method} ${e.httpApi.path}`)
            ).toEqual([
                'GET /health',
                'GET /health/{proxy+}',
                'GET /api/meta',
                'GET /api/meta/{proxy+}',
                // Redirects to /api/meta/openapi/v2.json (ADR-053 docs path)
                'GET /api/docs',
            ]);
        });

        it('routes each core extension admin path (and below) to the auth function', () => {
            const result = createBaseDefinition(
                {
                    coreExtensions: [
                        { name: 'db-credentials', routes: { path: '/admin/oauth-credentials' } },
                        { name: 'no-routes' },
                    ],
                },
                {},
                {}
            );
            const routes = result.functions.auth.events.map(
                (e) => `${e.httpApi.method} ${e.httpApi.path}`
            );
            expect(routes).toContain('ANY /admin/oauth-credentials');
            expect(routes).toContain('ANY /admin/oauth-credentials/{proxy+}');
            // Never a catch-all that would shadow /admin/scripts or /admin/db-migrate.
            expect(routes).not.toContain('ANY /admin/{proxy+}');
            // The HTTP queue route is for hosts without SQS, never AWS.
            expect(JSON.stringify(result.functions)).not.toContain('/admin/queue');
        });

        it('drops the v1 routes when managementApi.v1 is false, keeping the OAuth redirect', () => {
            const result = createBaseDefinition({ managementApi: { v1: false } }, {}, {});
            const routes = result.functions.auth.events.map(
                (e) => `${e.httpApi.method} ${e.httpApi.path}`
            );
            expect(routes).not.toContain('ANY /api/integrations');
            expect(routes).not.toContain('ANY /api/authorize');
            expect(routes).not.toContain('ANY /api/entity');
            expect(routes).toContain('GET /api/integrations/redirect/{appId}');
            expect(routes).toContain('ANY /api/v2/integrations');
        });

        it('should NOT include legacy dbMigrate function', () => {
            const result = createBaseDefinition({}, {}, {});

            // dbMigrate is legacy - MigrationBuilder handles migration infrastructure
            expect(result.functions.dbMigrate).toBeUndefined();
        });

        it('should include Prisma Lambda Layer', () => {
            const result = createBaseDefinition({}, {}, {});

            expect(result.layers.prisma).toBeDefined();
            expect(result.layers.prisma.path).toBe('layers/prisma');
            expect(result.layers.prisma.description).toContain('runtime client only');
        });

        it('should include error handling resources', () => {
            const result = createBaseDefinition({}, {}, {});

            expect(result.resources.Resources.InternalErrorQueue).toBeDefined();
            expect(result.resources.Resources.InternalErrorBridgeTopic).toBeDefined();
            expect(result.resources.Resources.InternalErrorBridgePolicy).toBeDefined();
            expect(result.resources.Resources.ApiGatewayAlarm5xx).toBeDefined();
        });

        it('alarms on the HTTP API 5xx metric of the API osls creates', () => {
            // The Frigg functions use `httpApi` events, so osls creates an
            // API Gateway v2 HTTP API (logical ID HttpApi) with only the
            // `$default` stage. HTTP APIs publish `5xx` (REST APIs publish
            // `5XXError`) with the ApiId dimension; a Stage dimension set to
            // the deploy stage name would never match `$default`.
            const result = createBaseDefinition({}, {}, {});
            const usesHttpApi = Object.values(result.functions).some((fn) =>
                (fn.events || []).some((event) => event.httpApi)
            );
            expect(usesHttpApi).toBe(true);

            const alarm = result.resources.Resources.ApiGatewayAlarm5xx;
            expect(alarm.Properties).toMatchObject({
                Namespace: 'AWS/ApiGateway',
                MetricName: '5xx',
                Dimensions: [{ Name: 'ApiId', Value: { Ref: 'HttpApi' } }],
                AlarmActions: [{ Ref: 'InternalErrorBridgeTopic' }],
            });
        });

        it('should include base IAM permissions', () => {
            const result = createBaseDefinition({}, {}, {});

            const snsPermission = result.provider.iamRoleStatements.find(
                stmt => stmt.Action.includes('sns:Publish')
            );
            expect(snsPermission).toBeDefined();

            const sqsPermission = result.provider.iamRoleStatements.find(
                stmt => stmt.Action.includes('sqs:SendMessage')
            );
            expect(sqsPermission).toBeDefined();
        });

        it('should let a function extend the visibility timeout of a message on an integration queue', () => {
            const result = createBaseDefinition({}, {}, {});

            const sqsPermission = result.provider.iamRoleStatements.find(
                (stmt) => stmt.Action.includes('sqs:SendMessage')
            );
            expect(sqsPermission.Action).toContain(
                'sqs:ChangeMessageVisibility'
            );
            expect(JSON.stringify(sqsPermission.Resource)).toContain('*Queue');
        });

        it('should include required plugins', () => {
            const result = createBaseDefinition({}, {}, {});

            expect(result.plugins).toContain('serverless-esbuild');
            // serverless-dotenv-plugin is conditionally loaded only in offline mode
            expect(result.plugins).toContain('serverless-offline-sqs');
            expect(result.plugins).toContain('serverless-offline');
            expect(result.plugins).toContain('@friggframework/serverless-plugin');
        });

        it('should configure esbuild correctly', () => {
            const result = createBaseDefinition({}, {}, {});

            expect(result.custom.esbuild.bundle).toBe(true);
            expect(result.custom.esbuild.minify).toBe(true);
            expect(result.custom.esbuild.target).toBe('node22');
            expect(result.custom.esbuild.external).toContain('@aws-sdk/*');
            expect(result.custom.esbuild.external).toContain('@prisma/client');
        });

        it('should configure CORS for HTTP API', () => {
            const result = createBaseDefinition({}, {}, {});

            expect(result.provider.httpApi.cors.allowedOrigins).toEqual(['*']);
            expect(result.provider.httpApi.cors.allowedMethods).toEqual(['*']);
        });

        it('should merge app environment variables', () => {
            const appEnvironmentVars = {
                API_KEY: "${env:API_KEY, ''}",
                CUSTOM_VAR: "${env:CUSTOM_VAR, ''}",
            };

            const result = createBaseDefinition({}, appEnvironmentVars, {});

            expect(result.provider.environment.API_KEY).toBe("${env:API_KEY, ''}");
            expect(result.provider.environment.CUSTOM_VAR).toBe("${env:CUSTOM_VAR, ''}");
        });

        it('should add standard Frigg environment variables', () => {
            const result = createBaseDefinition({}, {}, {});

            expect(result.provider.environment.FRIGG_STACK).toBe('${self:service}');
            expect(result.provider.environment.FRIGG_STAGE).toBe('${self:provider.stage}');
            expect(result.provider.environment.FRIGG_REGION).toBe('${self:provider.region}');
        });

        it('should add KMS key ARN from discovered resources', () => {
            const discoveredResources = {
                kmsKeyId: 'arn:aws:kms:us-east-1:123:key/abc',
            };

            const result = createBaseDefinition({}, {}, discoveredResources);

            expect(result.provider.environment.KMS_KEY_ARN).toBe('arn:aws:kms:us-east-1:123:key/abc');
        });

        it('should add database connection info from discovered resources', () => {
            const discoveredResources = {
                auroraClusterEndpoint: 'db.example.com',
                auroraPort: 5432,
            };

            const result = createBaseDefinition({}, {}, discoveredResources);

            expect(result.provider.environment.DATABASE_HOST).toBe('db.example.com');
            expect(result.provider.environment.DATABASE_PORT).toBe('5432');
        });

        it('should add database secret ARN from discovered resources', () => {
            const discoveredResources = {
                databaseSecretArn: 'arn:aws:secretsmanager:us-east-1:123:secret:db',
            };

            const result = createBaseDefinition({}, {}, discoveredResources);

            expect(result.provider.environment.DATABASE_SECRET_ARN).toBe('arn:aws:secretsmanager:us-east-1:123:secret:db');
        });

        it('should configure serverless-offline ports', () => {
            const result = createBaseDefinition({}, {}, {});

            expect(result.custom['serverless-offline'].httpPort).toBe(3001);
            expect(result.custom['serverless-offline'].lambdaPort).toBe(4001);
            expect(result.custom['serverless-offline'].websocketPort).toBe(3002);
        });

        it('should configure serverless-offline-sqs for LocalStack', () => {
            const result = createBaseDefinition({}, {}, {});

            expect(result.custom['serverless-offline-sqs'].endpoint).toBe('http://localhost:4566');
            expect(result.custom['serverless-offline-sqs'].accessKeyId).toBe('root');
            expect(result.custom['serverless-offline-sqs'].secretAccessKey).toBe('root');
        });

        it('should set package.individually to true', () => {
            const result = createBaseDefinition({}, {}, {});

            expect(result.package.individually).toBe(true);
        });

        it('should enable dotenv only in offline mode', () => {
            const result = createBaseDefinition({}, {}, {});

            // useDotenv is conditional - only true when process.argv includes 'offline'
            expect(result.useDotenv).toBeDefined();
            expect(typeof result.useDotenv).toBe('boolean');
        });

        describe('usePrismaLayer configuration', () => {
            it('includes Prisma layer and exclusions by default', () => {
                const result = createBaseDefinition({}, {}, {});

                expect(result.layers.prisma).toBeDefined();
                expect(result.functions.auth.layers).toEqual([{ Ref: 'PrismaLambdaLayer' }]);
                expect(result.functions.auth.package.exclude).toEqual(
                    expect.arrayContaining([
                        'node_modules/@prisma/**',
                        'node_modules/.prisma/**',
                        'node_modules/prisma/**',
                        'node_modules/@friggframework/core/generated/**',
                    ])
                );
                expect(result.custom.esbuild.external).toEqual(
                    expect.arrayContaining(['@prisma/client', 'prisma'])
                );
            });

            it('omits Prisma layer and bundles Prisma when disabled', () => {
                const result = createBaseDefinition({}, {}, {}, false);

                expect(result.layers).toEqual({});
                expect(result.functions.auth.layers).toBeUndefined();
                expect(result.functions.auth.package.exclude).not.toEqual(
                    expect.arrayContaining([
                        'node_modules/@prisma/**',
                        'node_modules/.prisma/**',
                        'node_modules/prisma/**',
                        'node_modules/@friggframework/core/generated/**',
                    ])
                );
                expect(result.custom.esbuild.external).not.toEqual(
                    expect.arrayContaining(['@prisma/client', 'prisma'])
                );
            });

            it('defaults to usePrismaLayer=true when omitted', () => {
                const result = createBaseDefinition({}, {}, {});
                expect(result.functions.auth.layers).toEqual([{ Ref: 'PrismaLambdaLayer' }]);
            });
        });
    });
});


describe('Lambda architecture (architecture)', () => {
    const build = (appDefinition) => createBaseDefinition(appDefinition, {}, {}, true);

    it('adds no architecture fields when the key is unset, so existing templates do not change', () => {
        const result = build({ name: 'test-app' });

        expect(result.provider.architecture).toBeUndefined();
        expect(result.layers.prisma.compatibleArchitectures).toBeUndefined();
    });

    it.each(['x86_64', 'arm64'])(
        'sets provider.architecture and the layer compatibleArchitectures to %s when set',
        (architecture) => {
            const result = build({ name: 'test-app', architecture });

            expect(result.provider.architecture).toBe(architecture);
            expect(result.layers.prisma.compatibleArchitectures).toEqual([architecture]);
        }
    );

    it('describes the layer without naming an engine, since the engine follows the architecture', () => {
        const result = build({ name: 'test-app' });

        expect(result.layers.prisma.description).not.toContain('rhel');
    });

    it('rejects an architecture the registry does not know', () => {
        expect(() => build({ name: 'test-app', architecture: 'aarch64' })).toThrow(
            /aarch64/
        );
    });
});

describe('Lambda architecture with usePrismaLambdaLayer=false', () => {
    const functionsOf = (usePrismaLayer, architecture) => {
        const result = createBaseDefinition(
            { name: 'test-app', ...(architecture && { architecture }) },
            {},
            {},
            usePrismaLayer
        );
        return Object.values(result.functions);
    };
    itBundlesOnlyTheTargetPrismaEngine(functionsOf);
});

describe('nested node_modules (lambda.keepNestedNodeModules)', () => {
    const build = (appDefinition) => createBaseDefinition(appDefinition, {}, {}, true);

    it('excludes every nested node_modules from the core function packages when the app opts out', () => {
        const result = build({ name: 'test-app', lambda: { keepNestedNodeModules: false } });

        for (const fn of ['auth', 'user', 'health']) {
            expect(result.functions[fn].package.exclude).toContain('node_modules/**/node_modules/**');
        }
    });

    it('keeps nested node_modules by default, still excluding nested Frigg, AWS SDK and Prisma copies', () => {
        const result = build({ name: 'test-app' });

        for (const fn of ['auth', 'user', 'health']) {
            const { exclude } = result.functions[fn].package;
            expect(exclude).not.toContain('node_modules/**/node_modules/**');
            expect(exclude).toEqual(
                expect.arrayContaining([
                    'node_modules/**/node_modules/@friggframework/**',
                    'node_modules/**/node_modules/@aws-sdk/**',
                    'node_modules/**/node_modules/@prisma/**',
                ])
            );
        }
    });
});

describe('logging (ADR-048)', () => {
    const build = (logging) =>
        createBaseDefinition({ name: 'test-app', ...(logging && { logging }) }, {}, {});

    it('emits no logs, logRetentionInDays or frameworkVersion change when logging is absent', () => {
        const result = build();

        expect(result.provider.logs).toBeUndefined();
        expect(result.provider.logRetentionInDays).toBeUndefined();
        expect(result.frameworkVersion).toBe('>=3.17.0');
    });

    it('validates logging.level but leaves the Lambda log format and frameworkVersion alone by default', () => {
        const result = build({ level: 'warn' });

        expect(result.provider.logs).toBeUndefined();
        expect(result.frameworkVersion).toBe('>=3.17.0');
    });

    it.each(['verbose', 'warning', '', 3])('throws on unknown level %p', (level) => {
        expect(() => build({ level })).toThrow(/logging\.level/);
    });

    it('maps retentionInDays to provider.logRetentionInDays without a logs block', () => {
        const result = build({ retentionInDays: 30 });

        expect(result.provider.logRetentionInDays).toBe(30);
        expect(result.provider.logs).toBeUndefined();
        expect(result.frameworkVersion).toBe('>=3.17.0');
    });

    it('accepts 1096, which CloudWatch allows but the osls schema omits', () => {
        expect(build({ retentionInDays: 1096 }).provider.logRetentionInDays).toBe(1096);
    });

    it.each([10, 0, -1, 30.5, '30'])(
        'throws on retentionInDays %p, which CloudWatch rejects',
        (retentionInDays) => {
            expect(() => build({ retentionInDays })).toThrow(
                /logging\.retentionInDays/
            );
        }
    );

    it('sets retention when level is also set', () => {
        const result = build({ level: 'debug', retentionInDays: 14 });

        expect(result.provider.logRetentionInDays).toBe(14);
    });
});
