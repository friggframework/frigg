# ADR-0081: VPC ownership, discovery and subnet defaults

**Status**: Accepted (recorded from code comments)
**Date**: 2026-12-01

## Context

VpcBuilder and VpcResourceResolver decide which VPC resources are created, reused or treated as external. The reasoning for these defaults was held in comments.

These comments were removed from the source during a comment cleanup and moved here unchanged in substance, so the reasoning is preserved outside the code. No rationale has been added beyond what the comments stated.

## Decision

The decisions below are in force as implemented in the files and symbols listed. Each entry gives the behaviour, then the original reasoning.

### Files covered

- `packages/devtools/infrastructure/domains/networking/vpc-builder.js`
- `packages/devtools/infrastructure/domains/networking/vpc-builder.test.js`
- `packages/devtools/infrastructure/domains/networking/vpc-resolver.js`
- `packages/devtools/infrastructure/domains/shared/resource-discovery.js`

### VpcBuilder.shouldExecute

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: Returns false when FRIGG_SKIP_AWS_DISCOVERY is "true", otherwise returns appDefinition.vpc.enable === true.

Recorded rationale (verbatim from the removed comment):

```text
Skip VPC in local mode (when FRIGG_SKIP_AWS_DISCOVERY is set)
VPC is an AWS-specific service that should only be created in production
```

### VpcBuilder.convertFlatDiscoveryToStructured

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: Computes isManagedIsolated/hasExistingStackResources so that a discovered defaultVpcId under managementMode=managed + vpcIsolation=isolated is classified as stack-managed (fromCloudFormation) rather than external.

Recorded rationale (verbatim from the removed comment):

```text
Special case: managementMode='managed' + vpcIsolation='isolated' with existing resources
These resources are from a previous deployment of this stack, so they're stack-managed
```

### VpcBuilder.convertFlatDiscoveryToStructured

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: In the AWS-API discovery branch, NAT gateway IDs are pushed to discovery.external only when natGatewayInPrivateSubnet !== true.

Recorded rationale (verbatim from the removed comment):

```text
Only add NAT Gateway to external if it's NOT in a private subnet (properly placed)
If natGatewayInPrivateSubnet is true, we need a new NAT Gateway
```

### VpcBuilder.convertFlatDiscoveryToStructured

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: Copies defaultVpcId, defaultSecurityGroupId, privateSubnetId1/2, natGatewayId and lambdaSecurityGroupId from the flat discovery onto the structured discovery object before returning it.

Recorded rationale (verbatim from the removed comment):

```text
Add flat discovery properties directly to discovery object for resolver access
The resolver checks both discovery.defaultSecurityGroupId and discovery.external array
```

### VpcBuilder.translateLegacyConfig

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: Defines honorLegacyModes = globalMode !== "managed"; the legacy vpc.management, shareAcrossStages, natGateway.management and subnets.management translations below only run when it is true.

Recorded rationale (verbatim from the removed comment):

```text
Legacy options that warnIgnoredOptions() reports as ignored under
managementMode='managed' must really be ignored: applying them would
undo the ownership chosen above (e.g. vpc.management='discover' turning
managed+isolated's ownership.vpc='stack' back into 'auto').
```

### VpcBuilder.translateLegacyConfig

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: When legacy vpc.natGateway.management === "createAndManage", sets ownership.natGateway = "auto" (not "stack") and enables the NAT gateway in config.

Recorded rationale (verbatim from the removed comment):

```text
Use 'auto' to allow discovering and reusing properly placed external NAT Gateways
The resolver will check if there's a good external NAT Gateway and reuse it,
or create a new one if needed (or if the existing one is misplaced)
```

### VpcBuilder.buildSecurityGroupFromDecision

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: For EXTERNAL security group ownership, takes decision.physicalIds when non-empty, falling back to decision.physicalId (array or scalar), and assigns it to result.vpcConfig.securityGroupIds.

Recorded rationale (verbatim from the removed comment):

```text
Use external security group IDs. createExternalDecision keeps the
full list in physicalIds; physicalId is only the first of them.
```

### VpcBuilder.buildSubnets

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: Chooses the default subnet management mode (create / discover / use-existing) before applying an explicit appDefinition.vpc.subnets.management override.

Recorded rationale (verbatim from the removed comment):

```text
Default subnet management depends on context:
- Stack-managed subnets discovered: discover (reuse existing)
- use-existing mode with subnet IDs provided: use-existing
- create-new mode: create
- discover mode without stack subnets: create (for stage isolation)
```

### VpcBuilder.buildSubnets

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: hasStackManagedSubnets requires privateSubnetId1/2 to be present and typeof string; only then does the default become "discover".

Recorded rationale (verbatim from the removed comment):

```text
Check if stack-managed subnets were discovered from CloudFormation
Only reuse if they're actual subnet IDs (strings), not CloudFormation Refs (objects)
```

