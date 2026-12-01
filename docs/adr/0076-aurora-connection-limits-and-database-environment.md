# ADR-0076: Aurora connection limits, scaling defaults and database environment

**Status**: Accepted (recorded from code comments)
**Date**: 2026-12-01

## Context

AuroraBuilder generates the Aurora cluster, credentials and the DATABASE_URL or its component env vars. The reasoning for pool and timeout parameters, scaling defaults and URL handling was held in comments.

These comments were removed from the source during a comment cleanup and moved here unchanged in substance, so the reasoning is preserved outside the code. No rationale has been added beyond what the comments stated.

## Decision

The decisions below are in force as implemented in the files and symbols listed. Each entry gives the behaviour, then the original reasoning.

### Files covered

- `packages/devtools/infrastructure/domains/database/aurora-builder.js`

### LAMBDA_DATABASE_URL_QUERY_PARAMS

File: `packages/devtools/infrastructure/domains/database/aurora-builder.js`

What the code does: Module-level constant holding the pool and timeout query parameters appended to the DATABASE_URL that Lambda functions use to reach Aurora.

Recorded rationale (verbatim from the removed comment):

```text
Pool + timeout query params appended to DATABASE_URL for Lambda-to-Aurora
connections. Chosen to make worker Lambdas fail loud and fast on any DB
contention rather than silently hanging for Lambda's 900s timeout.

  connection_limit=2  — two pg connections per Lambda container. One is too
                        tight: several core use cases (get-process.executeMany,
                        field-encryption-service batches) issue in-handler
                        Promise.all against Prisma, and would serialize
                        behind a single slot. Two removes that cliff while
                        still being safe against max_connections (at 4 ACU
                        Aurora pg 15 allows ~400 connections; 200 concurrent
                        Lambdas × 2 = 400, leaves cluster room for maint).
  pool_timeout=20     — wait up to 20s for a pool slot, then throw P2024.
                        Still fail-fast relative to 900s Lambda cap; gives
                        in-handler fan-outs headroom.
  connect_timeout=10  — bound TCP/TLS handshake.
  socket_timeout=60   — kill dead client sockets (server never responds).
  options=-c statement_timeout=30000 -c lock_timeout=10000
                      — Postgres-side hard caps. A query stuck >30s aborts
                        with SQLSTATE 57014; a lock wait >10s aborts with
                        SQLSTATE 55P03. URL encoding per libpq URI rules
                        (space→%20, `=`→%3D inside the options value).
```

### AuroraBuilder.shouldExecute

File: `packages/devtools/infrastructure/domains/database/aurora-builder.js`

What the code does: Decides whether the Aurora builder runs; returns false for management=external before the managementMode logic would otherwise manage Aurora.

Recorded rationale (verbatim from the removed comment):

```text
management='external': the app brings its own PostgreSQL (any
provider) and connects through DATABASE_URL. Frigg creates and
discovers no database resources and needs no VPC for it. This
check precedes managementMode, which otherwise always manages
Aurora. Migrations still run (MigrationBuilder) against DATABASE_URL.
```

### AuroraBuilder.createNewAurora

File: `packages/devtools/infrastructure/domains/database/aurora-builder.js`

What the code does: Secrets Manager GenerateSecretString for the DB credentials secret; ExcludeCharacters removes URL-special characters from the generated password.

Recorded rationale (verbatim from the removed comment):

```text
Exclude URL-special characters for Prisma connection string compatibility
Prisma docs: https://www.prisma.io/docs/reference/database-reference/connection-urls#special-characters
Exclude: " @ : / ? # [ ] % \ (all have special meaning in URLs or need escaping)
```

### AuroraBuilder.createNewAurora

File: `packages/devtools/infrastructure/domains/database/aurora-builder.js`

What the code does: FriggAuroraCluster definition: PubliclyAccessible is set on the instance, not the cluster, and ServerlessV2ScalingConfiguration defaults MaxCapacity to 4 ACU.

Recorded rationale (verbatim from the removed comment):

