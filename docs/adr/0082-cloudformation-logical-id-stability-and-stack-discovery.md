# ADR-0082: CloudFormation logical ID stability and stack discovery

**Status**: Accepted (recorded from code comments)
**Date**: 2026-12-01

## Context

Existing production stacks use older logical IDs, and removing or renaming resources in the template makes CloudFormation attempt a CREATE. The discovery and builder logic that avoids this was explained only in comments.

These comments were removed from the source during a comment cleanup and moved here unchanged in substance, so the reasoning is preserved outside the code. No rationale has been added beyond what the comments stated.

## Decision

The decisions below are in force as implemented in the files and symbols listed. Each entry gives the behaviour, then the original reasoning.

### Files covered

- `packages/devtools/infrastructure/domains/networking/vpc-builder.js`
- `packages/devtools/infrastructure/domains/networking/vpc-builder.test.js`
- `packages/devtools/infrastructure/domains/shared/cloudformation-discovery.js`

### VpcBuilder._addStackManagedEndpointsToTemplate

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: Builds logicalIdMap choosing the legacy logical ID (VPCEndpointS3, VPCEndpointDynamoDB, ...) when it is present in discoveredResources.existingLogicalIds, otherwise the Frigg*VPCEndpoint name.

Recorded rationale (verbatim from the removed comment):

```text
Determine logical IDs based on what exists in stack for backwards compatibility
CRITICAL: older production stacks use OLD naming (VPCEndpointS3, not FriggS3VPCEndpoint)
```

### VpcBuilder.discoverVpc

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: Unconditionally adds the FriggLambdaSecurityGroup resource to the template after discovering the VPC, then references it by Ref.

Recorded rationale (verbatim from the removed comment):

```text
Always create Lambda security group in template for idempotent deployments
CloudFormation will recognize it already exists and won't recreate it
```

### VpcBuilder.createNatGatewayRouting

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: Adds the Lambda route table, the NAT route and both private subnet route-table associations to the template on every build.

Recorded rationale (verbatim from the removed comment):

```text
Note: We always add routing resources to the template.
CloudFormation's idempotency ensures existing resources are updated, not recreated.
Removing resources from the template causes CloudFormation to try CREATE on next deploy → AlreadyExists error
```

### VpcBuilder.createNatGatewayRouting

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: routeLogicalId is "FriggNATRoute" when that ID is in discoveredResources.existingLogicalIds, otherwise "FriggPrivateRoute".

Recorded rationale (verbatim from the removed comment):

```text
Determine which logical ID to use for the NAT route based on what exists in stack
Older stacks use 'FriggNATRoute', newer ones use 'FriggPrivateRoute'
CRITICAL: Must check existingLogicalIds to avoid AlreadyExists errors on logical ID mismatch
```

