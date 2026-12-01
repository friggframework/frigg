/**
 * KMS (Key Management Service) Builder
 * 
 * Domain Layer - Hexagonal Architecture
 * 
 * Responsible for:
 * - KMS key creation or discovery
 * - KMS key configuration for field-level encryption
 * - IAM permissions for KMS operations
 * - KMS key policy configuration for Lambda execution role
 */

const { InfrastructureBuilder, ValidationResult } = require('../shared/base-builder');
const { KmsResourceResolver } = require('./kms-resolver');
const { createEmptyDiscoveryResult, ResourceOwnership } = require('../shared/types');

class KmsBuilder extends InfrastructureBuilder {
    constructor() {
        super();
        this.name = 'KmsBuilder';
    }

    shouldExecute(appDefinition) {
        if (process.env.FRIGG_SKIP_AWS_DISCOVERY === 'true') {
            return false;
        }

        return appDefinition.encryption?.fieldLevelEncryptionMethod === 'kms';
    }

    validate(appDefinition) {
        const result = new ValidationResult();

        if (!appDefinition.encryption) {
            result.addError('Encryption configuration is missing');
            return result;
        }

        const encryption = appDefinition.encryption;

        if (encryption.fieldLevelEncryptionMethod !== 'kms') {
            return result;
        }

        if (encryption.createResourceIfNoneFound !== undefined &&
            typeof encryption.createResourceIfNoneFound !== 'boolean') {
            result.addError('encryption.createResourceIfNoneFound must be a boolean');
        }

        return result;
    }

