/**
 * VPC Infrastructure Builder
 * 
 * Domain Layer - Hexagonal Architecture
 * 
 * Responsible for building VPC infrastructure including:
 * - VPC creation or discovery
 * - Subnet management (public/private)
 * - Security groups for Lambda functions
 * - NAT Gateways for private subnet internet access
 * - VPC Endpoints (S3, DynamoDB, KMS, Secrets Manager)
 * - Route tables and routing configuration
 * - Self-healing VPC misconfigurations
 * 
 * Supports three management modes:
 * 1. create-new: Creates complete VPC infrastructure from scratch
 * 2. use-existing: Uses explicitly provided VPC/subnet IDs
 * 3. discover (default): Discovers and uses existing AWS resources
 */

const { InfrastructureBuilder, ValidationResult } = require('../shared/base-builder');
const VpcResourceResolver = require('./vpc-resolver');
const { createEmptyDiscoveryResult } = require('../shared/types/discovery-result');
const { ResourceOwnership } = require('../shared/types/resource-ownership');
const { isSsmOffloadActive } = require('../parameters/offload-utils');

class VpcBuilder extends InfrastructureBuilder {
    constructor() {
        super();
        this.name = 'VpcBuilder';
    }

    shouldExecute(appDefinition) {
        if (process.env.FRIGG_SKIP_AWS_DISCOVERY === 'true') {
            return false;
        }

        return appDefinition.vpc?.enable === true;
    }

    validate(appDefinition) {
        const result = new ValidationResult();

        if (!appDefinition.vpc) {
            result.addError('VPC configuration is missing');
            return result;
        }

        const vpc = appDefinition.vpc;

        const validModes = ['discover', 'create-new', 'use-existing'];
        const management = vpc.management || 'discover';
        if (!validModes.includes(management)) {
            result.addError(`Invalid vpc.management: "${management}". Must be one of: ${validModes.join(', ')}`);
        }

        if (management === 'use-existing') {
            if (!vpc.vpcId) {
                result.addError('vpc.vpcId is required when management="use-existing"');
            }
            if (!vpc.securityGroupIds || vpc.securityGroupIds.length === 0) {
                result.addWarning('vpc.securityGroupIds not provided - will attempt discovery');
            }
        }

        if (vpc.cidrBlock) {
            const cidrPattern = /^([0-9]{1,3}\.){3}[0-9]{1,3}\/[0-9]{1,2}$/;
            if (!cidrPattern.test(vpc.cidrBlock)) {
                result.addError(`Invalid CIDR block format: ${vpc.cidrBlock}`);
            }
        }

        if (vpc.subnets?.management === 'use-existing') {
            if (!vpc.subnets.ids || vpc.subnets.ids.length < 2) {
                result.addError('At least 2 subnet IDs required when subnets.management="use-existing"');
            }
        }

        return result;
    }

    /**
     * Warn about ignored options when managementMode='managed'
     */
    warnIgnoredOptions(appDefinition) {
        const ignoredOptions = [];
        if (appDefinition.vpc?.management) ignoredOptions.push('vpc.management');
        if (appDefinition.vpc?.subnets?.management) ignoredOptions.push('vpc.subnets.management');
        if (appDefinition.vpc?.natGateway?.management) ignoredOptions.push('vpc.natGateway.management');
        if (appDefinition.vpc?.shareAcrossStages !== undefined) ignoredOptions.push('vpc.shareAcrossStages');

        if (ignoredOptions.length > 0) {
            console.log(`  ⚠️  managementMode='managed' ignoring: ${ignoredOptions.join(', ')}`);
        }
    }

    /**
     * Convert flat discovery result to structured discovery result
     * Provides backwards compatibility for tests using old discovery format
     *
     * @param {Object} flatDiscovery - Flat discovery object
     * @param {Object} appDefinition - App definition (used to detect stack-managed resources)
     */
    convertFlatDiscoveryToStructured(flatDiscovery, appDefinition = {}) {
        const discovery = createEmptyDiscoveryResult();

        if (!flatDiscovery) {
            return discovery;
        }

        const isManagedIsolated = appDefinition.managementMode === 'managed' &&
                                   (appDefinition.vpcIsolation === 'isolated' || !appDefinition.vpcIsolation);
        const hasExistingStackResources = isManagedIsolated && flatDiscovery.defaultVpcId &&
                                         typeof flatDiscovery.defaultVpcId === 'string';

        if (flatDiscovery.fromCloudFormationStack || hasExistingStackResources) {
            discovery.fromCloudFormation = true;
            discovery.stackName = flatDiscovery.stackName || 'assumed-stack';

            let existingLogicalIds = flatDiscovery.existingLogicalIds || [];

            if (hasExistingStackResources && existingLogicalIds.length === 0) {
                existingLogicalIds = [];
                if (flatDiscovery.defaultVpcId) existingLogicalIds.push('FriggVPC');
                if (flatDiscovery.privateSubnetId1) existingLogicalIds.push('FriggPrivateSubnet1');
                if (flatDiscovery.privateSubnetId2) existingLogicalIds.push('FriggPrivateSubnet2');
                if (flatDiscovery.publicSubnetId1) existingLogicalIds.push('FriggPublicSubnet');
                if (flatDiscovery.publicSubnetId2) existingLogicalIds.push('FriggPublicSubnet2');
            }

            existingLogicalIds.forEach(logicalId => {
                let resourceType = '';
                let physicalId = '';

                if (logicalId === 'FriggVPC') {
                    resourceType = 'AWS::EC2::VPC';
                    physicalId = flatDiscovery.defaultVpcId;
                } else if (logicalId === 'FriggLambdaSecurityGroup') {
                    resourceType = 'AWS::EC2::SecurityGroup';
                    physicalId = flatDiscovery.lambdaSecurityGroupId || flatDiscovery.defaultSecurityGroupId || flatDiscovery.securityGroupId;
                } else if (logicalId === 'FriggPrivateSubnet1') {
                    resourceType = 'AWS::EC2::Subnet';
                    physicalId = flatDiscovery.privateSubnetId1;
                } else if (logicalId === 'FriggPrivateSubnet2') {
                    resourceType = 'AWS::EC2::Subnet';
                    physicalId = flatDiscovery.privateSubnetId2;
                } else if (logicalId === 'FriggNATGateway') {
                    resourceType = 'AWS::EC2::NatGateway';
                    physicalId = flatDiscovery.existingNatGatewayId;
                } else if (logicalId === 'FriggLambdaRouteTable') {
                    resourceType = 'AWS::EC2::RouteTable';
                    physicalId = flatDiscovery.routeTableId;
                } else if (logicalId === 'FriggS3VPCEndpoint' || logicalId === 'VPCEndpointS3') {
                    resourceType = 'AWS::EC2::VPCEndpoint';
                    physicalId = flatDiscovery.s3VpcEndpointId;
                } else if (logicalId === 'FriggDynamoDBVPCEndpoint' || logicalId === 'VPCEndpointDynamoDB') {
                    resourceType = 'AWS::EC2::VPCEndpoint';
                    physicalId = flatDiscovery.dynamodbVpcEndpointId;
                } else if (logicalId === 'FriggKMSVPCEndpoint' || logicalId === 'VPCEndpointKMS') {
                    resourceType = 'AWS::EC2::VPCEndpoint';
                    physicalId = flatDiscovery.kmsVpcEndpointId;
                } else if (logicalId === 'FriggSecretsManagerVPCEndpoint' || logicalId === 'VPCEndpointSecretsManager') {
                    resourceType = 'AWS::EC2::VPCEndpoint';
                    physicalId = flatDiscovery.secretsManagerVpcEndpointId;
                } else if (logicalId === 'FriggSQSVPCEndpoint' || logicalId === 'VPCEndpointSQS') {
                    resourceType = 'AWS::EC2::VPCEndpoint';
                    physicalId = flatDiscovery.sqsVpcEndpointId;
                } else if (logicalId === 'FriggSSMVPCEndpoint' || logicalId === 'VPCEndpointSSM') {
                    resourceType = 'AWS::EC2::VPCEndpoint';
                    physicalId = flatDiscovery.ssmVpcEndpointId;
                } else if (logicalId === 'FriggNATRoute' || logicalId === 'FriggPrivateRoute') {
                    resourceType = 'AWS::EC2::Route';
                    physicalId = flatDiscovery.natRoute;
                }

                if (physicalId && typeof physicalId === 'string') {
                    discovery.stackManaged.push({
                        logicalId,
                        physicalId,
                        resourceType
                    });
                }
            });

            this._addExternalResourcesFromCloudFormationQueries(flatDiscovery, discovery, existingLogicalIds);
        } else {
            if (flatDiscovery.defaultVpcId && typeof flatDiscovery.defaultVpcId === 'string') {
                discovery.external.push({
                    physicalId: flatDiscovery.defaultVpcId,
                    resourceType: 'AWS::EC2::VPC',
                    source: 'aws-discovery'
                });
            }

            if (flatDiscovery.defaultSecurityGroupId && typeof flatDiscovery.defaultSecurityGroupId === 'string') {
                discovery.external.push({
                    physicalId: flatDiscovery.defaultSecurityGroupId,
                    resourceType: 'AWS::EC2::SecurityGroup',
                    source: 'aws-discovery'
                });
            }

            if (flatDiscovery.privateSubnetId1 && typeof flatDiscovery.privateSubnetId1 === 'string') {
                discovery.external.push({
                    physicalId: flatDiscovery.privateSubnetId1,
                    resourceType: 'AWS::EC2::Subnet',
                    source: 'aws-discovery'
                });
            }

            if (flatDiscovery.privateSubnetId2 && typeof flatDiscovery.privateSubnetId2 === 'string') {
                discovery.external.push({
                    physicalId: flatDiscovery.privateSubnetId2,
                    resourceType: 'AWS::EC2::Subnet',
                    source: 'aws-discovery'
                });
            }

            const natIsProperlyPlaced = flatDiscovery.natGatewayInPrivateSubnet !== true;

            if (flatDiscovery.natGatewayId && typeof flatDiscovery.natGatewayId === 'string' && natIsProperlyPlaced) {
                discovery.external.push({
                    physicalId: flatDiscovery.natGatewayId,
                    resourceType: 'AWS::EC2::NatGateway',
                    source: 'aws-discovery'
                });
            }

            if (flatDiscovery.existingNatGatewayId && typeof flatDiscovery.existingNatGatewayId === 'string' && natIsProperlyPlaced) {
                discovery.external.push({
                    physicalId: flatDiscovery.existingNatGatewayId,
                    resourceType: 'AWS::EC2::NatGateway',
                    source: 'aws-discovery'
                });
            }

            if (flatDiscovery.s3VpcEndpointId && typeof flatDiscovery.s3VpcEndpointId === 'string') {
                discovery.external.push({
                    physicalId: flatDiscovery.s3VpcEndpointId,
                    resourceType: 'AWS::EC2::VPCEndpoint',
                    source: 'aws-discovery',
                    properties: { ServiceName: 's3' }
                });
            }

            if (flatDiscovery.dynamodbVpcEndpointId && typeof flatDiscovery.dynamodbVpcEndpointId === 'string') {
                discovery.external.push({
                    physicalId: flatDiscovery.dynamodbVpcEndpointId,
                    resourceType: 'AWS::EC2::VPCEndpoint',
                    source: 'aws-discovery',
                    properties: { ServiceName: 'dynamodb' }
                });
            }

            if (flatDiscovery.kmsVpcEndpointId && typeof flatDiscovery.kmsVpcEndpointId === 'string') {
                discovery.external.push({
                    physicalId: flatDiscovery.kmsVpcEndpointId,
                    resourceType: 'AWS::EC2::VPCEndpoint',
                    source: 'aws-discovery',
                    properties: { ServiceName: 'kms' }
                });
            }

            if (flatDiscovery.secretsManagerVpcEndpointId && typeof flatDiscovery.secretsManagerVpcEndpointId === 'string') {
                discovery.external.push({
                    physicalId: flatDiscovery.secretsManagerVpcEndpointId,
                    resourceType: 'AWS::EC2::VPCEndpoint',
                    source: 'aws-discovery',
                    properties: { ServiceName: 'secretsmanager' }
                });
            }

            if (flatDiscovery.sqsVpcEndpointId && typeof flatDiscovery.sqsVpcEndpointId === 'string') {
                discovery.external.push({
                    physicalId: flatDiscovery.sqsVpcEndpointId,
                    resourceType: 'AWS::EC2::VPCEndpoint',
                    source: 'aws-discovery',
                    properties: { ServiceName: 'sqs' }
                });
            }

            if (flatDiscovery.ssmVpcEndpointId && typeof flatDiscovery.ssmVpcEndpointId === 'string') {
                discovery.external.push({
                    physicalId: flatDiscovery.ssmVpcEndpointId,
                    resourceType: 'AWS::EC2::VPCEndpoint',
                    source: 'aws-discovery',
                    properties: { ServiceName: 'ssm' }
                });
            }
        }

        discovery.defaultVpcId = flatDiscovery.defaultVpcId;
        discovery.defaultSecurityGroupId = flatDiscovery.defaultSecurityGroupId;
        discovery.privateSubnetId1 = flatDiscovery.privateSubnetId1;
        discovery.privateSubnetId2 = flatDiscovery.privateSubnetId2;
        discovery.natGatewayId = flatDiscovery.natGatewayId;
        discovery.lambdaSecurityGroupId = flatDiscovery.lambdaSecurityGroupId;

        return discovery;
    }

