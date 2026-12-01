# ADR-0077: Database migration Lambda infrastructure

**Status**: Accepted (recorded from code comments)
**Date**: 2026-12-01

## Context

MigrationBuilder generates the migration worker and router Lambdas and the migration status bucket. The reasoning for packaging, concurrency, engine pinning, routes and bucket policy was held in comments.

These comments were removed from the source during a comment cleanup and moved here unchanged in substance, so the reasoning is preserved outside the code. No rationale has been added beyond what the comments stated.

## Decision

The decisions below are in force as implemented in the files and symbols listed. Each entry gives the behaviour, then the original reasoning.

### Files covered

- `packages/devtools/infrastructure/domains/database/migration-builder.js`

### MigrationBuilder.createFunctionDefinitions

File: `packages/devtools/infrastructure/domains/database/migration-builder.js`

What the code does: Package exclude list for the migration worker Lambda: the Prisma client is excluded when the layer is used, but node_modules/prisma (the CLI) stays.

Recorded rationale (verbatim from the removed comment):

```text
But KEEP node_modules/prisma/** (the CLI with WASM)
```

### MigrationBuilder.createFunctionDefinitions

File: `packages/devtools/infrastructure/domains/database/migration-builder.js`

What the code does: Package exclude list for the migration worker Lambda: only **/runtime/*.wasm is excluded so the Prisma CLI WASM needed by migrate deploy is packaged.

Recorded rationale (verbatim from the removed comment):

```text
Migration worker DOES need Prisma CLI WASM files (for migrate deploy)
Only exclude runtime engine WASM (query engine internals)
```

### MigrationBuilder.createFunctionDefinitions

File: `packages/devtools/infrastructure/domains/database/migration-builder.js`

What the code does: Package exclude list for the migration router Lambda: every .wasm file is excluded.

Recorded rationale (verbatim from the removed comment):

```text
Router doesn't run migrations - exclude ALL WASM files
```

### MigrationBuilder.createFunctionDefinitions

File: `packages/devtools/infrastructure/domains/database/migration-builder.js`

What the code does: dbMigrationWorker is defined with reservedConcurrency: 1.

Recorded rationale (verbatim from the removed comment):

```text
Process one migration at a time (critical for safety)
```

### MigrationBuilder.createFunctionDefinitions

File: `packages/devtools/infrastructure/domains/database/migration-builder.js`

What the code does: dbMigrationWorker environment sets PRISMA_SCHEMA_ENGINE_BINARY and PRISMA_QUERY_ENGINE_LIBRARY to the engine files shipped under /var/task.

Recorded rationale (verbatim from the removed comment):

```text
Pin the migrate CLI to the shipped engines. With these set,
Prisma neither downloads an engine at cold start (into the
read-only /var/task) nor picks another file.
```

### MigrationBuilder.createFunctionDefinitions

File: `packages/devtools/infrastructure/domains/database/migration-builder.js`

What the code does: dbMigrationRouter function definition; unlike the worker it has no layers entry.

Recorded rationale (verbatim from the removed comment):

```text
No Prisma layer needed - router doesn't access database
```

### MigrationBuilder.createFunctionDefinitions

File: `packages/devtools/infrastructure/domains/database/migration-builder.js`

What the code does: httpApi events of dbMigrationRouter, all under /admin/db-migrate.

Recorded rationale (verbatim from the removed comment):

```text
Paths must match the Express router in core's db-migration.js,
which mounts under /admin/db-migrate (consolidated with the
other admin endpoints). A mismatch routes API Gateway to the
Lambda but Express 404s ("Cannot POST /db-migrate").
```

### MigrationBuilder.createMigrationInfrastructure

File: `packages/devtools/infrastructure/domains/database/migration-builder.js`

What the code does: FriggMigrationStatusBucket has DeletionPolicy: Retain.

Recorded rationale (verbatim from the removed comment):

```text
Protect migration history during stack rollbacks/deletions
```

### MigrationBuilder.createMigrationInfrastructure

File: `packages/devtools/infrastructure/domains/database/migration-builder.js`

What the code does: FriggMigrationStatusBucket has UpdateReplacePolicy: Retain.

Recorded rationale (verbatim from the removed comment):

```text
Protect during stack updates that require replacement
```

### MigrationBuilder.createMigrationInfrastructure

File: `packages/devtools/infrastructure/domains/database/migration-builder.js`

What the code does: FriggMigrationStatusBucket S3 resource; Properties has no BucketName.

Recorded rationale (verbatim from the removed comment):

```text
Let CloudFormation auto-generate bucket name for global uniqueness
Result: ${StackName}-friggmigrationstatusbucket-${randomHash}
Example: quo-integrations-prod-friggmigrationstatusbucket-abc123xyz
This ensures no conflicts across accounts/regions/stages
BucketName: undefined (CloudFormation generates unique name)
```

### MigrationBuilder.createMigrationInfrastructure

File: `packages/devtools/infrastructure/domains/database/migration-builder.js`

What the code does: Sets DB_TYPE=postgresql on result.environment (app-wide) even when the other migration env vars are scoped to the migration functions.

Recorded rationale (verbatim from the removed comment):

```text
Hardcode DB_TYPE for PostgreSQL-only migrations. Stays app-wide
even when scoping: it is tiny and broadly consumed, and scoping it
would push every function through the app-definition fallback in
core's getDatabaseType() at cold start.
```

### MigrationBuilder.useExternalMigrationResources

File: `packages/devtools/infrastructure/domains/database/migration-builder.js`

What the code does: Sets DB_TYPE=postgresql on result.environment (app-wide) even when the other migration env vars are scoped to the migration functions.

Recorded rationale (verbatim from the removed comment):

```text
Hardcode DB_TYPE for PostgreSQL-only migrations. Stays app-wide
even when scoping: it is tiny and broadly consumed, and scoping it
would push every function through the app-definition fallback in
core's getDatabaseType() at cold start.
```

## Consequences

- The reasoning above is the authoritative record for these symbols now that the inline comments are gone. Changes to the listed behaviour should update this ADR.
- The code no longer carries the explanation next to the line, so a reader must follow the file and symbol names here.