```text
Note: PubliclyAccessible is NOT supported on Aurora clusters
It should only be set on DB instances (see FriggAuroraInstance below)
MaxCapacity default bumped 1 → 4 ACU: at 0.5–1 ACU Aurora is
CPU-starved under 20-way concurrent writes from a Lambda
fan-out sync, which starves worker queries and compounds
the tail-latency problem. 4 ACU is still cheap (scales to
min when idle) and gives the DB enough headroom to
absorb bursty sync traffic. Apps can still override both
via app definition dbConfig.
```

### AuroraBuilder.createNewAurora

File: `packages/devtools/infrastructure/domains/database/aurora-builder.js`

What the code does: Adds FriggAuroraIngressRule, a self-referencing ingress rule on FriggLambdaSecurityGroup for port 5432.

Recorded rationale (verbatim from the removed comment):

```text
Add self-referencing security group ingress rule to allow Lambda to connect to Aurora
Since both Lambda and Aurora share the same security group, we need to allow the SG to accept traffic from itself
```

### AuroraBuilder.useExistingAurora

File: `packages/devtools/infrastructure/domains/database/aurora-builder.js`

What the code does: Sets DATABASE_HOST/PORT/NAME/USER and DATABASE_URL_PARAMS env vars for a user-supplied endpoint; no DATABASE_URL is built here.

Recorded rationale (verbatim from the removed comment):

```text
Consumers that build DATABASE_URL from components at runtime MUST
append `?${DATABASE_URL_PARAMS}` to get the same hang-prevention
timeouts as the managed path.
```

### AuroraBuilder.discoverAurora

File: `packages/devtools/infrastructure/domains/database/aurora-builder.js`

What the code does: Auto-created credentials secret for a discovered cluster; same ExcludeCharacters rule as the managed path.

Recorded rationale (verbatim from the removed comment):

```text
Exclude URL-special characters for Prisma connection string compatibility
Prisma docs: https://www.prisma.io/docs/reference/database-reference/connection-urls#special-characters
Exclude: " @ : / ? # [ ] % \ (all have special meaning in URLs or need escaping)
```

### AuroraBuilder.discoverAurora

File: `packages/devtools/infrastructure/domains/database/aurora-builder.js`

What the code does: No-secret branch for a discovered cluster: emits DATABASE_HOST/PORT/NAME and DATABASE_URL_PARAMS so the app builds the URL at runtime.

Recorded rationale (verbatim from the removed comment):

```text
Consumers that build DATABASE_URL from components at runtime MUST
append `?${DATABASE_URL_PARAMS}` to get the same hang-prevention
timeouts as the managed path.
```

### AuroraBuilder.discoverAurora

File: `packages/devtools/infrastructure/domains/database/aurora-builder.js`

What the code does: No-secret branch for a discovered cluster: DATABASE_URL is deliberately left unset in the generated environment.

Recorded rationale (verbatim from the removed comment):

```text
Note: DATABASE_URL is NOT set here to avoid Serverless variable resolution errors
The application (Frigg Core) should construct it at runtime from:
DATABASE_HOST, DATABASE_PORT, DATABASE_NAME, DATABASE_USER, DATABASE_PASSWORD, DATABASE_URL_PARAMS
```

### AuroraBuilder.buildDatabaseUrl

File: `packages/devtools/infrastructure/domains/database/aurora-builder.js`

What the code does: Builds the Fn::Sub DATABASE_URL and appends LAMBDA_DATABASE_URL_QUERY_PARAMS.

Recorded rationale (verbatim from the removed comment):

```text
Query params are defined at module scope (LAMBDA_DATABASE_URL_QUERY_PARAMS)
so runtime-URL-construction paths can emit the same timeouts as an env var.
```

## Consequences

- The reasoning above is the authoritative record for these symbols now that the inline comments are gone. Changes to the listed behaviour should update this ADR.
- The code no longer carries the explanation next to the line, so a reader must follow the file and symbol names here.
