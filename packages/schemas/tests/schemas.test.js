const { 
    validateAppDefinition, 
    validateIntegrationDefinition, 
    validateApiModuleDefinition,
    validateServerlessConfig,
    validateEnvironmentConfig,
    validateCoreModels,
    getSchemas,
    getSchema,
    formatErrors 
} = require('../index');

describe('@friggframework/schemas', () => {
    describe('Schema Loading', () => {
        test('should load all schemas', () => {
            const schemas = getSchemas();
            expect(schemas).toHaveProperty('app-definition');
            expect(schemas).toHaveProperty('integration-definition');
            expect(schemas).toHaveProperty('api-module-definition');
            expect(schemas).toHaveProperty('serverless-config');
            expect(schemas).toHaveProperty('environment-config');
            expect(schemas).toHaveProperty('core-models');
        });

        test('should get individual schema', () => {
            const appSchema = getSchema('app-definition');
            expect(appSchema).toHaveProperty('$schema');
            expect(appSchema).toHaveProperty('title');
            expect(appSchema.title).toBe('Frigg Application Definition');
        });

        test('should throw error for non-existent schema', () => {
            expect(() => getSchema('non-existent')).toThrow('Schema \'non-existent\' not found');
        });
    });

    describe('App Definition Validation', () => {
        test('should validate minimal valid app definition', () => {
            const appDef = {
                integrations: []
            };
            
            const result = validateAppDefinition(appDef);
            expect(result.valid).toBe(true);
            expect(result.errors).toBe(null);
        });

        test('should validate complete app definition', () => {
            const appDef = {
                integrations: [],
                user: { password: true },
                encryption: { fieldLevelEncryptionMethod: 'kms' },
                vpc: { enable: true },
                security: {
                    cors: {
                        origin: "http://localhost:3000",
                        credentials: true
                    }
                },
                logging: { level: "info" },
                custom: {
                    appName: "Test App",
                    version: "1.0.0",
                    environment: "development"
                }
            };
            
            const result = validateAppDefinition(appDef);
            expect(result.valid).toBe(true);
        });

        test('should accept an external PostgreSQL (bring your own DATABASE_URL)', () => {
            const appDef = {
                integrations: [],
                database: { postgres: { enable: true, management: 'external' } },
                vpc: { enable: false },
            };

            expect(validateAppDefinition(appDef).valid).toBe(true);
        });

        test.each(['kms', 'aes', 'none'])(
            "accepts fieldLevelEncryptionMethod '%s'",
            (fieldLevelEncryptionMethod) => {
                expect(
                    validateAppDefinition({
                        integrations: [],
                        encryption: { fieldLevelEncryptionMethod },
                    }).valid
                ).toBe(true);
            }
        );

        test('applies no default fieldLevelEncryptionMethod', () => {
            const method =
                getSchema('app-definition').properties.encryption.properties
                    .fieldLevelEncryptionMethod;
            expect(method.default).toBeUndefined();
        });

        test('should reject an unknown PostgreSQL management mode', () => {
            const appDef = {
                integrations: [],
                database: { postgres: { enable: true, management: 'bogus' } },
            };

            expect(validateAppDefinition(appDef).valid).toBe(false);
        });

        test.each(['kms', 'aes', 'none'])(
            "accepts encryption.fieldLevelEncryptionMethod '%s'",
            (method) => {
                const result = validateAppDefinition({
                    integrations: [],
                    encryption: { fieldLevelEncryptionMethod: method },
                });
                expect(result.valid).toBe(true);
            }
        );

        test('rejects an unknown encryption.fieldLevelEncryptionMethod', () => {
            const result = validateAppDefinition({
                integrations: [],
                encryption: { fieldLevelEncryptionMethod: 'plaintext' },
            });
            expect(result.valid).toBe(false);
        });

        test('should reject invalid app definition', () => {
            const appDef = {
                // Missing required integrations field
                user: { password: "invalid" } // Should be boolean
            };
            
            const result = validateAppDefinition(appDef);
            expect(result.valid).toBe(false);
            expect(result.errors).toBeTruthy();
            expect(result.errors.length).toBeGreaterThan(0);
        });

        describe('User Authentication Modes', () => {
            test('should validate user config with authModes', () => {
                const appDef = {
                    integrations: [],
                    user: {
                        usePassword: true,
                        primary: 'individual',
                        individualUserRequired: true,
                        organizationUserRequired: false,
                        authModes: {
                            friggToken: true,
                            sharedSecret: false,
                            adopterJwt: false,
                        },
                    },
                };

                const result = validateAppDefinition(appDef);
                expect(result.valid).toBe(true);
            });

            test('should validate user config with jwtConfig', () => {
                const appDef = {
                    integrations: [],
                    user: {
                        usePassword: false,
                        authModes: {
                            friggToken: false,
                            sharedSecret: false,
                            adopterJwt: true,
                        },
                        jwtConfig: {
                            secret: 'test-secret',
                            userIdClaim: 'sub',
                            orgIdClaim: 'org_id',
                            algorithm: 'HS256',
                        },
                    },
                };

                const result = validateAppDefinition(appDef);
                expect(result.valid).toBe(true);
            });

            test('should accept valid JWT algorithms', () => {
                const algorithms = ['HS256', 'HS384', 'HS512', 'RS256', 'RS384', 'RS512'];

                algorithms.forEach((algorithm) => {
                    const appDef = {
                        integrations: [],
                        user: {
                            authModes: { adopterJwt: true },
                            jwtConfig: {
                                secret: 'test-secret',
                                algorithm,
                            },
                        },
                    };

                    const result = validateAppDefinition(appDef);
                    expect(result.valid).toBe(true);
                });
            });

            test('should reject invalid JWT algorithm', () => {
                const appDef = {
                    integrations: [],
                    user: {
                        authModes: { adopterJwt: true },
                        jwtConfig: {
                            secret: 'test-secret',
                            algorithm: 'INVALID_ALGO',
                        },
                    },
                };

                const result = validateAppDefinition(appDef);
                expect(result.valid).toBe(false);
                expect(formatErrors(result.errors)).toContain('algorithm');
            });

            test('should require a key source (secret or jwksUri) when jwtConfig present', () => {
                const appDef = {
                    integrations: [],
                    user: {
                        authModes: { adopterJwt: true },
                        jwtConfig: {
                            // No secret and no jwksUri
                            userIdClaim: 'sub',
                        },
                    },
                };

                const result = validateAppDefinition(appDef);
                expect(result.valid).toBe(false);
                expect(formatErrors(result.errors)).toMatch(/secret|jwksUri/);
            });

            test('rejects a non-string jwtConfig.secret', () => {
                const result = validateAppDefinition({
                    integrations: [],
                    user: {
                        authModes: { adopterJwt: true },
                        jwtConfig: { secret: 42 },
                    },
                });
                expect(result.valid).toBe(false);
                expect(formatErrors(result.errors)).toMatch(/secret|jwksUri/);
            });

            test('should validate a jwksUri config with every optional field', () => {
                const result = validateAppDefinition({
                    integrations: [],
                    user: {
                        authModes: { adopterJwt: true },
                        jwtConfig: {
                            jwksUri: 'https://login.example.com/.well-known/jwks.json',
                            issuer: 'https://login.example.com/',
                            audience: ['frigg-api', 'portal'],
                            algorithms: ['ES256', 'RS256'],
                            clockToleranceSec: 0,
                            userIdClaim: 'sub',
                            orgIdClaim: 'org_id',
                            roleClaim: 'org_role',
                        },
                    },
                });
                expect(result.valid).toBe(true);
            });

            test('should accept a secret config with no audience', () => {
                const result = validateAppDefinition({
                    integrations: [],
                    user: { jwtConfig: { secret: 's' } },
                });
                expect(result.valid).toBe(true);
            });

            test('should accept a single-string audience', () => {
                const result = validateAppDefinition({
                    integrations: [],
                    user: {
                        jwtConfig: {
                            jwksUri: 'https://login.example.com/jwks.json',
                            audience: 'frigg-api',
                        },
                    },
                });
                expect(result.valid).toBe(true);
            });

            test.each([
                ['jwksUri that is not a URI', { jwksUri: 'not a uri', audience: 'a' }],
                ['jwksUri without audience', { jwksUri: 'https://x.example/jwks' }],
                ['both secret and jwksUri', { secret: 's', jwksUri: 'https://x.example/jwks', audience: 'a' }],
                ['both algorithm and algorithms', { secret: 's', algorithm: 'HS256', algorithms: ['HS256'] }],
                ['negative clockToleranceSec', { secret: 's', clockToleranceSec: -1 }],
                ['fractional clockToleranceSec', { secret: 's', clockToleranceSec: 1.5 }],
                ['unknown algorithm in algorithms', { secret: 's', algorithms: ['none'] }],
                ['empty algorithms', { secret: 's', algorithms: [] }],
                ['audience that is a number', { secret: 's', audience: 5 }],
                ['unknown property', { secret: 's', surprise: true }],
            ])('should reject %s', (_name, jwtConfig) => {
                const result = validateAppDefinition({
                    integrations: [],
                    user: { authModes: { adopterJwt: true }, jwtConfig },
                });
                expect(result.valid).toBe(false);
            });

            test('should reject invalid authMode keys', () => {
                const appDef = {
                    integrations: [],
                    user: {
                        authModes: {
                            friggToken: true,
                            invalidMode: true, // Not a valid auth mode
                        },
                    },
                };

                const result = validateAppDefinition(appDef);
                expect(result.valid).toBe(false);
            });

            test('should validate complete user configuration', () => {
                const appDef = {
                    integrations: [],
                    user: {
                        usePassword: true,
                        primary: 'individual',
                        individualUserRequired: true,
                        organizationUserRequired: false,
                        authModes: {
                            friggToken: true,
                            sharedSecret: false,
                            adopterJwt: false,
                        },
                        fields: ['email', 'firstName', 'lastName'],
                    },
                };

                const result = validateAppDefinition(appDef);
                expect(result.valid).toBe(true);
            });

            test('should reject invalid primary user type', () => {
                const appDef = {
                    integrations: [],
                    user: {
                        primary: 'invalid-type', // Must be 'individual' or 'organization'
                    },
                };

                const result = validateAppDefinition(appDef);
                expect(result.valid).toBe(false);
            });
        });
    });

    describe('Integration Definition Validation', () => {
        test('should validate minimal integration definition', () => {
            const integrationDef = {
                name: "test-integration",
                version: "1.0.0"
            };
            
            const result = validateIntegrationDefinition(integrationDef);
            expect(result.valid).toBe(true);
        });

        test('should validate complete integration definition', () => {
            const integrationDef = {
                name: "hubspot",
                version: "2.0.0",
                supportedVersions: ["2.0.0", "1.9.0"],
                events: ["contact.created", "deal.updated"],
                options: {
                    type: "api",
                    hasUserConfig: true,
                    display: {
                        name: "HubSpot CRM",
                        description: "CRM integration",
                        category: "CRM"
                    }
                },
                capabilities: {
                    auth: ["oauth2"],
                    webhooks: true
                }
            };
            
            const result = validateIntegrationDefinition(integrationDef);
            expect(result.valid).toBe(true);
        });

        test('should reject invalid integration definition', () => {
            const integrationDef = {
                name: "123-invalid", // Invalid name pattern
                version: "invalid-version" // Invalid version pattern
            };

            const result = validateIntegrationDefinition(integrationDef);
            expect(result.valid).toBe(false);
            expect(result.errors).toBeTruthy();
        });

        test('should validate integration definition with modules', () => {
            const integrationDef = {
                name: "attio",
                version: "1.0.0",
                hasUserConfig: true,
                webhooks: {
                    enabled: true
                },
                display: {
                    label: "Attio",
                    description: "Modern CRM platform integration",
                    category: "CRM"
                },
                modules: {
                    attio: {
                        definition: {
                            moduleName: "attio",
                            getName: { type: "function" }
                        }
                    },
                    quo: {
                        definition: {
                            moduleName: "quo-attio",
                            getName: { type: "function" }
                        }
                    }
                },
                routes: [
                    {
                        path: "/attio/objects",
                        method: "GET",
                        event: "LIST_ATTIO_OBJECTS"
                    }
                ]
            };

            const result = validateIntegrationDefinition(integrationDef);
            expect(result.valid).toBe(true);
        });

        test('should reject modules without definition property', () => {
            const integrationDef = {
                name: "test",
                version: "1.0.0",
                modules: {
                    attio: {
                        // Missing required 'definition' property
                        moduleName: "attio"
                    }
                }
            };

            const result = validateIntegrationDefinition(integrationDef);
            expect(result.valid).toBe(false);
            expect(formatErrors(result.errors)).toContain('definition');
        });
    });

    describe('API Module Definition Validation', () => {
        test('should validate minimal API module definition', () => {
            const apiModuleDef = {
                moduleName: "test-module",
                getName: { type: "function" },
                requiredAuthMethods: {
                    apiPropertiesToPersist: {
                        credential: ["access_token"],
                        entity: []
                    }
                }
            };
            
            const result = validateApiModuleDefinition(apiModuleDef);
            expect(result.valid).toBe(true);
        });

        test('should validate complete API module definition', () => {
            const apiModuleDef = {
                moduleName: "hubspot",
                getName: { type: "function" },
                requiredAuthMethods: {
                    getToken: { type: "function", async: true },
                    apiPropertiesToPersist: {
                        credential: ["access_token", "refresh_token"],
                        entity: ["external_id"]
                    },
                    getCredentialDetails: { type: "function", async: true },
                    testAuthRequest: { type: "function", async: true }
                },
                env: {
                    client_id: "HUBSPOT_CLIENT_ID",
                    client_secret: "HUBSPOT_CLIENT_SECRET",
                    redirect_uri: "https://api.example.com/callback"
                },
                config: {
                    name: "HubSpot",
                    version: "2.0.0",
                    authType: "oauth2"
                }
            };
            
            const result = validateApiModuleDefinition(apiModuleDef);
            expect(result.valid).toBe(true);
        });
    });

    describe('Error Formatting', () => {
        test('should format validation errors', () => {
            const appDef = {
                integrations: "invalid" // Should be array
            };
            
            const result = validateAppDefinition(appDef);
            expect(result.valid).toBe(false);
            
            const formatted = formatErrors(result.errors);
            expect(formatted).toContain('integrations');
            expect(formatted).toContain('must be array');
        });

        test('should handle no errors', () => {
            const formatted = formatErrors(null);
            expect(formatted).toBe('No errors');
        });
    });

    describe('Serverless Configuration Validation', () => {
        test('should validate minimal serverless config', () => {
            const config = {
                service: "test-service",
                provider: {
                    name: "aws",
                    runtime: "nodejs20.x"
                }
            };
            
            const result = validateServerlessConfig(config);
            expect(result.valid).toBe(true);
        });

        test('should validate complete serverless config', () => {
            const config = {
                frameworkVersion: ">=3.17.0",
                service: "frigg-backend",
                provider: {
                    name: "aws",
                    runtime: "nodejs20.x",
                    timeout: 30,
                    region: "us-east-1"
                },
                functions: {
                    api: {
                        handler: "./src/api.handler",
                        events: [{
                            http: {
                                path: "/api/{proxy+}",
                                method: "ANY",
                                cors: true
                            }
                        }]
                    }
                }
            };
            
            const result = validateServerlessConfig(config);
            expect(result.valid).toBe(true);
        });
    });

    describe('Environment Configuration Validation', () => {
        test('should validate environment config', () => {
            const config = {
                environments: {
                    development: {
                        variables: {
                            DATABASE_URL: {
                                value: "mongodb://localhost:27017/test",
                                required: true,
                                sensitive: true,
                                description: "Database connection"
                            }
                        }
                    }
                }
            };
            
            const result = validateEnvironmentConfig(config);
            expect(result.valid).toBe(true);
        });
    });

    describe('Core Models Validation', () => {
        test('should validate user model', () => {
            const models = {
                user: {
                    id: "507f1f77bcf86cd799439011",
                    email: "test@example.com",
                    role: "user",
                    isActive: true,
                    createdAt: "2023-01-01T00:00:00Z",
                    updatedAt: "2023-01-01T00:00:00Z"
                }
            };

            const result = validateCoreModels(models);
            expect(result.valid).toBe(true);
        });

        test('should validate credential model', () => {
            const models = {
                credential: {
                    id: "507f1f77bcf86cd799439012",
                    userId: "507f1f77bcf86cd799439011",
                    externalId: "12345",
                    authIsValid: true,
                    data: {
                        access_token: "encrypted_token",
                        refresh_token: "encrypted_refresh"
                    },
                    isActive: true,
                    createdAt: "2023-01-01T00:00:00Z",
                    updatedAt: "2023-01-01T00:00:00Z"
                }
            };

            const result = validateCoreModels(models);
            expect(result.valid).toBe(true);
        });

        test('should validate entity model', () => {
            const models = {
                entity: {
                    id: "507f1f77bcf86cd799439013",
                    credentialId: "507f1f77bcf86cd799439012",
                    userId: "507f1f77bcf86cd799439011",
                    moduleName: "hubspot",
                    name: "Test Entity",
                    externalId: "contact_12345",
                    status: "active",
                    isActive: true,
                    createdAt: "2023-01-01T00:00:00Z",
                    updatedAt: "2023-01-01T00:00:00Z"
                }
            };

            const result = validateCoreModels(models);
            expect(result.valid).toBe(true);
        });
    });
});