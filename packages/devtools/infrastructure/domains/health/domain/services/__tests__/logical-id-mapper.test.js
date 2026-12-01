/**
 * LogicalIdMapper Tests
 *
 * TDD tests for logical ID mapping functionality
 * Domain Layer - Service Tests
 */

const { LogicalIdMapper } = require('../logical-id-mapper');

describe('LogicalIdMapper', () => {
  let mapper;
  let mockEc2Client;

  beforeEach(() => {
    mockEc2Client = {
      send: jest.fn(),
    };

    mapper = new LogicalIdMapper({ region: 'us-east-1' });
    mapper.ec2Client = mockEc2Client;
  });

  describe('mapOrphanedResourcesToLogicalIds', () => {
    it('should map orphaned resources using CloudFormation tags (highest confidence)', async () => {
      const orphanedResources = [
        {
          physicalId: 'vpc-12345678',
          resourceType: 'AWS::EC2::VPC',
          properties: {
            VpcId: 'vpc-12345678',
            CidrBlock: '10.0.0.0/16',
            tags: {
              'aws:cloudformation:stack-name': 'acme-integrations-dev',
              'aws:cloudformation:logical-id': 'FriggVPC',
            },
          },
        },
      ];

      const buildTemplate = { resources: {} };
      const deployedTemplate = { resources: {} };

      const result = await mapper.mapOrphanedResourcesToLogicalIds({
        orphanedResources,
        buildTemplate,
        deployedTemplate,
      });

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        logicalId: 'FriggVPC',
        physicalId: 'vpc-12345678',
        resourceType: 'AWS::EC2::VPC',
        matchMethod: 'tag',
        confidence: 'high',
      });
    });

    it('should map VPC by contained resources when no tag found', async () => {
      const orphanedResources = [
        {
          physicalId: 'vpc-12345678',
          resourceType: 'AWS::EC2::VPC',
          properties: {
            VpcId: 'vpc-12345678',
            CidrBlock: '10.0.0.0/16',
            tags: {},
          },
        },
      ];

      const buildTemplate = {
        resources: {
          FriggVPC: { Type: 'AWS::EC2::VPC' },
          MyLambda: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              VpcConfig: {
                SubnetIds: [
                  { Ref: 'FriggPrivateSubnet1' },
                  { Ref: 'FriggPrivateSubnet2' },
                ],
              },
            },
          },
        },
      };

      const deployedTemplate = {
        resources: {
          MyLambda: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              VpcConfig: {
                SubnetIds: ['subnet-11111111', 'subnet-22222222'],
              },
            },
          },
        },
      };

      mockEc2Client.send.mockResolvedValueOnce({
        Subnets: [
          { SubnetId: 'subnet-11111111', VpcId: 'vpc-12345678' },
          { SubnetId: 'subnet-22222222', VpcId: 'vpc-12345678' },
        ],
      });

      const result = await mapper.mapOrphanedResourcesToLogicalIds({
        orphanedResources,
        buildTemplate,
        deployedTemplate,
      });

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        logicalId: 'FriggVPC',
        physicalId: 'vpc-12345678',
        resourceType: 'AWS::EC2::VPC',
        matchMethod: 'contained-resources',
        confidence: 'high',
      });
    });

    it('should map subnet by VPC usage in Lambda functions', async () => {
      const orphanedResources = [
        {
          physicalId: 'subnet-11111111',
          resourceType: 'AWS::EC2::Subnet',
          properties: {
            SubnetId: 'subnet-11111111',
            VpcId: 'vpc-12345678',
            tags: {},
          },
        },
      ];

      const buildTemplate = {
        resources: {
          FriggPrivateSubnet1: { Type: 'AWS::EC2::Subnet' },
          MyLambda: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              VpcConfig: {
                SubnetIds: [{ Ref: 'FriggPrivateSubnet1' }],
              },
            },
          },
        },
      };

      const deployedTemplate = {
        resources: {
          MyLambda: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              VpcConfig: {
                SubnetIds: ['subnet-11111111'],
              },
            },
          },
        },
      };

      const result = await mapper.mapOrphanedResourcesToLogicalIds({
        orphanedResources,
        buildTemplate,
        deployedTemplate,
      });

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        logicalId: 'FriggPrivateSubnet1',
        physicalId: 'subnet-11111111',
        resourceType: 'AWS::EC2::Subnet',
        matchMethod: 'vpc-usage',
        confidence: 'high',
      });
    });

    it('should map security group by usage in Lambda functions', async () => {
      const orphanedResources = [
        {
          physicalId: 'sg-07c01370e830b6ad6',
          resourceType: 'AWS::EC2::SecurityGroup',
          properties: {
            GroupId: 'sg-07c01370e830b6ad6',
            tags: {},
          },
        },
      ];

      const buildTemplate = {
        resources: {
          FriggLambdaSecurityGroup: { Type: 'AWS::EC2::SecurityGroup' },
          MyLambda: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              VpcConfig: {
                SecurityGroupIds: [{ Ref: 'FriggLambdaSecurityGroup' }],
              },
            },
          },
        },
      };

      const deployedTemplate = {
        resources: {
          MyLambda: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              VpcConfig: {
                SecurityGroupIds: ['sg-07c01370e830b6ad6'],
              },
            },
          },
        },
      };

      const result = await mapper.mapOrphanedResourcesToLogicalIds({
        orphanedResources,
        buildTemplate,
        deployedTemplate,
      });

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        logicalId: 'FriggLambdaSecurityGroup',
        physicalId: 'sg-07c01370e830b6ad6',
        resourceType: 'AWS::EC2::SecurityGroup',
        matchMethod: 'usage',
        confidence: 'medium',
      });
    });

    it('should return null logical ID if no match found', async () => {
      const orphanedResources = [
        {
          physicalId: 'vpc-unknown',
          resourceType: 'AWS::EC2::VPC',
          properties: {
            VpcId: 'vpc-unknown',
            tags: {},
          },
        },
      ];

      const buildTemplate = { resources: {} };
      const deployedTemplate = { resources: {} };

      const result = await mapper.mapOrphanedResourcesToLogicalIds({
        orphanedResources,
        buildTemplate,
        deployedTemplate,
      });

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        logicalId: null,
        physicalId: 'vpc-unknown',
        resourceType: 'AWS::EC2::VPC',
        matchMethod: 'none',
        confidence: 'none',
      });
    });

    it('should map multiple orphaned resources with different strategies', async () => {
      const orphanedResources = [
        {
          physicalId: 'vpc-12345678',
          resourceType: 'AWS::EC2::VPC',
          properties: {
            VpcId: 'vpc-12345678',
            tags: {
              'aws:cloudformation:logical-id': 'FriggVPC',
            },
          },
        },
        {
          physicalId: 'subnet-11111111',
          resourceType: 'AWS::EC2::Subnet',
          properties: {
            SubnetId: 'subnet-11111111',
            VpcId: 'vpc-12345678',
            tags: {},
          },
        },
      ];

      const buildTemplate = {
        resources: {
          FriggPrivateSubnet1: { Type: 'AWS::EC2::Subnet' },
          MyLambda: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              VpcConfig: {
                SubnetIds: [{ Ref: 'FriggPrivateSubnet1' }],
              },
            },
          },
        },
      };

      const deployedTemplate = {
        resources: {
          MyLambda: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              VpcConfig: {
                SubnetIds: ['subnet-11111111'],
              },
            },
          },
        },
      };

      const result = await mapper.mapOrphanedResourcesToLogicalIds({
        orphanedResources,
        buildTemplate,
        deployedTemplate,
      });

      expect(result).toHaveLength(2);
      expect(result[0].matchMethod).toBe('tag');
      expect(result[0].confidence).toBe('high');
      expect(result[1].matchMethod).toBe('vpc-usage');
      expect(result[1].confidence).toBe('high');
    });
  });

  describe('_getLogicalIdFromTags', () => {
    it('should extract logical ID from CloudFormation tags', () => {
      const tags = [
        { Key: 'aws:cloudformation:stack-name', Value: 'acme-integrations-dev' },
        { Key: 'aws:cloudformation:logical-id', Value: 'FriggVPC' },
        { Key: 'Name', Value: 'My VPC' },
      ];

      const result = mapper._getLogicalIdFromTags(tags);

      expect(result).toBe('FriggVPC');
    });

    it('should return null if logical-id tag not found', () => {
      const tags = [
        { Key: 'Name', Value: 'My VPC' },
        { Key: 'Environment', Value: 'dev' },
      ];

      const result = mapper._getLogicalIdFromTags(tags);

      expect(result).toBeNull();
    });

    it('should return null if tags is null or undefined', () => {
      const resultNull = mapper._getLogicalIdFromTags(null);
      const resultUndefined = mapper._getLogicalIdFromTags(undefined);

      expect(resultNull).toBeNull();
      expect(resultUndefined).toBeNull();
    });

    it('should return null if tags is not an array', () => {
      const result = mapper._getLogicalIdFromTags('not-an-array');

      expect(result).toBeNull();
    });
  });

  describe('_matchVpcByContainedResources', () => {
    it('should match VPC that contains all expected subnets', async () => {
      const vpc = {
        physicalId: 'vpc-12345678',
        resourceType: 'AWS::EC2::VPC',
      };

      const buildTemplate = {
        resources: {
          FriggVPC: { Type: 'AWS::EC2::VPC' },
        },
      };

      const deployedTemplate = {
        resources: {
          MyLambda: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              VpcConfig: {
                SubnetIds: ['subnet-111', 'subnet-222'],
              },
            },
          },
        },
      };

      mockEc2Client.send.mockResolvedValueOnce({
        Subnets: [
          { SubnetId: 'subnet-111', VpcId: 'vpc-12345678' },
          { SubnetId: 'subnet-222', VpcId: 'vpc-12345678' },
          { SubnetId: 'subnet-333', VpcId: 'vpc-12345678' },
        ],
      });

      const result = await mapper._matchVpcByContainedResources(
        vpc,
        buildTemplate,
        deployedTemplate
      );

      expect(result).toBe('FriggVPC');
    });

    it('should return null if VPC does not contain expected subnets', async () => {
      const vpc = {
        physicalId: 'vpc-wrong',
        resourceType: 'AWS::EC2::VPC',
      };

      const buildTemplate = {
        resources: {
          FriggVPC: { Type: 'AWS::EC2::VPC' },
        },
      };

      const deployedTemplate = {
        resources: {
          MyLambda: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              VpcConfig: {
                SubnetIds: ['subnet-111', 'subnet-222'],
              },
            },
          },
        },
      };

      mockEc2Client.send.mockResolvedValueOnce({
        Subnets: [
          { SubnetId: 'subnet-999', VpcId: 'vpc-wrong' },
          { SubnetId: 'subnet-888', VpcId: 'vpc-wrong' },
        ],
      });

      const result = await mapper._matchVpcByContainedResources(
        vpc,
        buildTemplate,
        deployedTemplate
      );

      expect(result).toBeNull();
    });

    it('should return null if no expected subnets in deployed template', async () => {
      const vpc = {
        physicalId: 'vpc-12345678',
        resourceType: 'AWS::EC2::VPC',
      };

      const buildTemplate = { resources: {} };
      const deployedTemplate = { resources: {} };

      const result = await mapper._matchVpcByContainedResources(
        vpc,
        buildTemplate,
        deployedTemplate
      );

      expect(result).toBeNull();
    });
  });

  describe('_extractSubnetIdsFromTemplate', () => {
    it('should extract subnet IDs from Lambda VpcConfig', () => {
      const template = {
        resources: {
          Lambda1: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              VpcConfig: {
                SubnetIds: ['subnet-111', 'subnet-222'],
              },
            },
          },
          Lambda2: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              VpcConfig: {
                SubnetIds: ['subnet-333'],
              },
            },
          },
        },
      };

      const result = mapper._extractSubnetIdsFromTemplate(template);

      expect(result).toEqual(['subnet-111', 'subnet-222', 'subnet-333']);
    });

    it('should deduplicate subnet IDs', () => {
      const template = {
        resources: {
          Lambda1: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              VpcConfig: {
                SubnetIds: ['subnet-111', 'subnet-222'],
              },
            },
          },
          Lambda2: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              VpcConfig: {
                SubnetIds: ['subnet-111', 'subnet-333'],
              },
            },
          },
        },
      };

      const result = mapper._extractSubnetIdsFromTemplate(template);

      expect(result).toEqual(['subnet-111', 'subnet-222', 'subnet-333']);
    });

    it('should return empty array if no Lambda VPC configs', () => {
      const template = {
        resources: {
          MyQueue: { Type: 'AWS::SQS::Queue' },
        },
      };

      const result = mapper._extractSubnetIdsFromTemplate(template);

      expect(result).toEqual([]);
    });
  });

  describe('_extractSubnetRefsFromTemplate', () => {
    it('should extract subnet Refs from build template', () => {
      const template = {
        resources: {
          MyLambda: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              VpcConfig: {
                SubnetIds: [
                  { Ref: 'FriggPrivateSubnet1' },
                  { Ref: 'FriggPrivateSubnet2' },
                ],
              },
            },
          },
        },
      };

      const result = mapper._extractSubnetRefsFromTemplate(template);

      expect(result).toEqual(['FriggPrivateSubnet1', 'FriggPrivateSubnet2']);
    });

    it('should return empty array if no Refs found', () => {
      const template = {
        resources: {
          MyLambda: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              VpcConfig: {
                SubnetIds: ['subnet-111'],
              },
            },
          },
        },
      };

      const result = mapper._extractSubnetRefsFromTemplate(template);

      expect(result).toEqual([]);
    });
  });

  describe('_findVpcLogicalIdInTemplate', () => {
    it('should find VPC logical ID in build template', () => {
      const template = {
        resources: {
          FriggVPC: { Type: 'AWS::EC2::VPC' },
          MySubnet: { Type: 'AWS::EC2::Subnet' },
        },
      };

      const result = mapper._findVpcLogicalIdInTemplate(template);

      expect(result).toBe('FriggVPC');
    });

    it('should return null if no VPC in template', () => {
      const template = {
        resources: {
          MyLambda: { Type: 'AWS::Lambda::Function' },
        },
      };

      const result = mapper._findVpcLogicalIdInTemplate(template);

      expect(result).toBeNull();
    });
  });
});