    /**
     * Build KMS infrastructure using ownership-based architecture
     */
    async build(appDefinition, discoveredResources) {
        console.log(`\n[${this.name}] Configuring KMS encryption...`);

        appDefinition = this.translateLegacyConfig(appDefinition, discoveredResources);

        const result = {
            resources: {},
            iamStatements: [],
            environment: {},
            pluginConfig: {},
            plugins: [],
        };

        const discovery = discoveredResources._structured || this.convertFlatDiscoveryToStructured(discoveredResources, appDefinition);

        const resolver = new KmsResourceResolver();
        const decisions = resolver.resolveAll(appDefinition, discovery);

        const externalKmsKey = discoveredResources?.defaultKmsKeyId ||
                              discoveredResources?.kmsKeyArn ||
                              discoveredResources?.kmsKeyId;
        const willUseExternal = decisions.key.ownership === ResourceOwnership.STACK && 
                                !decisions.key.physicalId && 
                                externalKmsKey;

        console.log('\n  📋 Resource Ownership Decisions:');
        if (willUseExternal) {
            console.log(`     Key: external - Found external KMS key (not in stack)`);
        } else {
            console.log(`     Key: ${decisions.key.ownership} - ${decisions.key.reason}`);
        }

        await this.buildFromDecisions(decisions, appDefinition, discoveredResources, result);

        result.iamStatements.push({
            Effect: 'Allow',
            Action: ['kms:GenerateDataKey', 'kms:Decrypt', 'kms:Encrypt', 'kms:DescribeKey'],
            Resource: result.environment.KMS_KEY_ARN,
        });

        console.log(`[${this.name}] ✅ KMS configuration completed`);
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
        const hasExistingStackResources = isManagedIsolated && flatDiscovery.defaultKmsKeyId &&
                                         typeof flatDiscovery.defaultKmsKeyId === 'string';

        if (flatDiscovery.fromCloudFormationStack || hasExistingStackResources) {
            discovery.fromCloudFormation = true;
            discovery.stackName = flatDiscovery.stackName || 'assumed-stack';

            let existingLogicalIds = flatDiscovery.existingLogicalIds || [];

            if (hasExistingStackResources && existingLogicalIds.length === 0) {
                if (flatDiscovery.defaultKmsKeyId) {
                    existingLogicalIds.push('FriggKMSKey');
                    existingLogicalIds.push('FriggKMSKeyAlias');
                }
            }

            existingLogicalIds.forEach(logicalId => {
                let resourceType = '';
                let physicalId = '';

                if (logicalId === 'FriggKMSKey') {
                    resourceType = 'AWS::KMS::Key';
                    physicalId = flatDiscovery.defaultKmsKeyId;
                } else if (logicalId === 'FriggKMSKeyAlias') {
                    resourceType = 'AWS::KMS::Alias';
                    const stackName = flatDiscovery.stackName || 'unknown';
                    const stage = appDefinition.stage || 'dev';
                    physicalId = `alias/${stackName.replace(`-${stage}`, '')}-${stage}-frigg-kms`;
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
            if (flatDiscovery.defaultKmsKeyId && typeof flatDiscovery.defaultKmsKeyId === 'string') {
                discovery.external.push({
                    physicalId: flatDiscovery.defaultKmsKeyId,
                    resourceType: 'AWS::KMS::Key',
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
        if (appDefinition.encryption?.ownership) {
            return appDefinition;
        }

        const translated = JSON.parse(JSON.stringify(appDefinition));

        if (!translated.encryption) translated.encryption = {};
        if (!translated.encryption.ownership) {
            translated.encryption.ownership = {};
        }

        const globalMode = appDefinition.managementMode || 'discover';
        const vpcIsolation = appDefinition.vpcIsolation || 'shared';

        if (globalMode === 'managed') {
            if (appDefinition.encryption?.createResourceIfNoneFound !== undefined) {
                console.log(`  ⚠️  managementMode='managed' ignoring: encryption.createResourceIfNoneFound`);
            }

            if (vpcIsolation === 'isolated') {
                const hasStackKms = discoveredResources?.defaultKmsKeyId &&
                    typeof discoveredResources.defaultKmsKeyId === 'string';

                if (hasStackKms) {
                    translated.encryption.ownership.key = 'auto';
                    console.log(`  managementMode='managed' + vpcIsolation='isolated' → stack has KMS, reusing`);
                } else {
                    translated.encryption.ownership.key = 'stack';
                    console.log(`  managementMode='managed' + vpcIsolation='isolated' → no stack KMS, creating new`);
                }
            } else {
                translated.encryption.ownership.key = 'auto';
                console.log(`  managementMode='managed' + vpcIsolation='shared' → discovering KMS`);
            }
        } else {
            const createIfNoneFound = appDefinition.encryption?.createResourceIfNoneFound;
            if (createIfNoneFound === true) {
                translated.encryption.ownership.key = 'stack';
            } else if (createIfNoneFound === false || createIfNoneFound === undefined) {
                translated.encryption.ownership.key = 'auto';
                translated.encryption._useEnvVarFallback = true;
            }
        }

        return translated;
    }

    /**
     * Build all KMS resources based on ownership decisions
     */
    async buildFromDecisions(decisions, appDefinition, discoveredResources, result) {
        const useEnvVarFallback = appDefinition.encryption?._useEnvVarFallback;

        const externalKmsKey = discoveredResources?.defaultKmsKeyId ||
                              discoveredResources?.kmsKeyArn ||
                              discoveredResources?.kmsKeyId;

        if (decisions.key.ownership === ResourceOwnership.STACK && decisions.key.physicalId) {
            console.log('  → Adding KMS definitions to template (existing in stack)');
            
            const aliasExistsInStack = discoveredResources?.existingLogicalIds?.includes('FriggKMSKeyAlias');
            if (!aliasExistsInStack) {
                if (appDefinition.encryption?.kmsKeyAlias !== true) {
                    console.log('  ℹ KMS alias not in stack - skipping creation (set kmsKeyAlias: true to force)');
                    appDefinition.encryption = appDefinition.encryption || {};
                    appDefinition.encryption.kmsKeyAlias = false;
                } else {
                    console.log('  → Will create KMS alias (kmsKeyAlias: true explicitly set)');
                }
            } else {
                console.log('  ✓ KMS alias found in stack - will keep in template');
            }
            
            result.resources = this.createKmsKey(appDefinition);
            result.environment.KMS_KEY_ARN = { 'Fn::GetAtt': ['FriggKMSKey', 'Arn'] };
            console.log('  ✅ KMS key resources created');
        } else if (decisions.key.ownership === ResourceOwnership.STACK && !decisions.key.physicalId && externalKmsKey) {
            console.log(`  → Using external KMS key: ${externalKmsKey}`);

            const kmsArn = externalKmsKey.startsWith('arn:')
                ? externalKmsKey
                : `arn:aws:kms:\${self:provider.region}:\${aws:accountId}:key/${externalKmsKey}`;

            result.environment.KMS_KEY_ARN = kmsArn;
        } else if (decisions.key.ownership === ResourceOwnership.STACK && !decisions.key.physicalId && !useEnvVarFallback) {
            console.log('  → Creating new KMS key in stack');
            
            if (appDefinition.encryption?.kmsKeyAlias !== true) {
                console.log('  ℹ Skipping KMS alias creation by default (set kmsKeyAlias: true to enable)');
                appDefinition.encryption = appDefinition.encryption || {};
                appDefinition.encryption.kmsKeyAlias = false;
            } else {
                console.log('  → Will create KMS alias (kmsKeyAlias: true explicitly set)');
            }
            
            result.resources = this.createKmsKey(appDefinition);
            result.environment.KMS_KEY_ARN = { 'Fn::GetAtt': ['FriggKMSKey', 'Arn'] };
            console.log('  ✅ KMS key resources created');
        } else if (decisions.key.ownership === ResourceOwnership.STACK && !decisions.key.physicalId && useEnvVarFallback) {
            const createIfNoneFound = discoveredResources.defaultKmsKeyId ? true : appDefinition.encryption?.createResourceIfNoneFound;
            const formatAsArn = createIfNoneFound === undefined;

            if (formatAsArn) {
                console.log('  → Using environment variable for KMS key (formatted as ARN)');
                result.environment.KMS_KEY_ARN = 'arn:aws:kms:${self:provider.region}:${aws:accountId}:key/${env:AWS_DISCOVERY_KMS_KEY_ID}';
            } else {
                console.log('  → Using environment variable for KMS key');
                result.environment.KMS_KEY_ARN = '${env:AWS_DISCOVERY_KMS_KEY_ID}';
            }
        } else if (decisions.key.ownership === ResourceOwnership.EXTERNAL) {
            const kmsKeyId = decisions.key.physicalId || '${env:AWS_DISCOVERY_KMS_KEY_ID}';
            console.log(`  → Using ${decisions.key.physicalId ? 'discovered' : 'environment variable'} KMS key`);

            const kmsArn = kmsKeyId.startsWith('arn:')
                ? kmsKeyId
                : `arn:aws:kms:\${self:provider.region}:\${aws:accountId}:key/${kmsKeyId}`;

            result.environment.KMS_KEY_ARN = kmsArn;
        } else {
            console.log('  → Using environment variable for KMS key');
            result.environment.KMS_KEY_ARN = 'arn:aws:kms:${self:provider.region}:${aws:accountId}:key/${env:AWS_DISCOVERY_KMS_KEY_ID}';
        }
    }

    /**
     * Create KMS key CloudFormation resources
     */
    createKmsKey(appDefinition) {
        const resources = {
            FriggKMSKey: {
                Type: 'AWS::KMS::Key',
                DeletionPolicy: 'Retain',
                UpdateReplacePolicy: 'Retain',
                Properties: {
                    Description: 'Frigg Field-Level Encryption Key for ${self:service}-${self:provider.stage}',
                    EnableKeyRotation: true,
                    KeyPolicy: {
                        Version: '2012-10-17',
                        Id: 'key-policy-1',
                        Statement: [
                            {
                                Sid: 'AllowRootAccountAdmin',
                                Effect: 'Allow',
                                Principal: {
                                    AWS: {
                                        'Fn::Sub': 'arn:aws:iam::${AWS::AccountId}:root',
                                    },
                                },
                                Action: 'kms:*',
                                Resource: '*',
                            },
                            {
                                Sid: 'AllowLambdaService',
                                Effect: 'Allow',
                                Principal: {
                                    Service: 'lambda.amazonaws.com',
                                },
                                Action: [
                                    'kms:Decrypt',
                                    'kms:GenerateDataKey',
                                    'kms:CreateGrant',
                                ],
                                Resource: '*',
                                Condition: {
                                    StringEquals: {
                                        'kms:ViaService': 'lambda.${self:provider.region}.amazonaws.com',
                                    },
                                },
                            },
                        ],
                    },
                    Tags: [
                        { Key: 'Name', Value: '${self:service}-${self:provider.stage}-kms' },
                        { Key: 'ManagedBy', Value: 'Frigg' },
                        { Key: 'Service', Value: '${self:service}' },
                        { Key: 'Stage', Value: '${self:provider.stage}' },
                    ],
                },
            },
        };

        // Only create alias if explicitly enabled (default: true for backwards compatibility)
        const createAlias = appDefinition.encryption?.kmsKeyAlias !== false;
        if (createAlias) {
            resources.FriggKMSKeyAlias = {
                Type: 'AWS::KMS::Alias',
                DeletionPolicy: 'Retain',
                Properties: {
                    AliasName: 'alias/${self:service}-${self:provider.stage}-frigg-kms',
                    TargetKeyId: { 'Fn::GetAtt': ['FriggKMSKey', 'Arn'] },
                },
            };
        } else {
            console.log('  ℹ Skipping KMS key alias creation (kmsKeyAlias: false)');
        }

        return resources;
    }
}

module.exports = { KmsBuilder };

