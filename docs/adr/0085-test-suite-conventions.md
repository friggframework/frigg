# ADR-0085: Test suite conventions and boundaries

**Status**: Accepted (recorded from code comments)
**Date**: 2026-12-01

## Context

Several tests carry non-obvious setup rules (Jest 30 behaviours, what is mocked and what is not). The reasoning was held in comments.

These comments were removed from the source during a comment cleanup and moved here unchanged in substance, so the reasoning is preserved outside the code. No rationale has been added beyond what the comments stated.

## Decision

The decisions below are in force as implemented in the files and symbols listed. Each entry gives the behaviour, then the original reasoning.

### Files covered

- `packages/devtools/frigg-cli/__tests__/unit/commands/doctor.test.js`
- `packages/devtools/frigg-cli/generate-command/__tests__/generate-command.test.js`
- `packages/devtools/infrastructure/domains/health/application/use-cases/__tests__/repair-via-import-use-case.test.js`
- `packages/devtools/infrastructure/domains/health/domain/services/__tests__/import-progress-monitor.test.js`
- `packages/devtools/infrastructure/domains/health/domain/services/__tests__/update-progress-monitor.test.js`
- `packages/devtools/infrastructure/infrastructure-composer.test.js`

### module scope (require of @jest/globals)

File: `packages/devtools/frigg-cli/__tests__/unit/commands/doctor.test.js`

What the code does: The test file destructures describe, test, expect and beforeEach from @jest/globals but uses the global jest object for mocks.

Recorded rationale (verbatim from the removed comment):

```text
`jest` is the injected global: destructuring it from @jest/globals collides
with the binding babel-plugin-jest-hoist (Jest 30) injects into the module.
```

### generate-command.test.js (module-level mocks)

File: `packages/devtools/frigg-cli/generate-command/__tests__/generate-command.test.js`

What the code does: Test setup mocks only fs, backend-path discovery and @inquirer/prompts; the CloudFormation/Terraform/Azure/GCP template generators are left unmocked and exercised through generateCommand().

Recorded rationale (verbatim from the removed comment):

```text
Mock ONLY external boundaries - let template generators run!
DON'T mock these - let them run to test actual template generation:
- generateCloudFormationTemplate (tests YAML syntax)
- generateTerraformTemplate (tests HCL syntax)
- generateAzureARMTemplate (tests JSON syntax)
- generateGCPDeploymentManagerTemplate (tests YAML syntax)
NOTE: We test via generateCommand() which internally uses the real generators
No need to import generators directly - they run when generateCommand() is called
```

### test of duplicate-resource warning in importWithLogicalIdMapping

File: `packages/devtools/infrastructure/domains/health/application/use-cases/__tests__/repair-via-import-use-case.test.js`

What the code does: Test that three VPCs mapped to one logical ID produce one kept candidate and two reported duplicates, while distinct logical IDs produce no warning.

Recorded rationale (verbatim from the removed comment):

```text
Since 6a0bba7b, importWithLogicalIdMapping() de-duplicates candidates
per logical ID and only warns about the candidates it dropped
(_checkForMultipleResources(duplicates)). Distinct logical IDs are not
duplicates and produce no warning.
```

### test 'timeout' case in describe ImportProgressMonitor

File: `packages/devtools/infrastructure/domains/health/domain/services/__tests__/import-progress-monitor.test.js`

What the code does: Test that the monitor rejects on timeout: the expect(...).rejects handler is attached before the fake timers are advanced.

Recorded rationale (verbatim from the removed comment):

```text
Act & Assert - attach the rejection handler before advancing the fake
clock: the monitor rejects while the timers run, and an unobserved
rejection fails the test under Jest 30.
```

### it('should detect stack rollback during update')

File: `packages/devtools/infrastructure/domains/health/domain/services/__tests__/update-progress-monitor.test.js`

What the code does: The test creates expect(monitorPromise).rejects.toThrow(...) before calling jest.advanceTimersByTimeAsync, then awaits the stored assertion afterwards.

Recorded rationale (verbatim from the removed comment):

```text
Attach the rejection handler before advancing the fake clock: the
monitor rejects while the timers run, and an unobserved rejection
fails the test under Jest 30.
```

### it('should timeout after 5 minutes')

File: `packages/devtools/infrastructure/domains/health/domain/services/__tests__/update-progress-monitor.test.js`

What the code does: The test creates expect(monitorPromise).rejects.toThrow('Update operation timed out') before advancing the fake clock past the 5 minute timeout, then awaits the stored assertion.

Recorded rationale (verbatim from the removed comment):

```text
Attach the rejection handler before advancing the fake clock: the
monitor rejects while the timers run, and an unobserved rejection
fails the test under Jest 30.
```

### jest.mock of prisma-layer-manager (module scope)

File: `packages/devtools/infrastructure/infrastructure-composer.test.js`

What the code does: Module-level jest mocks replace ensurePrismaLayerExists and ensureMigrationEngines with resolved no-ops for the composer tests.

Recorded rationale (verbatim from the removed comment):

```text
The Prisma layer build runs `npm install` into packages/devtools/layers/prisma;
a unit test must never do that (it took ~40 s and rewrote tracked files).
```

## Consequences

- The reasoning above is the authoritative record for these symbols now that the inline comments are gone. Changes to the listed behaviour should update this ADR.
- The code no longer carries the explanation next to the line, so a reader must follow the file and symbol names here.
