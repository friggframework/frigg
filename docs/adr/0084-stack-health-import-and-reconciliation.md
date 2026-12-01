# ADR-0084: Stack health: import monitoring, change sets and property reconciliation

**Status**: Accepted (recorded from code comments)
**Date**: 2026-12-01

## Context

The health domain imports orphaned resources into a stack and reconciles property drift. The reasoning for completion statuses, retention policies, mutability defaults and change set checks was held in comments.

These comments were removed from the source during a comment cleanup and moved here unchanged in substance, so the reasoning is preserved outside the code. No rationale has been added beyond what the comments stated.

## Decision

The decisions below are in force as implemented in the files and symbols listed. Each entry gives the behaviour, then the original reasoning.

### Files covered

- `packages/devtools/infrastructure/domains/health/domain/services/__tests__/import-progress-monitor.test.js`
- `packages/devtools/infrastructure/domains/health/domain/services/__tests__/import-template-generator.test.js`
- `packages/devtools/infrastructure/domains/health/domain/services/import-progress-monitor.js`
- `packages/devtools/infrastructure/domains/health/domain/services/import-template-generator.js`
- `packages/devtools/infrastructure/domains/health/domain/services/property-mutability-config.js`
- `packages/devtools/infrastructure/domains/health/infrastructure/adapters/aws-property-reconciler.js`
- `packages/devtools/infrastructure/domains/health/infrastructure/adapters/aws-resource-detector.js`
- `packages/devtools/infrastructure/domains/health/infrastructure/adapters/aws-stack-repository.js`

### test for UPDATE_COMPLETE after IMPORT_COMPLETE

File: `packages/devtools/infrastructure/domains/health/domain/services/__tests__/import-progress-monitor.test.js`

What the code does: Regression test: mocked stack events report IMPORT_COMPLETE and then UPDATE_COMPLETE (stack-level tagging), and the monitor must finish instead of timing out.

Recorded rationale (verbatim from the removed comment):

```text
This test validates the fix for the timeout bug where resources
successfully import (IMPORT_COMPLETE) but then CloudFormation
applies stack-level tags (UPDATE_COMPLETE), and the monitor
must recognize UPDATE_COMPLETE as a completion status.
```

### test 'should protect resources from deletion during stack updates'

File: `packages/devtools/infrastructure/domains/health/domain/services/__tests__/import-template-generator.test.js`

What the code does: Final assertions of a test checking that generated import-template resources carry both DeletionPolicy: Retain and UpdateReplacePolicy: Retain.

Recorded rationale (verbatim from the removed comment):

```text
This prevents:
- Stack deletion from destroying the physical resource (DeletionPolicy)
- Stack update replacement from destroying the old physical resource (UpdateReplacePolicy)
```

### ImportProgressMonitor.monitorImport

File: `packages/devtools/infrastructure/domains/health/domain/services/import-progress-monitor.js`

What the code does: While polling stack events, a tracked resource is added to importedResources when its event status is IMPORT_COMPLETE or UPDATE_COMPLETE, and the COMPLETE progress callback fires.

Recorded rationale (verbatim from the removed comment):

```text
Note: CloudFormation sends IMPORT_COMPLETE then UPDATE_COMPLETE (for tagging)
We count either as successfully imported
```

### ImportTemplateGenerator (resource definition for import)

File: `packages/devtools/infrastructure/domains/health/domain/services/import-template-generator.js`

What the code does: Builds each CloudFormation resource definition for the import template with DeletionPolicy: Retain and UpdateReplacePolicy: Retain.

Recorded rationale (verbatim from the removed comment):

```text
Required for CloudFormation IMPORT operations
Protects old resources during stack updates
```

### getPropertyMutability

File: `packages/devtools/infrastructure/domains/health/domain/services/property-mutability-config.js`

What the code does: When the resource type has no entry in PROPERTY_MUTABILITY_CONFIG, returns PropertyMutability.MUTABLE.

Recorded rationale (verbatim from the removed comment):

```text
Unknown resource type - default to MUTABLE (safe, allows reconciliation attempt)
```

### AWSPropertyReconciler.canReconcile

File: `packages/devtools/infrastructure/domains/health/infrastructure/adapters/aws-property-reconciler.js`

What the code does: Returns false for mismatches that require replacement (immutable) and true for everything else, including CONDITIONAL mutability.

Recorded rationale (verbatim from the removed comment):

```text
Mutable and conditional properties can be reconciled
Note: CONDITIONAL may require additional validation, but we treat it as reconcilable
```

### AWSPropertyReconciler.reconcileMultipleProperties

File: `packages/devtools/infrastructure/domains/health/infrastructure/adapters/aws-property-reconciler.js`

What the code does: Template-mode reconciliation: splits mismatch.propertyPath and walks from Resources[logicalId].Properties, creating nested objects as needed, before writing the actual value into the template.

Recorded rationale (verbatim from the removed comment):

```text
Navigate to the property in the template
AWS drift detection returns paths without 'Properties.' prefix (e.g., 'VpcConfig.SubnetIds')
But CloudFormation templates have 'Properties' section, so we need to navigate there
```

### AWSResourceDetector.findOrphanedResources

File: `packages/devtools/infrastructure/domains/health/infrastructure/adapters/aws-resource-detector.js`

What the code does: findOrphanedResources iterates over AWSResourceDetector.SUPPORTED_TYPES (VPC, Subnet, SecurityGroup, RouteTable, DBCluster, KMS Key), detects every resource of each type in the region and compares it with the stack's physical ids.

Recorded rationale (verbatim from the removed comment):

```text
Check ALL supported resource types, not just types in stack
Orphaned resources are by definition NOT in the stack, so we need
to check all types that could potentially be orphaned
```

### AWSStackRepository.waitForChangeSet

File: `packages/devtools/infrastructure/domains/health/infrastructure/adapters/aws-stack-repository.js`

What the code does: Polls DescribeChangeSet until the change set can be executed: returns only when Status is CREATE_COMPLETE and ExecutionStatus is AVAILABLE, throws on UNAVAILABLE or FAILED, and otherwise sleeps and retries up to maxAttempts.

Recorded rationale (verbatim from the removed comment):

```text
Check for completion or failure
AWS requires BOTH Status and ExecutionStatus checks for import change sets
Also verify ExecutionStatus is AVAILABLE (not UNAVAILABLE, EXECUTE_IN_PROGRESS, etc.)
If ExecutionStatus is EXECUTE_IN_PROGRESS or EXECUTE_COMPLETE, continue waiting
```

## Consequences

- The reasoning above is the authoritative record for these symbols now that the inline comments are gone. Changes to the listed behaviour should update this ADR.
- The code no longer carries the explanation next to the line, so a reader must follow the file and symbol names here.