    /**
     * Add external resources that were discovered via CloudFormation queries
     * (e.g., VPC ID extracted from security group, subnets from route table associations)
     * 
     * @private
     */
    _addExternalResourcesFromCloudFormationQueries(flatDiscovery, discovery, existingLogicalIds) {
        if (flatDiscovery.defaultVpcId && 
            typeof flatDiscovery.defaultVpcId === 'string' &&
            !existingLogicalIds.includes('FriggVPC')) {
            discovery.external.push({
                physicalId: flatDiscovery.defaultVpcId,
                resourceType: 'AWS::EC2::VPC',
                source: 'cloudformation-query'
            });
        }

        if (flatDiscovery.privateSubnetId1 && 
            typeof flatDiscovery.privateSubnetId1 === 'string' &&
            !existingLogicalIds.includes('FriggPrivateSubnet1')) {
            discovery.external.push({
                physicalId: flatDiscovery.privateSubnetId1,
                resourceType: 'AWS::EC2::Subnet',
                source: 'cloudformation-query'
            });
        }

        if (flatDiscovery.privateSubnetId2 && 
            typeof flatDiscovery.privateSubnetId2 === 'string' &&
            !existingLogicalIds.includes('FriggPrivateSubnet2')) {
            discovery.external.push({
                physicalId: flatDiscovery.privateSubnetId2,
                resourceType: 'AWS::EC2::Subnet',
                source: 'cloudformation-query'
            });
        }

        if (flatDiscovery.existingNatGatewayId && 
            typeof flatDiscovery.existingNatGatewayId === 'string' &&
            !existingLogicalIds.includes('FriggNATGateway') &&
            !existingLogicalIds.includes('FriggNatGateway')) {
            discovery.external.push({
                physicalId: flatDiscovery.existingNatGatewayId,
                resourceType: 'AWS::EC2::NatGateway',
                source: 'cloudformation-query'
            });
        }
    }

    /**
     * Translate legacy configuration (management modes) to new ownership-based configuration
     * Provides backwards compatibility for existing app definitions
     */
    translateLegacyConfig(appDefinition, discoveredResources) {
        if (appDefinition.vpc?.ownership) {
            return appDefinition;
        }

        const translated = JSON.parse(JSON.stringify(appDefinition));

        if (!translated.vpc.ownership) {
            translated.vpc.ownership = {};
        }
        if (!translated.vpc.external) {
            translated.vpc.external = {};
        }
        if (!translated.vpc.config) {
            translated.vpc.config = {};
        }

        const globalMode = appDefinition.managementMode || 'discover';
        const vpcIsolation = appDefinition.vpcIsolation || 'shared';

        if (globalMode === 'managed') {
            this.warnIgnoredOptions(appDefinition);

            if (vpcIsolation === 'isolated') {
                const hasStackVpc = discoveredResources?.defaultVpcId && typeof discoveredResources.defaultVpcId === 'string';

                if (hasStackVpc) {
                    translated.vpc.ownership.vpc = 'auto';
                    translated.vpc.ownership.securityGroup = 'auto';
                    translated.vpc.ownership.subnets = 'auto';
                    translated.vpc.config.selfHeal = true;
                    console.log(`  managementMode='managed' + vpcIsolation='isolated' → stack has VPC, reusing`);
                } else {
                    translated.vpc.ownership.vpc = 'stack';
                    translated.vpc.ownership.securityGroup = 'stack';
                    translated.vpc.ownership.subnets = 'stack';
                    translated.vpc.ownership.natGateway = 'stack';
                    translated.vpc.config.natGateway = { enable: true };
                    console.log(`  managementMode='managed' + vpcIsolation='isolated' → no stack VPC, creating new`);
                }
            } else {
                translated.vpc.ownership.vpc = 'auto';
                translated.vpc.ownership.securityGroup = 'auto';
                translated.vpc.ownership.subnets = 'auto';
                translated.vpc.config.selfHeal = true;
            }
        } else if (globalMode === 'existing') {
            translated.vpc.ownership.vpc = 'external';
            translated.vpc.ownership.securityGroup = 'external';
            translated.vpc.ownership.subnets = 'external';
        }

        const honorLegacyModes = globalMode !== 'managed';

        const vpcManagement = honorLegacyModes ? appDefinition.vpc?.management : undefined;
        if (vpcManagement === 'create-new') {
            translated.vpc.ownership.vpc = 'stack';
            translated.vpc.ownership.securityGroup = 'stack';
            translated.vpc.ownership.subnets = 'stack';
        } else if (vpcManagement === 'use-existing') {
            translated.vpc.ownership.vpc = 'external';
            translated.vpc.external.vpcId = appDefinition.vpc.vpcId;

            if (appDefinition.vpc.securityGroupIds) {
                translated.vpc.ownership.securityGroup = 'external';
                translated.vpc.external.securityGroupIds = appDefinition.vpc.securityGroupIds;
            }

            if (appDefinition.vpc.subnets?.ids) {
                translated.vpc.ownership.subnets = 'external';
                translated.vpc.external.subnetIds = appDefinition.vpc.subnets.ids;
            }
        } else if (vpcManagement === 'discover') {
            translated.vpc.ownership.vpc = 'auto';
            translated.vpc.ownership.securityGroup = 'auto';
            translated.vpc.ownership.subnets = 'auto';
        }

        if (honorLegacyModes && appDefinition.vpc?.shareAcrossStages !== undefined) {
            if (appDefinition.vpc.shareAcrossStages) {
                translated.vpc.ownership.vpc = 'auto';
                translated.vpc.ownership.subnets = 'auto';
            } else {
                translated.vpc.ownership.vpc = 'stack';
                translated.vpc.ownership.subnets = 'stack';
                translated.vpc.ownership.natGateway = 'stack';
                translated.vpc.config.natGateway = { enable: true };
            }
        }

        if (honorLegacyModes && appDefinition.vpc?.natGateway?.management === 'createAndManage') {
            translated.vpc.ownership.natGateway = 'auto';
            translated.vpc.config.natGateway = { enable: true };
        } else if (appDefinition.vpc?.natGateway?.id) {
            translated.vpc.ownership.natGateway = 'external';
            translated.vpc.external.natGatewayId = appDefinition.vpc.natGateway.id;
        }

        const subnetManagement = honorLegacyModes ? appDefinition.vpc?.subnets?.management : undefined;
        if (subnetManagement === 'create') {
            translated.vpc.ownership.subnets = 'stack';
        } else if (subnetManagement === 'use-existing' && appDefinition.vpc.subnets.ids) {
            translated.vpc.ownership.subnets = 'external';
            translated.vpc.external.subnetIds = appDefinition.vpc.subnets.ids;
        }

        if (appDefinition.vpc?.cidrBlock) {
            translated.vpc.config.cidrBlock = appDefinition.vpc.cidrBlock;
        }
        if (appDefinition.vpc?.enableVPCEndpoints !== undefined) {
            translated.vpc.config.enableVpcEndpoints = appDefinition.vpc.enableVPCEndpoints;
        }
        if (appDefinition.vpc?.selfHeal !== undefined) {
            translated.vpc.config.selfHeal = appDefinition.vpc.selfHeal;
        }

        return translated;
    }

