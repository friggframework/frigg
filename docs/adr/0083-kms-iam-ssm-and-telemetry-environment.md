# ADR-0083: KMS, IAM, SSM and telemetry/logging environment

**Status**: Accepted (recorded from code comments)
**Date**: 2026-12-01

## Context

KmsBuilder, the IAM generator and EnvironmentBuilder make decisions about key creation, key policy, SSM grants, OTLP passthroughs and log level propagation. The reasoning was held in comments.

These comments were removed from the source during a comment cleanup and moved here unchanged in substance, so the reasoning is preserved outside the code. No rationale has been added beyond what the comments stated.

## Decision

The decisions below are in force as implemented in the files and symbols listed. Each entry gives the behaviour, then the original reasoning.

### Files covered

- `packages/devtools/infrastructure/domains/security/iam-generator.js`
- `packages/devtools/infrastructure/domains/security/kms-builder.js`
- `packages/devtools/infrastructure/domains/shared/environment-builder.js`
- `packages/devtools/infrastructure/infrastructure-composer.test.js`

### generateIAMCloudFormation (FriggSSMParameterKMSEncryption statement)

File: `packages/devtools/infrastructure/domains/security/iam-generator.js`

What the code does: IAM statement granting kms:Encrypt/Decrypt on the SSM KMS key for SecureString offload, conditioned on kms:ViaService.

Recorded rationale (verbatim from the removed comment):

```text
SecureString offload: SSM performs the KMS encrypt/decrypt
on the caller's behalf, so the grant is scoped to ViaService ssm.*
```

### generateIAMCloudFormation (FriggSSMParameterKMSEncryption condition)

File: `packages/devtools/infrastructure/domains/security/iam-generator.js`

What the code does: The Condition block of that statement uses StringLike with 'ssm.*.amazonaws.com' for kms:ViaService.

Recorded rationale (verbatim from the removed comment):

```text
StringLike: kms:ViaService is regional
(ssm.us-east-1.amazonaws.com), so the wildcard
must be matched, not compared literally.
```

### KmsBuilder.shouldExecute

File: `packages/devtools/infrastructure/domains/security/kms-builder.js`

What the code does: Returns false when FRIGG_SKIP_AWS_DISCOVERY is true, otherwise runs only when encryption.fieldLevelEncryptionMethod is kms.

Recorded rationale (verbatim from the removed comment):

```text
Skip KMS in local mode (when FRIGG_SKIP_AWS_DISCOVERY is set)
KMS is an AWS-specific service that should only be created in production
```

### KmsBuilder.translateLegacyConfig

File: `packages/devtools/infrastructure/domains/security/kms-builder.js`

What the code does: Translates the legacy encryption.createResourceIfNoneFound flag into the ownership schema: false/undefined maps to ownership.key=auto plus an internal _useEnvVarFallback flag consumed by buildFromDecisions.

Recorded rationale (verbatim from the removed comment):

```text
When createResourceIfNoneFound is false or not specified:
- If KMS found → use it (auto)
- If not found → use environment variable (external)
We use 'auto' here; the resolver will decide based on discovery
But we need special handling in buildFromDecisions for the env var fallback
```

### KmsBuilder.buildFromDecisions

File: `packages/devtools/infrastructure/domains/security/kms-builder.js`

What the code does: When the resolver decides STACK ownership with no physicalId but discovery reports a KMS key (defaultKmsKeyId/kmsKeyArn/kmsKeyId), the builder sets KMS_KEY_ARN to that existing key instead of adding a FriggKMSKey resource.

Recorded rationale (verbatim from the removed comment):

```text
CRITICAL FIX: Check if KMS key exists OUTSIDE of stack (orphaned resource)
If key exists but not in stack, we should use it as EXTERNAL, not try to create it
ORPHANED KEY FIX: Key exists externally but not in stack
Use it as external instead of trying to create (would fail with "already exists")
```

### KmsBuilder.buildFromDecisions

File: `packages/devtools/infrastructure/domains/security/kms-builder.js`

What the code does: When adding FriggKMSKey definitions (existing in stack or newly created), forces encryption.kmsKeyAlias=false unless the alias already exists in the stack or kmsKeyAlias is explicitly true.