### VpcBuilder.createNatGatewayRouting

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: Hardcodes the association logical IDs to FriggPrivateSubnet1/2RouteTableAssociation regardless of what the existing stack uses (see also issue #714 referenced from vpc-builder.test.js).

Recorded rationale (verbatim from the removed comment):

```text
Always use new logical IDs to force recreation and fix drift
Old IDs (FriggSubnet1RouteAssociation) may have drifted from CloudFormation state
Using new IDs forces CloudFormation to delete old and create new associations
```

### test 'should correctly handle external VPC with NEW logical IDs (FriggPrivateRoute pattern)'

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.test.js`

What the code does: Opens a test that builds with external VPC/subnets/NAT and stack-managed route table, endpoints and security group using the newer Frigg* logical IDs.

Recorded rationale (verbatim from the removed comment):

```text
This pattern occurs when VPC/subnets/NAT are external but routing (route tables,
VPC endpoints, security groups) are managed by CloudFormation stack
This tests the NEWER naming convention
```

### test 'should use OLD logical IDs for backwards compatibility (FriggNATRoute, VPCEndpointS3 pattern)'

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.test.js`

What the code does: Opens a test that feeds existingLogicalIds with legacy names (FriggNATRoute, VPCEndpointS3, VPCEndpointDynamoDB) and asserts the builder reuses them instead of the Frigg* names.

Recorded rationale (verbatim from the removed comment):

```text
CRITICAL TEST: A real production stack uses OLD naming convention
Stack currently has: FriggNATRoute, VPCEndpointS3, VPCEndpointDynamoDB
We MUST use these same logical IDs to avoid AlreadyExists errors
```

### CloudFormationDiscovery.discoverFromStack

File: `packages/devtools/infrastructure/domains/shared/cloudformation-discovery.js`

What the code does: Calls _extractFromResources after reading stack outputs, passing an empty array when the stack lists no resources so the AWS-API fallback queries inside it still run.

Recorded rationale (verbatim from the removed comment):

```text
Extract from resources (now async to query AWS for details)
Always call this even if resources is empty, as it may query AWS for resources
```

### CloudFormationDiscovery._extractFromResources

File: `packages/devtools/infrastructure/domains/shared/cloudformation-discovery.js`

What the code does: Loops over stack resources and records Frigg-managed logical IDs in existingLogicalIds; the filter matches Frigg*, *Migration* and the legacy VPCEndpoint* prefix.

Recorded rationale (verbatim from the removed comment):

```text
Track Frigg-managed resources by logical ID
Include VPC endpoints with legacy naming (VPCEndpointS3, VPCEndpointDynamoDB, etc.)
```

### CloudFormationDiscovery._extractFromResources

File: `packages/devtools/infrastructure/domains/shared/cloudformation-discovery.js`

What the code does: On finding FriggLambdaSecurityGroup, calls EC2 DescribeSecurityGroups with its physical ID to learn the VPC ID, then looks up that VPC's default security group.

Recorded rationale (verbatim from the removed comment):

```text
Query security group to get VPC ID (required because SG resource doesn't include VPC ID)
```

### CloudFormationDiscovery._extractFromResources

File: `packages/devtools/infrastructure/domains/shared/cloudformation-discovery.js`

What the code does: For the FriggKMSKey resource, sets defaultKmsKeyId from the physical resource ID only when the stack outputs have not already supplied it.

Recorded rationale (verbatim from the removed comment):

```text
Note: For KMS, we prefer the ARN from outputs, but this is a fallback
```

### CloudFormationDiscovery._extractFromResources

File: `packages/devtools/infrastructure/domains/shared/cloudformation-discovery.js`

What the code does: For the FriggKMSKeyAlias resource, calls provider.describeKmsKey(alias) and overwrites defaultKmsKeyId with the returned ARN regardless of any value already set.

Recorded rationale (verbatim from the removed comment):

```text
Query KMS to get the key ARN that this alias points to
Always query even if key is already set, to ensure consistency
```

### CloudFormationDiscovery._extractFromResources

File: `packages/devtools/infrastructure/domains/shared/cloudformation-discovery.js`

What the code does: Records FriggLambdaSecurityGroup as lambdaSecurityGroupId only; defaultSecurityGroupId is left to the VPC default-SG lookup.

Recorded rationale (verbatim from the removed comment):

```text
DO NOT overwrite defaultSecurityGroupId - that should only be the VPC's default SG
```

### CloudFormationDiscovery._extractFromResources

File: `packages/devtools/infrastructure/domains/shared/cloudformation-discovery.js`

What the code does: After the resource loop, calls _extractExternalReferencesFromStackResources, which queries the stack route table in EC2 for the VPC ID, NAT gateway and subnets.

Recorded rationale (verbatim from the removed comment):

```text
Extract VPC ID and other external references from routing resource properties
This handles the pattern where VPC is external but routing is in the stack
```

### CloudFormationDiscovery._extractFromResources

File: `packages/devtools/infrastructure/domains/shared/cloudformation-discovery.js`

What the code does: When a VPC and route table are known but no private subnets, lists all subnets in the VPC and the route table's associations, then picks associated subnets or falls back to private subnets (MapPublicIpOnLaunch=false).

Recorded rationale (verbatim from the removed comment):

```text
If we have VPC and route table but no subnets, query VPC for all subnets and filter by route table
This approach queries by VPC ID (vpc-id filter) and route table ID (RouteTableIds parameter)
Handles edge case where route table Associations array is empty in DescribeRouteTables response
```

### CloudFormationDiscovery._extractFromResources

File: `packages/devtools/infrastructure/domains/shared/cloudformation-discovery.js`

What the code does: Final step: if no KMS key or alias was found in the stack, queries KMS for alias/<service>-<stage>-frigg-kms and uses its ARN.

Recorded rationale (verbatim from the removed comment):

```text
Check for KMS key alias via AWS API if not found in stack resources
This handles cases where the alias was created outside CloudFormation
```

## Consequences

- The reasoning above is the authoritative record for these symbols now that the inline comments are gone. Changes to the listed behaviour should update this ADR.
- The code no longer carries the explanation next to the line, so a reader must follow the file and symbol names here.