    /**
     * Build complete VPC infrastructure using ownership-based architecture
     */
    async build(appDefinition, discoveredResources) {
        console.log(`\n[${this.name}] Building VPC infrastructure...`);

        appDefinition = this.translateLegacyConfig(appDefinition, discoveredResources);

        const discovery = discoveredResources._structured || this.convertFlatDiscoveryToStructured(discoveredResources, appDefinition);

        const resolver = new VpcResourceResolver();
        const decisions = resolver.resolveAll(appDefinition, discovery);

        console.log('\n  📋 Resource Ownership Decisions:');
        console.log(`     VPC: ${decisions.vpc.ownership} - ${decisions.vpc.reason}`);
        console.log(`     Security Group: ${decisions.securityGroup.ownership} - ${decisions.securityGroup.reason}`);
        console.log(`     Subnets: ${decisions.subnets.ownership} - ${decisions.subnets.reason}`);
        console.log(`     NAT Gateway: ${decisions.natGateway.ownership || 'disabled'} - ${decisions.natGateway.reason}`);
        console.log(`     VPC Endpoints:`);
        console.log(`       S3: ${decisions.vpcEndpoints.s3.ownership || 'disabled'} - ${decisions.vpcEndpoints.s3.reason}`);
        console.log(`       DynamoDB: ${decisions.vpcEndpoints.dynamodb.ownership || 'disabled'} - ${decisions.vpcEndpoints.dynamodb.reason}`);

        const result = {
            resources: {},
            vpcConfig: {
                securityGroupIds: [],
                subnetIds: [],
            },
            iamStatements: [],
            outputs: {},
            environment: {},
            discovery: discoveredResources,  // Store for backwards compatibility checks
        };

        this.addVpcIamPermissions(result);

        this.buildVpcFromDecision(decisions.vpc, appDefinition, result);

        this.buildSecurityGroupFromDecision(decisions.securityGroup, appDefinition, result);

        this.buildSubnetsFromDecision(decisions.subnets, appDefinition, discoveredResources, result);

        this.buildNatGatewayFromDecision(decisions.natGateway, appDefinition, discoveredResources, result);

        this.buildVpcEndpointsFromDecisions(decisions.vpcEndpoints, decisions.securityGroup, appDefinition, discoveredResources, result);

        result.environment.VPC_ENABLED = 'true';

        console.log(`\n[${this.name}] ✅ VPC infrastructure built successfully`);
        console.log(`  - VPC ID: ${result.vpcId || 'from discovery'}`);
        console.log(`  - Subnets: ${result.vpcConfig.subnetIds.length}`);
        console.log(`  - Security Groups: ${result.vpcConfig.securityGroupIds.length}`);

        return result;
    }

    /**
     * Add IAM permissions for VPC-enabled Lambda functions
     */
    addVpcIamPermissions(result) {
        result.iamStatements.push({
            Effect: 'Allow',
            Action: [
                'ec2:CreateNetworkInterface',
                'ec2:DescribeNetworkInterfaces',
                'ec2:DeleteNetworkInterface',
                'ec2:AttachNetworkInterface',
                'ec2:DetachNetworkInterface',
            ],
            Resource: '*',
        });
    }

    /**
     * Build VPC based on ownership decision
     *
     * For STACK ownership: ALWAYS add definitions to template.
     */
    buildVpcFromDecision(decision, appDefinition, result) {
        if (decision.ownership === ResourceOwnership.STACK) {
            if (decision.physicalId) {
                console.log(`  → Adding VPC definition to template (existing: ${decision.physicalId})`);
            } else {
                console.log('  → Adding VPC definition to template (new)');
            }

            const cidrBlock = appDefinition.vpc?.config?.cidrBlock || appDefinition.vpc?.cidrBlock || '10.0.0.0/16';

            result.resources.FriggVPC = {
                Type: 'AWS::EC2::VPC',
                Properties: {
                    CidrBlock: cidrBlock,
                    EnableDnsHostnames: true,
                    EnableDnsSupport: true,
                    Tags: [
                        { Key: 'Name', Value: '${self:service}-${self:provider.stage}-vpc' },
                        { Key: 'ManagedBy', Value: 'Frigg' },
                        { Key: 'Service', Value: '${self:service}' },
                        { Key: 'Stage', Value: '${self:provider.stage}' },
                    ],
                },
            };

            result.resources.FriggInternetGateway = {
                Type: 'AWS::EC2::InternetGateway',
                Properties: {
                    Tags: [
                        { Key: 'Name', Value: '${self:service}-${self:provider.stage}-igw' },
                        { Key: 'ManagedBy', Value: 'Frigg' },
                    ],
                },
            };

            result.resources.FriggVPCGatewayAttachment = {
                Type: 'AWS::EC2::VPCGatewayAttachment',
                Properties: {
                    VpcId: { Ref: 'FriggVPC' },
                    InternetGatewayId: { Ref: 'FriggInternetGateway' },
                },
            };

            result.vpcId = { Ref: 'FriggVPC' };
            console.log('  ✅ VPC definition added to template');
        } else if (decision.ownership === ResourceOwnership.EXTERNAL) {
            result.vpcId = decision.physicalId;
            console.log(`  ✓ Using external VPC: ${decision.physicalId}`);
        }
    }