### VpcBuilder.discoverSubnets

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: If both discovered private subnet IDs exist, uses them as result.vpcConfig.subnetIds and returns (logged as backwards compatibility mode).

Recorded rationale (verbatim from the removed comment):

```text
User explicitly set subnets.management: 'discover', so use discovered subnets
NOTE: This may cause route table conflicts if multiple stages share subnets
Default behavior is now to create stage-specific subnets (subnets.management: 'create')
```

### VpcBuilder.generateSubnetCidrs

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: findAvailableCidr picks the first unused 172.31.<octet>.0/24 in a range; private subnets use octets 240-249 and public subnets 250-255.

Recorded rationale (verbatim from the removed comment):

```text
Generate candidates in the default VPC range (172.31.0.0/16)
Private subnets: 240-249, Public subnets: 250-255
```

### VpcBuilder.buildVpcEndpoints

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.js`

What the code does: Builds stackManagedEndpoints flags: an endpoint counts as stack-managed when its discovered ID is a string; those are excluded from the "missing" list.

Recorded rationale (verbatim from the removed comment):

```text
Check if endpoints are from CloudFormation stack (string IDs)
Stack-managed resources should be reused, not recreated
```

### test 'should use discovered VPC but create stage-specific subnets when no stack subnets exist'

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.test.js`

What the code does: Asserts securityGroupIds equals the discovered default SG and that FriggLambdaSecurityGroup is not in the template.

Recorded rationale (verbatim from the removed comment):

```text
In discover mode with no stack-managed Lambda SG, the resolver reuses
the discovered default security group instead of creating one (37a354e8)
```

### tests in describe('build() - discover mode') and endpoint tests

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.test.js`

What the code does: Sets database: { dynamodb: { enable: true } } in the app definition so the DynamoDB gateway endpoint is created/re-added. The identical comment also appeared at original lines 467, 529 and 1829.

Recorded rationale (verbatim from the removed comment):

```text
The DynamoDB gateway endpoint is opt-in since 37a354e8
```

### skipped test 'should add UpdateReplacePolicy to force association recreation on updates'

File: `packages/devtools/infrastructure/domains/networking/vpc-builder.test.js`

What the code does: Sets defaultVpcId on the discovered resources fixture of the skipped route-association test.

Recorded rationale (verbatim from the removed comment):

```text
Discovery reports the VPC as defaultVpcId (e6fc7c76); with no VPC
the resolver refuses to create one implicitly (37a354e8).
```

### VpcResourceResolver.resolveVpc

File: `packages/devtools/infrastructure/domains/networking/vpc-resolver.js`

What the code does: After auto ownership resolution, throws if the result would create a new VPC while vpc.management is not create-new and ownership intent is auto.

Recorded rationale (verbatim from the removed comment):

```text
CRITICAL: If auto-resolution wants to create a VPC but management mode is 'discover' (or undefined),
throw an error instead. Creating a VPC is expensive and should be explicit.
```

### VpcResourceResolver.resolveSecurityGroup

File: `packages/devtools/infrastructure/domains/networking/vpc-resolver.js`

What the code does: With ownership=external and no hardcoded securityGroupIds, picks the discovered default security group and refuses to use the stack-managed FriggLambdaSecurityGroup id.

Recorded rationale (verbatim from the removed comment):

```text
When ownership='external', use ONLY the default SG, not the stack-managed lambda SG
```

### VpcResourceResolver.resolveVpcEndpoints

File: `packages/devtools/infrastructure/domains/networking/vpc-resolver.js`

What the code does: Decides which VPC endpoints to resolve; the DynamoDB endpoint is only resolved when database.dynamodb.enable is true, otherwise a null-ownership decision is returned.

Recorded rationale (verbatim from the removed comment):

```text
DynamoDB endpoint only needed if using DynamoDB (not MongoDB or PostgreSQL)
Currently framework only supports MongoDB (via Prisma) and PostgreSQL (via Aurora)
If not using DynamoDB, skip the endpoint (CloudFormation will delete if it exists)
```

### gatherDiscoveredResources

File: `packages/devtools/infrastructure/domains/shared/resource-discovery.js`

What the code does: After CloudFormation discovery finds nothing useful, isolated mode skips AWS API discovery for VPC/Aurora and only runs KMS discovery, returning just the KMS key (or empty).

Recorded rationale (verbatim from the removed comment):

```text
In isolated mode, NEVER fall back to AWS discovery for VPC/Aurora
These resources must be isolated per stage, so we either:
1. Use resources from THIS stage's CloudFormation stack (handled above)
2. Return empty to CREATE fresh isolated resources for this stage
KMS keys CAN be shared across stages (encryption keys are safe to reuse)
```

## Consequences

- The reasoning above is the authoritative record for these symbols now that the inline comments are gone. Changes to the listed behaviour should update this ADR.
- The code no longer carries the explanation next to the line, so a reader must follow the file and symbol names here.
