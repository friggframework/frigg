/**
 * Property Mutability Configuration
 *
 * Defines which CloudFormation resource properties are immutable (require replacement),
 * mutable (can be updated), or conditional (depends on other properties).
 *
 * Based on AWS CloudFormation documentation "Update requires" behavior:
 * - IMMUTABLE: "Replacement" - Cannot be changed without replacing the resource
 * - MUTABLE: "No interruption" or "Some interruptions" - Can be updated in place
 * - CONDITIONAL: Depends on other property values or specific conditions
 *
 * References:
 * - AWS CloudFormation Template Reference: https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/
 * - Each resource type has "Update requires" documentation for each property
 */

const PropertyMutability = require('../value-objects/property-mutability');

/**
 * Property mutability configuration by resource type
 *
 * Key: CloudFormation resource type (e.g., 'AWS::Lambda::Function')
 * Value: Object mapping property paths to PropertyMutability instances
 *
 * Property paths match AWS drift detection format (without 'Properties.' prefix):
 * - Simple: 'BucketName'
 * - Nested: 'VpcConfig.SubnetIds'
 */
const PROPERTY_MUTABILITY_CONFIG = {
    'AWS::EC2::VPC': {
        'CidrBlock': PropertyMutability.IMMUTABLE,
        'InstanceTenancy': PropertyMutability.IMMUTABLE,

        'EnableDnsSupport': PropertyMutability.MUTABLE,
        'EnableDnsHostnames': PropertyMutability.MUTABLE,
        'Tags': PropertyMutability.MUTABLE,
    },

    'AWS::EC2::Subnet': {
        'VpcId': PropertyMutability.IMMUTABLE,
        'CidrBlock': PropertyMutability.IMMUTABLE,
        'AvailabilityZone': PropertyMutability.IMMUTABLE,
        'AvailabilityZoneId': PropertyMutability.IMMUTABLE,
        'Ipv4IpamPoolId': PropertyMutability.IMMUTABLE,
        'Ipv4NetmaskLength': PropertyMutability.IMMUTABLE,
        'Ipv6IpamPoolId': PropertyMutability.IMMUTABLE,
        'Ipv6Native': PropertyMutability.IMMUTABLE,
        'Ipv6NetmaskLength': PropertyMutability.IMMUTABLE,
        'OutpostArn': PropertyMutability.IMMUTABLE,

        'AssignIpv6AddressOnCreation': PropertyMutability.MUTABLE,
        'EnableDns64': PropertyMutability.MUTABLE,
        'EnableLniAtDeviceIndex': PropertyMutability.MUTABLE,
        'Ipv6CidrBlock': PropertyMutability.MUTABLE, // Some interruptions
        'MapPublicIpOnLaunch': PropertyMutability.MUTABLE,
        'PrivateDnsNameOptionsOnLaunch': PropertyMutability.MUTABLE,
        'Tags': PropertyMutability.MUTABLE,
    },

    'AWS::EC2::SecurityGroup': {
        'VpcId': PropertyMutability.IMMUTABLE,
        'GroupName': PropertyMutability.IMMUTABLE,

        'GroupDescription': PropertyMutability.MUTABLE,
        'SecurityGroupIngress': PropertyMutability.MUTABLE,
        'SecurityGroupEgress': PropertyMutability.MUTABLE,
        'Tags': PropertyMutability.MUTABLE,
    },

    'AWS::EC2::RouteTable': {
        'VpcId': PropertyMutability.IMMUTABLE,

        'Tags': PropertyMutability.MUTABLE,
    },

    'AWS::EC2::Instance': {
        'ImageId': PropertyMutability.IMMUTABLE,
        'InstanceType': PropertyMutability.IMMUTABLE,
        'KeyName': PropertyMutability.IMMUTABLE,
        'AvailabilityZone': PropertyMutability.IMMUTABLE,
        'PlacementGroupName': PropertyMutability.IMMUTABLE,
        'PrivateIpAddress': PropertyMutability.IMMUTABLE,
        'SubnetId': PropertyMutability.IMMUTABLE,

        'SecurityGroupIds': PropertyMutability.MUTABLE, // No interruption (VPC instances)
        'SecurityGroups': PropertyMutability.MUTABLE,
        'UserData': PropertyMutability.MUTABLE, // Some interruptions
        'IamInstanceProfile': PropertyMutability.MUTABLE,
        'Monitoring': PropertyMutability.MUTABLE,
        'Tags': PropertyMutability.MUTABLE,
        'DisableApiTermination': PropertyMutability.MUTABLE,
        'EbsOptimized': PropertyMutability.MUTABLE, // Some interruptions
    },

    'AWS::Lambda::Function': {
        'FunctionName': PropertyMutability.IMMUTABLE,

        'Code': PropertyMutability.MUTABLE,
        'Runtime': PropertyMutability.MUTABLE,
        'Handler': PropertyMutability.MUTABLE,
        'Role': PropertyMutability.MUTABLE,
        'Description': PropertyMutability.MUTABLE,
        'Timeout': PropertyMutability.MUTABLE,
        'MemorySize': PropertyMutability.MUTABLE,
        'Environment': PropertyMutability.MUTABLE,
        'Environment.Variables': PropertyMutability.MUTABLE,
        'VpcConfig': PropertyMutability.MUTABLE,
        'VpcConfig.SubnetIds': PropertyMutability.MUTABLE,
        'VpcConfig.SecurityGroupIds': PropertyMutability.MUTABLE,
        'VpcConfig.Ipv6AllowedForDualStack': PropertyMutability.MUTABLE,
        'DeadLetterConfig': PropertyMutability.MUTABLE,
        'TracingConfig': PropertyMutability.MUTABLE,
        'KMSKeyArn': PropertyMutability.MUTABLE,
        'Layers': PropertyMutability.MUTABLE,
        'ReservedConcurrentExecutions': PropertyMutability.MUTABLE,
        'Tags': PropertyMutability.MUTABLE,
        'FileSystemConfigs': PropertyMutability.MUTABLE,
        'Architectures': PropertyMutability.MUTABLE,
        'EphemeralStorage': PropertyMutability.MUTABLE,
        'SnapStart': PropertyMutability.MUTABLE,
        'RuntimeManagementConfig': PropertyMutability.MUTABLE,
        'LoggingConfig': PropertyMutability.MUTABLE,
    },

    'AWS::RDS::DBInstance': {
        'DBInstanceIdentifier': PropertyMutability.IMMUTABLE,
        'Engine': PropertyMutability.IMMUTABLE,
        'DBName': PropertyMutability.IMMUTABLE, // Replacement required (for some engines)
        'AvailabilityZone': PropertyMutability.IMMUTABLE,

        'AllocatedStorage': PropertyMutability.MUTABLE,
        'DBInstanceClass': PropertyMutability.MUTABLE, // Some interruptions
        'EngineVersion': PropertyMutability.MUTABLE, // Some interruptions
        'MasterUsername': PropertyMutability.MUTABLE,
        'MasterUserPassword': PropertyMutability.MUTABLE,
        'BackupRetentionPeriod': PropertyMutability.MUTABLE,
        'DBSecurityGroups': PropertyMutability.MUTABLE,
        'VPCSecurityGroups': PropertyMutability.MUTABLE,
        'MultiAZ': PropertyMutability.MUTABLE,
        'PubliclyAccessible': PropertyMutability.MUTABLE,
        'StorageEncrypted': PropertyMutability.MUTABLE, // Some interruptions
        'Tags': PropertyMutability.MUTABLE,
    },

    'AWS::RDS::DBCluster': {
        'DBClusterIdentifier': PropertyMutability.IMMUTABLE,
        'Engine': PropertyMutability.IMMUTABLE,
        'DatabaseName': PropertyMutability.IMMUTABLE,

        'EngineVersion': PropertyMutability.MUTABLE,
        'MasterUsername': PropertyMutability.MUTABLE,
        'MasterUserPassword': PropertyMutability.MUTABLE,
        'BackupRetentionPeriod': PropertyMutability.MUTABLE,
        'PreferredBackupWindow': PropertyMutability.MUTABLE,
        'PreferredMaintenanceWindow': PropertyMutability.MUTABLE,
        'VpcSecurityGroupIds': PropertyMutability.MUTABLE,
        'DBSubnetGroupName': PropertyMutability.MUTABLE, // Some interruptions
        'StorageEncrypted': PropertyMutability.MUTABLE, // Some interruptions
        'KmsKeyId': PropertyMutability.MUTABLE, // Some interruptions
        'Tags': PropertyMutability.MUTABLE,
    },

    'AWS::S3::Bucket': {
        'BucketName': PropertyMutability.IMMUTABLE,

        'AccelerateConfiguration': PropertyMutability.MUTABLE,
        'AccessControl': PropertyMutability.MUTABLE,
        'AnalyticsConfigurations': PropertyMutability.MUTABLE,
        'BucketEncryption': PropertyMutability.MUTABLE,
        'CorsConfiguration': PropertyMutability.MUTABLE,
        'IntelligentTieringConfigurations': PropertyMutability.MUTABLE,
        'InventoryConfigurations': PropertyMutability.MUTABLE,
        'LifecycleConfiguration': PropertyMutability.MUTABLE,
        'LoggingConfiguration': PropertyMutability.MUTABLE,
        'MetricsConfigurations': PropertyMutability.MUTABLE,
        'NotificationConfiguration': PropertyMutability.MUTABLE,
        'ObjectLockConfiguration': PropertyMutability.MUTABLE,
        'ObjectLockEnabled': PropertyMutability.MUTABLE,
        'OwnershipControls': PropertyMutability.MUTABLE,
        'PublicAccessBlockConfiguration': PropertyMutability.MUTABLE,
        'ReplicationConfiguration': PropertyMutability.MUTABLE,
        'Tags': PropertyMutability.MUTABLE,
        'VersioningConfiguration': PropertyMutability.MUTABLE,
        'WebsiteConfiguration': PropertyMutability.MUTABLE,
    },

    'AWS::KMS::Key': {
        'Description': PropertyMutability.MUTABLE,
        'Enabled': PropertyMutability.MUTABLE,
        'EnableKeyRotation': PropertyMutability.MUTABLE,
        'KeyPolicy': PropertyMutability.MUTABLE,
        'KeyUsage': PropertyMutability.MUTABLE,
        'MultiRegion': PropertyMutability.MUTABLE,
        'PendingWindowInDays': PropertyMutability.MUTABLE,
        'Tags': PropertyMutability.MUTABLE,
    },

    'AWS::DynamoDB::Table': {
        'TableName': PropertyMutability.IMMUTABLE,
        'KeySchema': PropertyMutability.IMMUTABLE,
        'AttributeDefinitions': PropertyMutability.CONDITIONAL, // Some changes require replacement

        'BillingMode': PropertyMutability.MUTABLE,
        'ProvisionedThroughput': PropertyMutability.MUTABLE,
        'GlobalSecondaryIndexes': PropertyMutability.MUTABLE,
        'LocalSecondaryIndexes': PropertyMutability.IMMUTABLE,
        'StreamSpecification': PropertyMutability.MUTABLE,
        'SSESpecification': PropertyMutability.MUTABLE,
        'Tags': PropertyMutability.MUTABLE,
        'TimeToLiveSpecification': PropertyMutability.MUTABLE,
        'PointInTimeRecoverySpecification': PropertyMutability.MUTABLE,
        'ContributorInsightsSpecification': PropertyMutability.MUTABLE,
        'KinesisStreamSpecification': PropertyMutability.MUTABLE,
    },

    'AWS::SQS::Queue': {
        'QueueName': PropertyMutability.IMMUTABLE,
        'FifoQueue': PropertyMutability.IMMUTABLE,

        'ContentBasedDeduplication': PropertyMutability.MUTABLE,
        'DeduplicationScope': PropertyMutability.MUTABLE,
        'DelaySeconds': PropertyMutability.MUTABLE,
        'FifoThroughputLimit': PropertyMutability.MUTABLE,
        'KmsMasterKeyId': PropertyMutability.MUTABLE,
        'KmsDataKeyReusePeriodSeconds': PropertyMutability.MUTABLE,
        'MaximumMessageSize': PropertyMutability.MUTABLE,
        'MessageRetentionPeriod': PropertyMutability.MUTABLE,
        'ReceiveMessageWaitTimeSeconds': PropertyMutability.MUTABLE,
        'RedrivePolicy': PropertyMutability.MUTABLE,
        'RedriveAllowPolicy': PropertyMutability.MUTABLE,
        'SqsManagedSseEnabled': PropertyMutability.MUTABLE,
        'Tags': PropertyMutability.MUTABLE,
        'VisibilityTimeout': PropertyMutability.MUTABLE,
    },

    'AWS::SNS::Topic': {
        'TopicName': PropertyMutability.IMMUTABLE,
        'FifoTopic': PropertyMutability.IMMUTABLE,

        'ContentBasedDeduplication': PropertyMutability.MUTABLE,
        'DataProtectionPolicy': PropertyMutability.MUTABLE,
        'DisplayName': PropertyMutability.MUTABLE,
        'KmsMasterKeyId': PropertyMutability.MUTABLE,
        'SignatureVersion': PropertyMutability.MUTABLE,
        'Subscription': PropertyMutability.MUTABLE,
        'Tags': PropertyMutability.MUTABLE,
        'TracingConfig': PropertyMutability.MUTABLE,
    },

    'AWS::IAM::Role': {
        'RoleName': PropertyMutability.IMMUTABLE,

        'AssumeRolePolicyDocument': PropertyMutability.MUTABLE,
        'Description': PropertyMutability.MUTABLE,
        'ManagedPolicyArns': PropertyMutability.MUTABLE,
        'MaxSessionDuration': PropertyMutability.MUTABLE,
        'Path': PropertyMutability.MUTABLE,
        'PermissionsBoundary': PropertyMutability.MUTABLE,
        'Policies': PropertyMutability.MUTABLE,
        'Tags': PropertyMutability.MUTABLE,
    },
};