    /**
     * Build Security Group based on ownership decision
     */
    buildSecurityGroupFromDecision(decision, appDefinition, result) {
        if (decision.ownership === ResourceOwnership.STACK) {
            console.log('  → Adding Lambda Security Group to template...');

            result.resources.FriggLambdaSecurityGroup = {
                Type: 'AWS::EC2::SecurityGroup',
                Properties: {
                    GroupDescription: 'Security group for Frigg Lambda functions',
                    VpcId: result.vpcId,
                    SecurityGroupEgress: [
                        { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '0.0.0.0/0', Description: 'HTTPS outbound' },
                        { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0', Description: 'HTTP outbound' },
                        { IpProtocol: 'tcp', FromPort: 53, ToPort: 53, CidrIp: '0.0.0.0/0', Description: 'DNS TCP' },
                        { IpProtocol: 'udp', FromPort: 53, ToPort: 53, CidrIp: '0.0.0.0/0', Description: 'DNS UDP' },
                        { IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432, CidrIp: '0.0.0.0/0', Description: 'PostgreSQL' },
                        { IpProtocol: 'tcp', FromPort: 27017, ToPort: 27017, CidrIp: '0.0.0.0/0', Description: 'MongoDB' },
                    ],
                    Tags: [
                        { Key: 'Name', Value: '${self:service}-${self:provider.stage}-lambda-sg' },
                        { Key: 'ManagedBy', Value: 'Frigg' },
                    ],
                },
            };

            result.vpcConfig.securityGroupIds = [{ Ref: 'FriggLambdaSecurityGroup' }];
            console.log('  ✅ Security Group added to template');
        } else if (decision.ownership === ResourceOwnership.EXTERNAL) {
            const sgIds = decision.physicalIds?.length
                ? decision.physicalIds
                : Array.isArray(decision.physicalId) ? decision.physicalId : [decision.physicalId];
            result.vpcConfig.securityGroupIds = sgIds;
            console.log(`  ✓ Using external security group(s): ${sgIds.join(', ')}`);
        }
    }

    /**
     * Build Subnets based on ownership decision
     */
    buildSubnetsFromDecision(decision, appDefinition, discoveredResources, result) {
        if (decision.ownership === ResourceOwnership.STACK) {
            if (!decision.physicalIds || decision.physicalIds.length < 2) {
                const selfHeal = appDefinition.vpc?.config?.selfHeal !== false;
                if (!selfHeal) {
                    throw new Error(
                        'No subnets discovered. Enable vpc.selfHeal, set subnets.management to "create", or provide subnet IDs.'
                    );
                }
            }

            if (decision.physicalIds && decision.physicalIds.length >= 2) {
                console.log(`  → Adding subnet definitions to template (existing: ${decision.physicalIds.join(', ')})`);
            } else {
                console.log('  → Adding subnet definitions to template (new)');
            }

            this.createSubnetsInTemplate(appDefinition, result, discoveredResources);

            result.vpcConfig.subnetIds = [
                { Ref: 'FriggPrivateSubnet1' },
                { Ref: 'FriggPrivateSubnet2' }
            ];
        } else if (decision.ownership === ResourceOwnership.EXTERNAL) {
            result.vpcConfig.subnetIds = decision.physicalIds;
            console.log(`  ✓ Using external subnets: ${decision.physicalIds.join(', ')}`);
        }
    }

    /**
     * Create subnet resources in CloudFormation template
     */
    createSubnetsInTemplate(appDefinition, result, discoveredResources) {
        const vpcId = result.vpcId;

        const cidrs = this.generateSubnetCidrsForNewVpc(vpcId, discoveredResources);

        result.resources.FriggPrivateSubnet1 = {
            Type: 'AWS::EC2::Subnet',
            DeletionPolicy: 'Retain',
            Properties: {
                VpcId: vpcId,
                CidrBlock: cidrs.private1,
                AvailabilityZone: { 'Fn::Select': [0, { 'Fn::GetAZs': '' }] },
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-private-1' },
                    { Key: 'Type', Value: 'Private' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                ],
            },
        };

        result.resources.FriggPrivateSubnet2 = {
            Type: 'AWS::EC2::Subnet',
            DeletionPolicy: 'Retain',
            Properties: {
                VpcId: vpcId,
                CidrBlock: cidrs.private2,
                AvailabilityZone: { 'Fn::Select': [1, { 'Fn::GetAZs': '' }] },
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-private-2' },
                    { Key: 'Type', Value: 'Private' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                ],
            },
        };

        result.resources.FriggPublicSubnet = {
            Type: 'AWS::EC2::Subnet',
            Properties: {
                VpcId: vpcId,
                CidrBlock: cidrs.public1,
                MapPublicIpOnLaunch: true,
                AvailabilityZone: { 'Fn::Select': [0, { 'Fn::GetAZs': '' }] },
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-public-1' },
                    { Key: 'Type', Value: 'Public' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                ],
            },
        };

        result.resources.FriggPublicSubnet2 = {
            Type: 'AWS::EC2::Subnet',
            Properties: {
                VpcId: vpcId,
                CidrBlock: cidrs.public2,
                MapPublicIpOnLaunch: true,
                AvailabilityZone: { 'Fn::Select': [1, { 'Fn::GetAZs': '' }] },
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-public-2' },
                    { Key: 'Type', Value: 'Public' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                ],
            },
        };

        result.vpcConfig.subnetIds = [
            { Ref: 'FriggPrivateSubnet1' },
            { Ref: 'FriggPrivateSubnet2' },
        ];

        discoveredResources.privateSubnetId1 = { Ref: 'FriggPrivateSubnet1' };
        discoveredResources.privateSubnetId2 = { Ref: 'FriggPrivateSubnet2' };
        discoveredResources.publicSubnetId1 = { Ref: 'FriggPublicSubnet' };
        discoveredResources.publicSubnetId2 = { Ref: 'FriggPublicSubnet2' };

        console.log('  ✅ Subnet resources added to template');
    }

    /**
     * Generate subnet CIDRs for new VPC or existing VPC
     */
    generateSubnetCidrsForNewVpc(vpcId, discoveredResources) {
        if (typeof vpcId === 'object' && vpcId.Ref === 'FriggVPC') {
            return {
                private1: { 'Fn::Select': [0, { 'Fn::Cidr': ['10.0.0.0/16', 4, 8] }] },
                private2: { 'Fn::Select': [1, { 'Fn::Cidr': ['10.0.0.0/16', 4, 8] }] },
                public1: { 'Fn::Select': [2, { 'Fn::Cidr': ['10.0.0.0/16', 4, 8] }] },
                public2: { 'Fn::Select': [3, { 'Fn::Cidr': ['10.0.0.0/16', 4, 8] }] },
            };
        }

        const existingCidrs = new Set();
        if (discoveredResources?.subnets) {
            for (const subnet of discoveredResources.subnets) {
                if (subnet.CidrBlock) {
                    existingCidrs.add(subnet.CidrBlock);
                }
            }
        }

        const findAvailableCidr = (startOctet, endOctet) => {
            for (let octet = startOctet; octet <= endOctet; octet++) {
                const candidate = `172.31.${octet}.0/24`;
                if (!existingCidrs.has(candidate)) {
                    existingCidrs.add(candidate);
                    return candidate;
                }
            }
            return `172.31.${startOctet}.0/24`;
        };

        return {
            private1: findAvailableCidr(240, 249),
            private2: findAvailableCidr(240, 249),
            public1: findAvailableCidr(250, 255),
            public2: findAvailableCidr(250, 255),
        };
    }

    /**
     * Build NAT Gateway based on ownership decision
     */
    buildNatGatewayFromDecision(decision, appDefinition, discoveredResources, result) {
        if (!decision.ownership) {
            console.log('  ⊝ NAT Gateway disabled');
            return;
        }

        if (decision.ownership === ResourceOwnership.STACK) {
            if (decision.physicalId) {
                console.log(`  ✓ NAT Gateway in stack: ${decision.physicalId}`);
                this.createNatGatewayRouting(appDefinition, discoveredResources, result, { Ref: 'FriggNATGateway' });
            } else {
                console.log('  → Creating NAT Gateway in template...');
                this.createNatGatewayInTemplate(appDefinition, discoveredResources, result);
            }
        } else if (decision.ownership === ResourceOwnership.EXTERNAL) {
            console.log(`  ✓ Using external NAT Gateway: ${decision.physicalId}`);
            result.natGatewayId = decision.physicalId;
            this.createNatGatewayRouting(appDefinition, discoveredResources, result, decision.physicalId);
        }
    }

    /**
     * Create NAT Gateway resources in CloudFormation template
     */
    createNatGatewayInTemplate(appDefinition, discoveredResources, result) {
        result.resources.FriggNATGatewayEIP = {
            Type: 'AWS::EC2::EIP',
            DeletionPolicy: 'Retain',
            UpdateReplacePolicy: 'Retain',
            Properties: {
                Domain: 'vpc',
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-nat-eip' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                ],
            },
        };

        result.resources.FriggNATGateway = {
            Type: 'AWS::EC2::NatGateway',
            DeletionPolicy: 'Retain',
            UpdateReplacePolicy: 'Retain',
            Properties: {
                AllocationId: { 'Fn::GetAtt': ['FriggNATGatewayEIP', 'AllocationId'] },
                SubnetId: discoveredResources.publicSubnetId1 || { Ref: 'FriggPublicSubnet' },
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-nat' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                ],
            },
        };

        this.createPublicRouting(appDefinition, discoveredResources, result);

        this.createNatGatewayRouting(appDefinition, discoveredResources, result, { Ref: 'FriggNATGateway' });

        console.log('  ✅ NAT Gateway resources added to template');
    }

    /**
     * Build VPC Endpoints based on ownership decisions
     */
    buildVpcEndpointsFromDecisions(endpointDecisions, securityGroupDecision, appDefinition, discoveredResources, result) {
        const decisions = endpointDecisions; // For backwards compatibility with existing code
        const endpointsToCreate = [];
        const endpointsInStack = [];
        const externalEndpoints = [];

        Object.entries(decisions).forEach(([type, decision]) => {
            if (decision.ownership === ResourceOwnership.STACK && !decision.physicalId) {
                endpointsToCreate.push(type);
            } else if (decision.ownership === ResourceOwnership.STACK && decision.physicalId) {
                endpointsInStack.push(type);
            } else if (decision.ownership === ResourceOwnership.EXTERNAL) {
                externalEndpoints.push(type);
            }
        });

        if (endpointsInStack.length > 0) {
            console.log(`  ✓ VPC Endpoints in stack: ${endpointsInStack.join(', ')}`);
            this._addStackManagedEndpointsToTemplate(decisions, securityGroupDecision, discoveredResources, result);
        }

        if (externalEndpoints.length > 0) {
            console.log(`  ✓ External VPC Endpoints: ${externalEndpoints.join(', ')}`);
        }

        if (endpointsToCreate.length === 0) {
            if (endpointsInStack.length === 0 && externalEndpoints.length === 0) {
                console.log('  ⊝ VPC Endpoints disabled');
            }
            return;
        }

        console.log(`  → Creating VPC Endpoints: ${endpointsToCreate.join(', ')}...`);

        const vpcId = result.vpcId;

        if (!result.resources.FriggLambdaRouteTable) {
            result.resources.FriggLambdaRouteTable = {
                Type: 'AWS::EC2::RouteTable',
                Properties: {
                    VpcId: vpcId,
                    Tags: [
                        { Key: 'Name', Value: '${self:service}-${self:provider.stage}-lambda-rt' },
                        { Key: 'ManagedBy', Value: 'Frigg' },
                    ],
                },
            };
        }

        this.ensureSubnetAssociations(appDefinition, discoveredResources, result);

        if (endpointsToCreate.includes('s3')) {
            result.resources.FriggS3VPCEndpoint = {
                Type: 'AWS::EC2::VPCEndpoint',
                Properties: {
                    VpcId: vpcId,
                    ServiceName: 'com.amazonaws.${self:provider.region}.s3',
                    VpcEndpointType: 'Gateway',
                    RouteTableIds: [{ Ref: 'FriggLambdaRouteTable' }],
                },
            };
        }

        if (endpointsToCreate.includes('dynamodb')) {
            result.resources.FriggDynamoDBVPCEndpoint = {
                Type: 'AWS::EC2::VPCEndpoint',
                Properties: {
                    VpcId: vpcId,
                    ServiceName: 'com.amazonaws.${self:provider.region}.dynamodb',
                    VpcEndpointType: 'Gateway',
                    RouteTableIds: [{ Ref: 'FriggLambdaRouteTable' }],
                },
            };
        }

        const needsInterfaceEndpoints = endpointsToCreate.some(type => ['kms', 'secretsManager', 'sqs', 'ssm'].includes(type));
        if (needsInterfaceEndpoints) {
            let sourceSgId;
            if (securityGroupDecision.ownership === ResourceOwnership.STACK) {
                sourceSgId = { Ref: 'FriggLambdaSecurityGroup' };
            } else {
                sourceSgId = securityGroupDecision.physicalIds[0];
            }

            result.resources.FriggVPCEndpointSecurityGroup = {
                Type: 'AWS::EC2::SecurityGroup',
                Properties: {
                    GroupDescription: 'Security group for VPC Endpoints',
                    VpcId: vpcId,
                    SecurityGroupIngress: [
                        {
                            IpProtocol: 'tcp',
                            FromPort: 443,
                            ToPort: 443,
                            SourceSecurityGroupId: sourceSgId,
                            Description: 'HTTPS from Lambda',
                        },
                    ],
                    Tags: [
                        { Key: 'Name', Value: '${self:service}-${self:provider.stage}-vpc-endpoint-sg' },
                        { Key: 'ManagedBy', Value: 'Frigg' },
                    ],
                },
            };
        }

        if (endpointsToCreate.includes('kms')) {
            result.resources.FriggKMSVPCEndpoint = {
                Type: 'AWS::EC2::VPCEndpoint',
                Properties: {
                    VpcId: vpcId,
                    ServiceName: 'com.amazonaws.${self:provider.region}.kms',
                    VpcEndpointType: 'Interface',
                    SubnetIds: result.vpcConfig.subnetIds,
                    SecurityGroupIds: [{ Ref: 'FriggVPCEndpointSecurityGroup' }],
                    PrivateDnsEnabled: true,
                },
            };
        }

        if (endpointsToCreate.includes('secretsManager')) {
            result.resources.FriggSecretsManagerVPCEndpoint = {
                Type: 'AWS::EC2::VPCEndpoint',
                Properties: {
                    VpcId: vpcId,
                    ServiceName: 'com.amazonaws.${self:provider.region}.secretsmanager',
                    VpcEndpointType: 'Interface',
                    SubnetIds: result.vpcConfig.subnetIds,
                    SecurityGroupIds: [{ Ref: 'FriggVPCEndpointSecurityGroup' }],
                    PrivateDnsEnabled: true,
                },
            };
        }

        if (endpointsToCreate.includes('sqs')) {
            result.resources.FriggSQSVPCEndpoint = {
                Type: 'AWS::EC2::VPCEndpoint',
                Properties: {
                    VpcId: vpcId,
                    ServiceName: 'com.amazonaws.${self:provider.region}.sqs',
                    VpcEndpointType: 'Interface',
                    SubnetIds: result.vpcConfig.subnetIds,
                    SecurityGroupIds: [{ Ref: 'FriggVPCEndpointSecurityGroup' }],
                    PrivateDnsEnabled: true,
                },
            };
        }

        if (endpointsToCreate.includes('ssm')) {
            result.resources.FriggSSMVPCEndpoint = {
                Type: 'AWS::EC2::VPCEndpoint',
                Properties: {
                    VpcId: vpcId,
                    ServiceName: 'com.amazonaws.${self:provider.region}.ssm',
                    VpcEndpointType: 'Interface',
                    SubnetIds: result.vpcConfig.subnetIds,
                    SecurityGroupIds: [{ Ref: 'FriggVPCEndpointSecurityGroup' }],
                    PrivateDnsEnabled: true,
                },
            };
        }

        console.log(`  ✅ VPC Endpoint resources added to template`);
    }

    /**
     * Perform self-healing checks and fixes
     */
    performSelfHealing(discoveredResources, appDefinition) {
        console.log('🔧 VPC Self-healing mode enabled - checking for misconfigurations...');

        const healingReport = {
            healed: [],
            warnings: [],
            errors: [],
        };

        if (discoveredResources.natGatewayInPrivateSubnet) {
            healingReport.warnings.push(
                `NAT Gateway ${discoveredResources.natGatewayInPrivateSubnet} is in a private subnet`
            );
            healingReport.healed.push(
                'Will create new NAT Gateway in public subnet'
            );
            discoveredResources.needsNewNatGateway = true;
        }

        if (discoveredResources.orphanedElasticIps?.length > 0) {
            healingReport.warnings.push(
                `Found ${discoveredResources.orphanedElasticIps.length} orphaned Elastic IPs`
            );
        }

        if (discoveredResources.privateSubnetsWithWrongRoutes?.length > 0) {
            healingReport.warnings.push(
                `Found ${discoveredResources.privateSubnetsWithWrongRoutes.length} subnets with wrong routes`
            );
            healingReport.healed.push('Will create correct route tables');
        }

        if (healingReport.healed.length > 0) {
            console.log('  ✅ Self-healing actions:');
            healingReport.healed.forEach(action => console.log(`     - ${action}`));
        }
        if (healingReport.warnings.length > 0) {
            console.log('  ⚠️  Issues detected:');
            healingReport.warnings.forEach(warning => console.log(`     - ${warning}`));
        }

        return healingReport;
    }

    /**
     * Add stack-managed VPC endpoints back to template
     * 
     * CRITICAL: CloudFormation will DELETE resources that exist in the previous template
     * but are missing from the new template. We must re-add discovered stack-managed
     * endpoints to prevent CloudFormation from deleting them.
     * 
     * @private
     */
    _addStackManagedEndpointsToTemplate(endpointDecisions, securityGroupDecision, discoveredResources, result) {
        const decisions = endpointDecisions; // For backwards compatibility
        const vpcId = result.vpcId;
        
        const existingLogicalIds = discoveredResources?.existingLogicalIds || [];
        
        
        const logicalIdMap = {
            s3: existingLogicalIds.includes('VPCEndpointS3') ? 'VPCEndpointS3' : 'FriggS3VPCEndpoint',
            dynamodb: existingLogicalIds.includes('VPCEndpointDynamoDB') ? 'VPCEndpointDynamoDB' : 'FriggDynamoDBVPCEndpoint',
            kms: existingLogicalIds.includes('VPCEndpointKMS') ? 'VPCEndpointKMS' : 'FriggKMSVPCEndpoint',
            secretsManager: existingLogicalIds.includes('VPCEndpointSecretsManager') ? 'VPCEndpointSecretsManager' : 'FriggSecretsManagerVPCEndpoint',
            sqs: existingLogicalIds.includes('VPCEndpointSQS') ? 'VPCEndpointSQS' : 'FriggSQSVPCEndpoint',
            ssm: existingLogicalIds.includes('VPCEndpointSSM') ? 'VPCEndpointSSM' : 'FriggSSMVPCEndpoint'
        };

        Object.entries(decisions).forEach(([type, decision]) => {
            if (decision.ownership === ResourceOwnership.STACK) {
                const logicalId = logicalIdMap[type];
                
                if (type === 's3') {
                    result.resources[logicalId] = {
                        Type: 'AWS::EC2::VPCEndpoint',
                        Properties: {
                            VpcId: vpcId,
                            ServiceName: 'com.amazonaws.${self:provider.region}.s3',
                            VpcEndpointType: 'Gateway',
                            RouteTableIds: [{ Ref: 'FriggLambdaRouteTable' }]
                        }
                    };
                } else if (type === 'dynamodb') {
                    result.resources[logicalId] = {
                        Type: 'AWS::EC2::VPCEndpoint',
                        Properties: {
                            VpcId: vpcId,
                            ServiceName: 'com.amazonaws.${self:provider.region}.dynamodb',
                            VpcEndpointType: 'Gateway',
                            RouteTableIds: [{ Ref: 'FriggLambdaRouteTable' }]
                        }
                    };
                } else {
                    const serviceMap = {
                        kms: 'kms',
                        secretsManager: 'secretsmanager',
                        sqs: 'sqs',
                        ssm: 'ssm'
                    };
                    
                    result.resources[logicalId] = {
                        Type: 'AWS::EC2::VPCEndpoint',
                        Properties: {
                            VpcId: vpcId,
                            ServiceName: `com.amazonaws.\${self:provider.region}.${serviceMap[type]}`,
                            VpcEndpointType: 'Interface',
                            SubnetIds: result.vpcConfig.subnetIds,
                            SecurityGroupIds: [{ Ref: 'FriggVPCEndpointSecurityGroup' }],
                            PrivateDnsEnabled: true
                        }
                    };
                }
            }
        });

        const hasInterfaceEndpoints = ['kms', 'secretsManager', 'sqs', 'ssm'].some(
            type => decisions[type]?.ownership === ResourceOwnership.STACK && decisions[type]?.physicalId
        );

        if (hasInterfaceEndpoints && !result.resources.FriggVPCEndpointSecurityGroup) {
            let sourceSgId;
            if (securityGroupDecision.ownership === ResourceOwnership.STACK) {
                sourceSgId = { Ref: 'FriggLambdaSecurityGroup' };
            } else {
                sourceSgId = securityGroupDecision.physicalIds[0];
            }

            result.resources.FriggVPCEndpointSecurityGroup = {
                Type: 'AWS::EC2::SecurityGroup',
                Properties: {
                    GroupDescription: 'Security group for VPC Endpoints',
                    VpcId: vpcId,
                    SecurityGroupIngress: [
                        {
                            IpProtocol: 'tcp',
                            FromPort: 443,
                            ToPort: 443,
                            SourceSecurityGroupId: sourceSgId
                        }
                    ],
                    Tags: [
                        { Key: 'Name', Value: '${self:service}-${self:provider.stage}-vpc-endpoint-sg' },
                        { Key: 'ManagedBy', Value: 'Frigg' }
                    ]
                }
            };
        }
    }

    /**
     * Build new VPC from scratch
     */
    async buildNewVpc(appDefinition, discoveredResources, result) {
        console.log('  Creating new VPC infrastructure...');

        const cidrBlock = appDefinition.vpc.cidrBlock || '10.0.0.0/16';

        result.resources.FriggVPC = {
            Type: 'AWS::EC2::VPC',
            Properties: {
                CidrBlock: cidrBlock,
                EnableDnsHostnames: true,
                EnableDnsSupport: true,
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-vpc' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                    { Key: 'Service', Value: '${self:service}' },
                    { Key: 'Stage', Value: '${self:provider.stage}' },
                ],
            },
        };

        result.resources.FriggInternetGateway = {
            Type: 'AWS::EC2::InternetGateway',
            Properties: {
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-igw' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                ],
            },
        };

        result.resources.FriggVPCGatewayAttachment = {
            Type: 'AWS::EC2::VPCGatewayAttachment',
            Properties: {
                VpcId: { Ref: 'FriggVPC' },
                InternetGatewayId: { Ref: 'FriggInternetGateway' },
            },
        };

        result.resources.FriggLambdaSecurityGroup = {
            Type: 'AWS::EC2::SecurityGroup',
            Properties: {
                GroupDescription: 'Security group for Frigg Lambda functions',
                VpcId: { Ref: 'FriggVPC' },
                SecurityGroupEgress: [
                    { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '0.0.0.0/0', Description: 'HTTPS outbound' },
                    { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0', Description: 'HTTP outbound' },
                    { IpProtocol: 'tcp', FromPort: 53, ToPort: 53, CidrIp: '0.0.0.0/0', Description: 'DNS TCP' },
                    { IpProtocol: 'udp', FromPort: 53, ToPort: 53, CidrIp: '0.0.0.0/0', Description: 'DNS UDP' },
                    { IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432, CidrIp: '0.0.0.0/0', Description: 'PostgreSQL' },
                    { IpProtocol: 'tcp', FromPort: 27017, ToPort: 27017, CidrIp: '0.0.0.0/0', Description: 'MongoDB' },
                ],
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-lambda-sg' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                ],
            },
        };

        result.vpcId = { Ref: 'FriggVPC' };
        result.vpcConfig.securityGroupIds = [{ Ref: 'FriggLambdaSecurityGroup' }];

        console.log('  ✅ New VPC infrastructure resources created');
    }

    /**
     * Use existing VPC (explicitly provided)
     */
    async useExistingVpc(appDefinition, discoveredResources, result) {
        console.log('  Using existing VPC...');

        if (!appDefinition.vpc.vpcId) {
            throw new Error('vpc.vpcId is required when management="use-existing"');
        }

        result.vpcId = appDefinition.vpc.vpcId;
        result.vpcConfig.securityGroupIds = appDefinition.vpc.securityGroupIds ||
            (discoveredResources.defaultSecurityGroupId ? [discoveredResources.defaultSecurityGroupId] : []);

        console.log(`  ✅ Using VPC: ${result.vpcId}`);
    }

    /**
     * Discover existing VPC from AWS
     */
    async discoverVpc(appDefinition, discoveredResources, result) {
        console.log('  Discovering existing VPC...');

        if (!discoveredResources.defaultVpcId) {
            throw new Error(
                'VPC discovery failed: No VPC found. Set vpc.management to "create-new" or provide vpc.vpcId with "use-existing".'
            );
        }

        result.vpcId = discoveredResources.defaultVpcId;

        const fromCfStack = discoveredResources.fromCloudFormationStack === true;
        const existingLogicalIds = discoveredResources.existingLogicalIds || [];

        if (fromCfStack && existingLogicalIds.length > 0) {
            console.log(`  ✓ VPC discovered from CloudFormation stack: ${discoveredResources.stackName}`);
            console.log(`  ✓ Found ${existingLogicalIds.length} existing resources in stack`);
            console.log('  ℹ Adding resources to template for idempotent deployment');
        } else {
            console.log('  ℹ VPC discovered from AWS API - will create Lambda security group');
        }

        result.resources.FriggLambdaSecurityGroup = {
            Type: 'AWS::EC2::SecurityGroup',
            Properties: {
                GroupDescription: 'Security group for Frigg Lambda functions',
                VpcId: result.vpcId,
                SecurityGroupEgress: [
                    { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '0.0.0.0/0', Description: 'HTTPS outbound' },
                    { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0', Description: 'HTTP outbound' },
                    { IpProtocol: 'tcp', FromPort: 53, ToPort: 53, CidrIp: '0.0.0.0/0', Description: 'DNS TCP' },
                    { IpProtocol: 'udp', FromPort: 53, ToPort: 53, CidrIp: '0.0.0.0/0', Description: 'DNS UDP' },
                    { IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432, CidrIp: '0.0.0.0/0', Description: 'PostgreSQL' },
                    { IpProtocol: 'tcp', FromPort: 27017, ToPort: 27017, CidrIp: '0.0.0.0/0', Description: 'MongoDB' },
                ],
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-lambda-sg' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                ],
            },
        };

        result.vpcConfig.securityGroupIds = [{ Ref: 'FriggLambdaSecurityGroup' }];

        console.log(`  ✅ Discovered VPC: ${result.vpcId}`);
    }

    /**
     * Build subnet infrastructure
     * @param {Object} vpcManagement - Normalized VPC management mode (passed from build() to ensure consistency)
     */
    async buildSubnets(appDefinition, discoveredResources, result, vpcManagement) {
        let defaultSubnetManagement = 'create';

        const hasStackManagedSubnets =
            discoveredResources?.privateSubnetId1 &&
            discoveredResources?.privateSubnetId2 &&
            typeof discoveredResources.privateSubnetId1 === 'string' &&
            typeof discoveredResources.privateSubnetId2 === 'string';

        if (hasStackManagedSubnets) {
            defaultSubnetManagement = 'discover';
        } else if (vpcManagement === 'use-existing' && appDefinition.vpc.subnets?.ids?.length >= 2) {
            defaultSubnetManagement = 'use-existing';
        }

        const subnetManagement = appDefinition.vpc.subnets?.management || defaultSubnetManagement;

        console.log(`  Subnet Management Mode: ${subnetManagement} (default: ${defaultSubnetManagement}, explicit: ${appDefinition.vpc.subnets?.management})`);

        switch (subnetManagement) {
            case 'create':
                this.createSubnets(appDefinition, discoveredResources, result, vpcManagement);
                break;
            case 'use-existing':
                this.useExistingSubnets(appDefinition, result);
                break;
            case 'discover':
            default:
                this.discoverSubnets(appDefinition, discoveredResources, result);
                break;
        }
    }

    /**
     * Create new subnets
     */
    createSubnets(appDefinition, discoveredResources, result, vpcManagement) {
        console.log('    Creating new subnets...');

        const subnetVpcId = vpcManagement === 'create-new' ? { Ref: 'FriggVPC' } : result.vpcId;

        const cidrs = this.generateSubnetCidrs(vpcManagement, discoveredResources);

        result.resources.FriggPrivateSubnet1 = {
            Type: 'AWS::EC2::Subnet',
            DeletionPolicy: 'Retain',
            Properties: {
                VpcId: subnetVpcId,
                CidrBlock: cidrs.private1,
                AvailabilityZone: { 'Fn::Select': [0, { 'Fn::GetAZs': '' }] },
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-private-1' },
                    { Key: 'Type', Value: 'Private' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                ],
            },
        };

        result.resources.FriggPrivateSubnet2 = {
            Type: 'AWS::EC2::Subnet',
            DeletionPolicy: 'Retain',
            Properties: {
                VpcId: subnetVpcId,
                CidrBlock: cidrs.private2,
                AvailabilityZone: { 'Fn::Select': [1, { 'Fn::GetAZs': '' }] },
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-private-2' },
                    { Key: 'Type', Value: 'Private' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                ],
            },
        };

        result.resources.FriggPublicSubnet = {
            Type: 'AWS::EC2::Subnet',
            Properties: {
                VpcId: subnetVpcId,
                CidrBlock: cidrs.public1,
                MapPublicIpOnLaunch: true,
                AvailabilityZone: { 'Fn::Select': [0, { 'Fn::GetAZs': '' }] },
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-public-1' },
                    { Key: 'Type', Value: 'Public' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                ],
            },
        };

        result.resources.FriggPublicSubnet2 = {
            Type: 'AWS::EC2::Subnet',
            Properties: {
                VpcId: subnetVpcId,
                CidrBlock: cidrs.public2,
                MapPublicIpOnLaunch: true,
                AvailabilityZone: { 'Fn::Select': [1, { 'Fn::GetAZs': '' }] },
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-public-2' },
                    { Key: 'Type', Value: 'Public' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                ],
            },
        };

        result.vpcConfig.subnetIds = [
            { Ref: 'FriggPrivateSubnet1' },
            { Ref: 'FriggPrivateSubnet2' },
        ];

        discoveredResources.privateSubnetId1 = { Ref: 'FriggPrivateSubnet1' };
        discoveredResources.privateSubnetId2 = { Ref: 'FriggPrivateSubnet2' };
        discoveredResources.publicSubnetId1 = { Ref: 'FriggPublicSubnet' };
        discoveredResources.publicSubnetId2 = { Ref: 'FriggPublicSubnet2' };

        console.log('    ✅ Subnets created');
    }

    /**
     * Use existing subnets
     */
    useExistingSubnets(appDefinition, result) {
        console.log('    Using existing subnets...');

        if (!appDefinition.vpc.subnets?.ids || appDefinition.vpc.subnets.ids.length < 2) {
            throw new Error(
                'At least 2 subnet IDs required when subnets.management="use-existing"'
            );
        }

        result.vpcConfig.subnetIds = appDefinition.vpc.subnets.ids;
        console.log(`    ✅ Using ${result.vpcConfig.subnetIds.length} existing subnets`);
    }

    /**
     * Discover existing subnets from AWS
     */
    discoverSubnets(appDefinition, discoveredResources, result) {
        console.log('    Discovering subnets...');

        if (appDefinition.vpc.subnets?.ids?.length >= 2) {
            result.vpcConfig.subnetIds = appDefinition.vpc.subnets.ids;
            console.log(`    ✅ Using ${result.vpcConfig.subnetIds.length} provided subnets`);
            return;
        }

        if (discoveredResources.privateSubnetId1 && discoveredResources.privateSubnetId2) {
            result.vpcConfig.subnetIds = [
                discoveredResources.privateSubnetId1,
                discoveredResources.privateSubnetId2,
            ];
            console.log('    ✅ Using discovered subnets (backwards compatibility mode)');
            return;
        }

        if (appDefinition.vpc.selfHeal) {
            console.log('    ⚠️  No subnets found - self-heal will create them');
            this.createSubnets(appDefinition, discoveredResources, result, 'discover');
        } else {
            throw new Error(
                'No subnets discovered. Enable vpc.selfHeal, set subnets.management to "create", or provide subnet IDs.'
            );
        }
    }

    /**
     * Generate subnet CIDR blocks
     * Finds available CIDRs that don't conflict with existing subnets
     */
    generateSubnetCidrs(vpcManagement, discoveredResources) {
        if (vpcManagement === 'create-new') {
            return {
                private1: { 'Fn::Select': [0, { 'Fn::Cidr': ['10.0.0.0/16', 4, 8] }] },
                private2: { 'Fn::Select': [1, { 'Fn::Cidr': ['10.0.0.0/16', 4, 8] }] },
                public1: { 'Fn::Select': [2, { 'Fn::Cidr': ['10.0.0.0/16', 4, 8] }] },
                public2: { 'Fn::Select': [3, { 'Fn::Cidr': ['10.0.0.0/16', 4, 8] }] },
            };
        } else {
            const existingCidrs = new Set();

            if (discoveredResources?.subnets) {
                for (const subnet of discoveredResources.subnets) {
                    if (subnet.CidrBlock) {
                        existingCidrs.add(subnet.CidrBlock);
                    }
                }
            }

            console.log(`    Found ${existingCidrs.size} existing subnet CIDRs in VPC`);

            const findAvailableCidr = (startOctet, endOctet) => {
                for (let octet = startOctet; octet <= endOctet; octet++) {
                    const candidate = `172.31.${octet}.0/24`;
                    if (!existingCidrs.has(candidate)) {
                        existingCidrs.add(candidate); // Mark as used immediately
                        return candidate;
                    }
                }
                return `172.31.${startOctet}.0/24`;
            };

            const privateRange = { start: 240, end: 249 };
            const publicRange = { start: 250, end: 255 };

            const cidrs = {
                private1: findAvailableCidr(privateRange.start, privateRange.end),
                private2: findAvailableCidr(privateRange.start, privateRange.end),
                public1: findAvailableCidr(publicRange.start, publicRange.end),
                public2: findAvailableCidr(publicRange.start, publicRange.end),
            };

            console.log(`    Using available CIDRs: ${Object.values(cidrs).join(', ')}`);

            return cidrs;
        }
    }

    /**
     * Build NAT Gateway for private subnet internet access
     */
    async buildNatGateway(appDefinition, discoveredResources, result) {
        const natManagement = appDefinition.vpc.natGateway?.management || 'discover';

        console.log(`  NAT Gateway Management: ${natManagement}`);

        const fromCfStack = discoveredResources.fromCloudFormationStack === true;
        const existingLogicalIds = discoveredResources.existingLogicalIds || [];

        if (fromCfStack && existingLogicalIds.length > 0) {
            console.log('    Skipping NAT Gateway - will reuse from CloudFormation stack');
            return;
        }

        const needsNatGateway = natManagement === 'createAndManage' ||
            discoveredResources.needsNewNatGateway === true;

        if (!needsNatGateway && natManagement === 'discover') {
            console.log('    Skipping NAT Gateway (discovery mode)');
            return;
        }

        if (appDefinition.vpc.natGateway?.id) {
            console.log(`    Using existing NAT Gateway: ${appDefinition.vpc.natGateway.id}`);
            result.natGatewayId = appDefinition.vpc.natGateway.id;
            return;
        }

        if (discoveredResources.existingNatGatewayId && !discoveredResources.natGatewayInPrivateSubnet) {
            console.log(`    Reusing discovered NAT Gateway: ${discoveredResources.existingNatGatewayId}`);
            result.natGatewayId = discoveredResources.existingNatGatewayId;

            this.createNatGatewayRouting(appDefinition, discoveredResources, result, discoveredResources.existingNatGatewayId);
            return;
        }

        console.log('    Creating new NAT Gateway...');

        result.resources.FriggNATGatewayEIP = {
            Type: 'AWS::EC2::EIP',
            DeletionPolicy: 'Retain',
            UpdateReplacePolicy: 'Retain',
            Properties: {
                Domain: 'vpc',
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-nat-eip' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                ],
            },
        };

        result.resources.FriggNATGateway = {
            Type: 'AWS::EC2::NatGateway',
            DeletionPolicy: 'Retain',
            UpdateReplacePolicy: 'Retain',
            Properties: {
                AllocationId: { 'Fn::GetAtt': ['FriggNATGatewayEIP', 'AllocationId'] },
                SubnetId: discoveredResources.publicSubnetId1 || { Ref: 'FriggPublicSubnet' },
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-nat' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                ],
            },
        };

        this.createPublicRouting(appDefinition, discoveredResources, result);

        this.createNatGatewayRouting(appDefinition, discoveredResources, result, { Ref: 'FriggNATGateway' });

        console.log('    ✅ NAT Gateway infrastructure created');
    }

    /**
     * Create public route table with Internet Gateway route
     * Required for NAT Gateway to have internet access
     */
    createPublicRouting(appDefinition, discoveredResources, result) {
        result.resources.FriggPublicRouteTable = {
            Type: 'AWS::EC2::RouteTable',
            Properties: {
                VpcId: result.vpcId,
                Tags: [
                    { Key: 'Name', Value: '${self:service}-${self:provider.stage}-public-rt' },
                    { Key: 'ManagedBy', Value: 'Frigg' },
                ],
            },
        };

        result.resources.FriggPublicRoute = {
            Type: 'AWS::EC2::Route',
            DependsOn: 'FriggVPCGatewayAttachment',
            Properties: {
                RouteTableId: { Ref: 'FriggPublicRouteTable' },
                DestinationCidrBlock: '0.0.0.0/0',
                GatewayId: { Ref: 'FriggInternetGateway' },
            },
        };

        const publicSubnet1 = discoveredResources.publicSubnetId1 || { Ref: 'FriggPublicSubnet' };
        const publicSubnet2 = discoveredResources.publicSubnetId2 || { Ref: 'FriggPublicSubnet2' };

        result.resources.FriggPublicSubnet1RouteTableAssociation = {
            Type: 'AWS::EC2::SubnetRouteTableAssociation',
            Properties: {
                SubnetId: publicSubnet1,
                RouteTableId: { Ref: 'FriggPublicRouteTable' },
            },
        };

        result.resources.FriggPublicSubnet2RouteTableAssociation = {
            Type: 'AWS::EC2::SubnetRouteTableAssociation',
            Properties: {
                SubnetId: publicSubnet2,
                RouteTableId: { Ref: 'FriggPublicRouteTable' },
            },
        };
    }

    /**
     * Create route table and associations for NAT Gateway
     * Always adds to template - CloudFormation handles idempotency
     * Uses existing logical IDs from stack to prevent AlreadyExists errors
     */
    createNatGatewayRouting(appDefinition, discoveredResources, result, natGatewayId) {
        const existingLogicalIds = discoveredResources?.existingLogicalIds || [];
        
        const routeLogicalId = existingLogicalIds.includes('FriggNATRoute') 
            ? 'FriggNATRoute'  // Use existing logical ID from stack (backwards compatibility)
            : 'FriggPrivateRoute';  // Default for new stacks

        const subnet1AssocLogicalId = 'FriggPrivateSubnet1RouteTableAssociation';
        const subnet2AssocLogicalId = 'FriggPrivateSubnet2RouteTableAssociation';

        if (!result.resources.FriggLambdaRouteTable) {
            result.resources.FriggLambdaRouteTable = {
                Type: 'AWS::EC2::RouteTable',
                Properties: {
                    VpcId: result.vpcId,
                    Tags: [
                        { Key: 'Name', Value: '${self:service}-${self:provider.stage}-lambda-rt' },
                        { Key: 'ManagedBy', Value: 'Frigg' },
                    ],
                },
            };
        }

        result.resources[routeLogicalId] = {
            Type: 'AWS::EC2::Route',
            Properties: {
                RouteTableId: { Ref: 'FriggLambdaRouteTable' },
                DestinationCidrBlock: '0.0.0.0/0',
                NatGatewayId: natGatewayId,
            },
        };

        const subnet1Id = discoveredResources.privateSubnetId1 || { Ref: 'FriggPrivateSubnet1' };
        const subnet2Id = discoveredResources.privateSubnetId2 || { Ref: 'FriggPrivateSubnet2' };

        result.resources[subnet1AssocLogicalId] = {
            Type: 'AWS::EC2::SubnetRouteTableAssociation',
            UpdateReplacePolicy: 'Delete',
            Properties: {
                SubnetId: subnet1Id,
                RouteTableId: { Ref: 'FriggLambdaRouteTable' },
            },
        };

        result.resources[subnet2AssocLogicalId] = {
            Type: 'AWS::EC2::SubnetRouteTableAssociation',
            UpdateReplacePolicy: 'Delete',
            Properties: {
                SubnetId: subnet2Id,
                RouteTableId: { Ref: 'FriggLambdaRouteTable' },
            },
        };

        console.log('    ✅ Route table and subnet associations created');
    }

    /**
     * Ensure subnet associations with route table
     * Called to heal missing associations when route table exists but associations don't
     */
    ensureSubnetAssociations(appDefinition, discoveredResources, result) {
        if (result.resources.FriggPrivateSubnet1RouteTableAssociation ||
            result.resources.FriggSubnet1RouteAssociation) {
            return; // Already handled by NAT Gateway routing
        }

        const routeTableId = discoveredResources.routeTableId || { Ref: 'FriggLambdaRouteTable' };
        const subnet1Id = discoveredResources.privateSubnetId1 || { Ref: 'FriggPrivateSubnet1' };
        const subnet2Id = discoveredResources.privateSubnetId2 || { Ref: 'FriggPrivateSubnet2' };

        result.resources.FriggPrivateSubnet1RouteTableAssociation = {
            Type: 'AWS::EC2::SubnetRouteTableAssociation',
            UpdateReplacePolicy: 'Delete',
            Properties: {
                SubnetId: subnet1Id,
                RouteTableId: routeTableId,
            },
        };

        result.resources.FriggPrivateSubnet2RouteTableAssociation = {
            Type: 'AWS::EC2::SubnetRouteTableAssociation',
            UpdateReplacePolicy: 'Delete',
            Properties: {
                SubnetId: subnet2Id,
                RouteTableId: routeTableId,
            },
        };

        console.log('  ✓ Ensured subnet associations with route table');
    }

    /**
     * Build VPC Endpoints for AWS services
     */
    buildVpcEndpoints(appDefinition, discoveredResources, result, existingEndpoints = {}) {
        const stackManagedEndpoints = {
            s3: discoveredResources.s3VpcEndpointId && typeof discoveredResources.s3VpcEndpointId === 'string',
            dynamodb: discoveredResources.dynamodbVpcEndpointId && typeof discoveredResources.dynamodbVpcEndpointId === 'string',
            kms: discoveredResources.kmsVpcEndpointId && typeof discoveredResources.kmsVpcEndpointId === 'string',
            secretsManager: discoveredResources.secretsManagerVpcEndpointId && typeof discoveredResources.secretsManagerVpcEndpointId === 'string',
            sqs: discoveredResources.sqsVpcEndpointId && typeof discoveredResources.sqsVpcEndpointId === 'string',
            ssm: discoveredResources.ssmVpcEndpointId && typeof discoveredResources.ssmVpcEndpointId === 'string',
        };

        const needsSsm = isSsmOffloadActive(appDefinition);

        const missing = [];
        if (!stackManagedEndpoints.s3 && !existingEndpoints.s3) missing.push('S3');
        if (!stackManagedEndpoints.dynamodb && !existingEndpoints.dynamodb) missing.push('DynamoDB');
        if (!stackManagedEndpoints.kms && !existingEndpoints.kms && appDefinition.encryption?.fieldLevelEncryptionMethod === 'kms') missing.push('KMS');
        if (!stackManagedEndpoints.secretsManager && !existingEndpoints.secretsManager) missing.push('Secrets Manager');
        if (!stackManagedEndpoints.sqs && !existingEndpoints.sqs) missing.push('SQS');
        if (!stackManagedEndpoints.ssm && !existingEndpoints.ssm && needsSsm) missing.push('SSM');

        const reused = [];
        if (stackManagedEndpoints.s3) reused.push('S3');
        if (stackManagedEndpoints.dynamodb) reused.push('DynamoDB');
        if (stackManagedEndpoints.kms) reused.push('KMS');
        if (stackManagedEndpoints.secretsManager) reused.push('Secrets Manager');
        if (stackManagedEndpoints.sqs) reused.push('SQS');
        if (stackManagedEndpoints.ssm) reused.push('SSM');

        if (reused.length > 0) {
            console.log(`  ✓ Reusing stack-managed VPC endpoints: ${reused.join(', ')}`);
        }

        if (missing.length > 0) {
            console.log(`  Creating missing VPC Endpoints: ${missing.join(', ')}...`);
        } else if (reused.length === 0) {
            console.log('  All required VPC Endpoints already exist - skipping creation');
            return;
        } else {
            return;
        }

        const vpcId = result.vpcId || discoveredResources.defaultVpcId;

        if (!result.resources.FriggLambdaRouteTable) {
            result.resources.FriggLambdaRouteTable = {
                Type: 'AWS::EC2::RouteTable',
                Properties: {
                    VpcId: vpcId,
                    Tags: [
                        { Key: 'Name', Value: '${self:service}-${self:provider.stage}-lambda-rt' },
                        { Key: 'ManagedBy', Value: 'Frigg' },
                    ],
                },
            };
        }

        if (result.resources.FriggLambdaRouteTable || discoveredResources.routeTableId) {
            this.ensureSubnetAssociations(appDefinition, discoveredResources, result);
        }

        if (!stackManagedEndpoints.s3 && !existingEndpoints.s3) {
            result.resources.FriggS3VPCEndpoint = {
                Type: 'AWS::EC2::VPCEndpoint',
                Properties: {
                    VpcId: vpcId,
                    ServiceName: 'com.amazonaws.${self:provider.region}.s3',
                    VpcEndpointType: 'Gateway',
                    RouteTableIds: [{ Ref: 'FriggLambdaRouteTable' }],
                },
            };
        }

        if (!stackManagedEndpoints.dynamodb && !existingEndpoints.dynamodb) {
            result.resources.FriggDynamoDBVPCEndpoint = {
                Type: 'AWS::EC2::VPCEndpoint',
                Properties: {
                    VpcId: vpcId,
                    ServiceName: 'com.amazonaws.${self:provider.region}.dynamodb',
                    VpcEndpointType: 'Gateway',
                    RouteTableIds: [{ Ref: 'FriggLambdaRouteTable' }],
                },
            };
        }

        const needsSecurityGroup =
            (!stackManagedEndpoints.kms && !existingEndpoints.kms && appDefinition.encryption?.fieldLevelEncryptionMethod === 'kms') ||
            (!stackManagedEndpoints.secretsManager && !existingEndpoints.secretsManager) ||
            (!stackManagedEndpoints.sqs && !existingEndpoints.sqs) ||
            (!stackManagedEndpoints.ssm && !existingEndpoints.ssm && needsSsm);

        if (needsSecurityGroup) {
            result.resources.FriggVPCEndpointSecurityGroup = {
                Type: 'AWS::EC2::SecurityGroup',
                Properties: {
                    GroupDescription: 'Security group for VPC Endpoints',
                    VpcId: vpcId,
                    SecurityGroupIngress: [
                        {
                            IpProtocol: 'tcp',
                            FromPort: 443,
                            ToPort: 443,
                            SourceSecurityGroupId: { Ref: 'FriggLambdaSecurityGroup' },
                            Description: 'HTTPS from Lambda',
                        },
                    ],
                    Tags: [
                        { Key: 'Name', Value: '${self:service}-${self:provider.stage}-vpc-endpoint-sg' },
                        { Key: 'ManagedBy', Value: 'Frigg' },
                    ],
                },
            };
        }

        if (!stackManagedEndpoints.kms && !existingEndpoints.kms && appDefinition.encryption?.fieldLevelEncryptionMethod === 'kms') {
            result.resources.FriggKMSVPCEndpoint = {
                Type: 'AWS::EC2::VPCEndpoint',
                Properties: {
                    VpcId: vpcId,
                    ServiceName: 'com.amazonaws.${self:provider.region}.kms',
                    VpcEndpointType: 'Interface',
                    SubnetIds: result.vpcConfig.subnetIds,
                    SecurityGroupIds: [{ Ref: 'FriggVPCEndpointSecurityGroup' }],
                    PrivateDnsEnabled: true,
                },
            };
        }

        if (!stackManagedEndpoints.secretsManager && !existingEndpoints.secretsManager) {
            result.resources.FriggSecretsManagerVPCEndpoint = {
                Type: 'AWS::EC2::VPCEndpoint',
                Properties: {
                    VpcId: vpcId,
                    ServiceName: 'com.amazonaws.${self:provider.region}.secretsmanager',
                    VpcEndpointType: 'Interface',
                    SubnetIds: result.vpcConfig.subnetIds,
                    SecurityGroupIds: [{ Ref: 'FriggVPCEndpointSecurityGroup' }],
                    PrivateDnsEnabled: true,
                },
            };
        }

        if (!stackManagedEndpoints.sqs && !existingEndpoints.sqs) {
            result.resources.FriggSQSVPCEndpoint = {
                Type: 'AWS::EC2::VPCEndpoint',
                Properties: {
                    VpcId: vpcId,
                    ServiceName: 'com.amazonaws.${self:provider.region}.sqs',
                    VpcEndpointType: 'Interface',
                    SubnetIds: result.vpcConfig.subnetIds,
                    SecurityGroupIds: [{ Ref: 'FriggVPCEndpointSecurityGroup' }],
                    PrivateDnsEnabled: true,
                },
            };
        }

        if (!stackManagedEndpoints.ssm && !existingEndpoints.ssm && needsSsm) {
            result.resources.FriggSSMVPCEndpoint = {
                Type: 'AWS::EC2::VPCEndpoint',
                Properties: {
                    VpcId: vpcId,
                    ServiceName: 'com.amazonaws.${self:provider.region}.ssm',
                    VpcEndpointType: 'Interface',
                    SubnetIds: result.vpcConfig.subnetIds,
                    SecurityGroupIds: [{ Ref: 'FriggVPCEndpointSecurityGroup' }],
                    PrivateDnsEnabled: true,
                },
            };
        }

        console.log(`    ✅ Created ${missing.length} VPC endpoint(s): ${missing.join(', ')}`);
    }
}

module.exports = { VpcBuilder };

