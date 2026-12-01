# ADR-0079: Serverless base definition and Lambda package contents

**Status**: Accepted (recorded from code comments)
**Date**: 2026-12-01

## Context

The generated serverless definition decides what is packaged into each Lambda, which handlers skip esbuild, and several provider defaults. The reasoning was held in comments.

These comments were removed from the source during a comment cleanup and moved here unchanged in substance, so the reasoning is preserved outside the code. No rationale has been added beyond what the comments stated.

## Decision

The decisions below are in force as implemented in the files and symbols listed. Each entry gives the behaviour, then the original reasoning.

### Files covered

- `packages/devtools/infrastructure/domains/admin-scripts/admin-script-builder.js`
- `packages/devtools/infrastructure/domains/integration/integration-builder.js`
- `packages/devtools/infrastructure/domains/shared/utilities/base-definition-factory.js`
- `packages/devtools/infrastructure/scripts/build-prisma-layer.js`

### AdminScriptBuilder.skipEsbuildPackageConfig

File: `packages/devtools/infrastructure/domains/admin-scripts/admin-script-builder.js`

What the code does: Returns the package include/exclude config applied to the skipEsbuild admin-script and report functions, excluding aws-sdk, Prisma (when layered), build tools, dev deps, secrets and tests.

Recorded rationale (verbatim from the removed comment):

```text
Without this, the skipEsbuild functions package the whole node_modules
closure (aws-sdk, Prisma, dev deps) and blow past Lambda's 250 MB limit.
Mirrors the exclusions the framework's other node_modules handlers use.
```

### IntegrationBuilder.createFunctionPackageConfig

File: `packages/devtools/infrastructure/domains/integration/integration-builder.js`

What the code does: Builds the per-function package exclude list; serverless build plugins are excluded from the Lambda zip but serverless-http must stay because handlers require it at runtime.

Recorded rationale (verbatim from the removed comment):

```text
Note: DO NOT exclude serverless-http - it's a runtime dependency!
```

### IntegrationBuilder.createFunctionPackageConfig

File: `packages/devtools/infrastructure/domains/integration/integration-builder.js`

What the code does: Builds the per-function package exclude list; test/coverage/layers directories are excluded but src/** must remain in the zip.

Recorded rationale (verbatim from the removed comment):

```text
Note: DO NOT exclude src/** - handlers need src/integrations and src/api-modules at runtime
```

### IntegrationBuilder.createFunctionDefinitions

File: `packages/devtools/infrastructure/domains/integration/integration-builder.js`

What the code does: Each integration function (webhook, HTTP, queue worker) sets skipEsbuild: true because its handler path points at a nested export inside node_modules/@friggframework/core.

Recorded rationale (verbatim from the removed comment):

```text
Nested exports in node_modules - skip esbuild bundling
Nested exports in node_modules - skip esbuild bundling
Nested exports in node_modules - skip esbuild bundling
```

### createBaseDefinition (skipEsbuildPackageConfig)

File: `packages/devtools/infrastructure/domains/shared/utilities/base-definition-factory.js`

What the code does: Exclude list for skipEsbuild handlers packaged with node_modules; serverless build plugins are excluded but serverless-http is deliberately not.

Recorded rationale (verbatim from the removed comment):

```text
Note: DO NOT exclude serverless-http - it's a runtime dependency!
```

### createBaseDefinition (skipEsbuildPackageConfig)

File: `packages/devtools/infrastructure/domains/shared/utilities/base-definition-factory.js`

What the code does: Exclude list for skipEsbuild handlers; tests, coverage and layers are excluded but src/** is deliberately kept.

Recorded rationale (verbatim from the removed comment):

```text
Note: DO NOT exclude src/** - handlers need src/integrations and src/api-modules at runtime
```

### createBaseDefinition

File: `packages/devtools/infrastructure/domains/shared/utilities/base-definition-factory.js`

What the code does: Sets serverless useDotenv to true only when the CLI was invoked with the offline argument.

Recorded rationale (verbatim from the removed comment):

```text
Only use .env for local development (offline mode)
Production deployments should use environment vars from infrastructure
```

### createBaseDefinition (provider)

File: `packages/devtools/infrastructure/domains/shared/utilities/base-definition-factory.js`

What the code does: Sets the provider-level default Lambda timeout to 29 seconds.

Recorded rationale (verbatim from the removed comment):

```text
Set to 29s to give buffer before API Gateway's 30s timeout
```

### createBaseDefinition (custom.esbuild)

File: `packages/devtools/infrastructure/domains/shared/utilities/base-definition-factory.js`

What the code does: serverless-esbuild configuration sets keepOutputDirectory: true.

Recorded rationale (verbatim from the removed comment):

```text
Keep .esbuild directory to prevent ENOENT errors during packaging
```

### installPrismaPackages

File: `packages/devtools/infrastructure/scripts/build-prisma-layer.js`

What the code does: Writes a minimal package.json with only @prisma/client and runs npm install --omit=dev in the layer directory; query engines are later copied from the generated clients in @friggframework/core.

Recorded rationale (verbatim from the removed comment):

```text
The runtime client has no engine postinstall; the query engines come
from the generated clients copied out of @friggframework/core.
```

## Consequences

- The reasoning above is the authoritative record for these symbols now that the inline comments are gone. Changes to the listed behaviour should update this ADR.
- The code no longer carries the explanation next to the line, so a reader must follow the file and symbol names here.