/**
 * Get property mutability for a given resource type and property path
 *
 * @param {string} resourceType - CloudFormation resource type (e.g., 'AWS::Lambda::Function')
 * @param {string} propertyPath - Property path from drift detection (e.g., 'VpcConfig.SubnetIds')
 * @returns {PropertyMutability} Property mutability (defaults to MUTABLE if not found)
 */
function getPropertyMutability(resourceType, propertyPath) {
    if (!PROPERTY_MUTABILITY_CONFIG[resourceType]) {
        return PropertyMutability.MUTABLE;
    }

    const resourceConfig = PROPERTY_MUTABILITY_CONFIG[resourceType];

    if (resourceConfig[propertyPath]) {
        return resourceConfig[propertyPath];
    }

    const parentPath = propertyPath.split('.')[0];
    if (resourceConfig[parentPath]) {
        return resourceConfig[parentPath];
    }

    return PropertyMutability.MUTABLE;
}

/**
 * Check if a resource type is supported in the configuration
 *
 * @param {string} resourceType - CloudFormation resource type
 * @returns {boolean} True if resource type is configured
 */
function isResourceTypeConfigured(resourceType) {
    return resourceType in PROPERTY_MUTABILITY_CONFIG;
}

/**
 * Get all configured resource types
 *
 * @returns {string[]} Array of resource type names
 */
function getConfiguredResourceTypes() {
    return Object.keys(PROPERTY_MUTABILITY_CONFIG);
}

module.exports = {
    PROPERTY_MUTABILITY_CONFIG,
    getPropertyMutability,
    isResourceTypeConfigured,
    getConfiguredResourceTypes,
};