Recorded rationale (verbatim from the removed comment):

```text
CRITICAL: Check if alias exists in stack before trying to create it
Matches old serverless-template.js behavior: only create alias if it doesn't exist
Alias doesn't exist in stack - skip creation unless explicitly enabled
This avoids kms:CreateAlias permission errors
CRITICAL: Don't create alias by default to avoid kms:CreateAlias permission errors
Matches old serverless-template.js behavior: only create alias if explicitly requested
```

### KmsBuilder.createKmsKey

File: `packages/devtools/infrastructure/domains/security/kms-builder.js`

What the code does: Defines the FriggKMSKey key policy with only a root-account admin statement and a lambda.amazonaws.com service statement conditioned on kms:ViaService.

Recorded rationale (verbatim from the removed comment):

```text
NOTE: We do NOT add a statement referencing IamRoleLambdaExecution here
because it creates a circular dependency (KMS Key → IAM Role → KMS Key).
Instead, IAM policies grant the Lambda execution role permissions to use KMS.
```

### OTLP_EXPORTER_TYPES / addTelemetryEnvPassthrough

File: `packages/devtools/infrastructure/domains/shared/environment-builder.js`

What the code does: Defines which exporter types are OTLP-family and auto-registers OTEL_EXPORTER_OTLP_* env vars as Serverless passthroughs when such an exporter (or the env endpoint) is configured.

Recorded rationale (verbatim from the removed comment):

```text
OTLP-family exporters read their endpoint/headers from these standard env
vars (ADR-011). When such an exporter is configured — or when the adopter
opts into zero-code OTLP by setting OTEL_EXPORTER_OTLP_ENDPOINT (or marking
it for SSM offload) with no Definition.telemetry.exporter — we auto-register
them as Serverless passthroughs so the deployed Lambda inherits them from
the deploy environment. An explicit exporter.type always wins: 'none' /
'console' do NOT register passthroughs even if the deploy shell has the env.

NOTE (VPC egress): a Lambda in a private subnet needs a NAT gateway or a VPC
endpoint to reach an external OTLP backend (Honeycomb/Datadog). Without egress
the exporter fails silently within its flush timeout — see the deploy docs.
```

### addTelemetryEnvPassthrough (offloaded keys)

File: `packages/devtools/infrastructure/domains/shared/environment-builder.js`

What the code does: Computes the SSM-offloaded keys and skips them when registering '${env:KEY, ''}' passthroughs.

Recorded rationale (verbatim from the removed comment):

```text
Skip offloaded keys here: baking '${env:KEY, ''}' resolves to '' at
deploy (the value lives only in SSM), and '' !== undefined then blocks
the SSM loader from ever fetching the real value.
```

### addLoggingEnv

File: `packages/devtools/infrastructure/domains/shared/environment-builder.js`

What the code does: Sets FRIGG_LOG_LEVEL in provider.environment from appDefinition.logging.level, omitting it when the level is INFO.

Recorded rationale (verbatim from the removed comment):

```text
ADR-048 §12: logging.level wins over an `environment` passthrough. INFO is
the core default, so it emits no env var.
```

### addLoggingEnv (local start)

File: `packages/devtools/infrastructure/domains/shared/environment-builder.js`

What the code does: Under local `frigg start` (FRIGG_SKIP_AWS_DISCOVERY=true) the shell's log level is copied into provider.environment, including INFO.

Recorded rationale (verbatim from the removed comment):

```text
serverless-offline copies only AWS_* shell vars into handlers, so under
frigg start the shell level must travel through provider.environment.
Emit INFO too: without it the local DEBUG default (IS_OFFLINE) wins.
```

### test 'SSM' broad-grant case in describe composeServerlessDefinition

File: `packages/devtools/infrastructure/infrastructure-composer.test.js`

What the code does: Asserts result.provider.layers is undefined when ssm.enable is true.

Recorded rationale (verbatim from the removed comment):

```text
We deliberately do NOT use the AWS Parameters-and-Secrets extension layer
```

## Consequences

- The reasoning above is the authoritative record for these symbols now that the inline comments are gone. Changes to the listed behaviour should update this ADR.
- The code no longer carries the explanation next to the line, so a reader must follow the file and symbol names here.
