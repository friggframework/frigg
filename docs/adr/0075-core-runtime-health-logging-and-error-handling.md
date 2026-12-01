# ADR-0075: Core runtime: health handler, encryption schema ordering, telemetry, logging and error storage

**Status**: Accepted (recorded from code comments)
**Date**: 2026-12-01

## Context

A set of small core runtime decisions (DB-free health handler, encryption schema load order, instantiation telemetry, logger bindings, fixed error text, extension event shadowing) were explained only in comments.

These comments were removed from the source during a comment cleanup and moved here unchanged in substance, so the reasoning is preserved outside the code. No rationale has been added beyond what the comments stated.

## Decision

The decisions below are in force as implemented in the files and symbols listed. Each entry gives the behaviour, then the original reasoning.

### Files covered

- `packages/core/database/documentdb-encryption-service.js`
- `packages/core/handlers/routers/health.js`
- `packages/core/integrations/integration-base.js`

### DocumentDBEncryptionService._initializeCryptor

File: `packages/core/database/documentdb-encryption-service.js`

What the code does: _initializeCryptor calls loadCustomEncryptionSchema() first, then reads STAGE and the KMS/AES environment variables to decide whether to create a Cryptor.

Recorded rationale (verbatim from the removed comment):

```text
Load custom encryption schema from app definition BEFORE checking configuration
This ensures custom fields (like User.username) are registered before any encryption operations
```

### handler

File: `packages/core/handlers/routers/health.js`

What the code does: Creates the health router's Lambda handler with createAppHandler(..., false), i.e. without eagerly connecting to the database.

Recorded rationale (verbatim from the removed comment):

```text
DB-free: /health/ready probes the DB itself and degrades to 503. Eager-connect
here would turn a DB outage into a 500, killing otherwise-healthy containers.
```

### IntegrationBase.setIntegrationRecord

File: `packages/core/integrations/integration-base.js`

What the code does: After hydrating the instance from the persisted record, emits the frigg.integration.instantiated telemetry event once per hydrated instance, guarded by _instantiationLogged and wrapped in try/catch.

Recorded rationale (verbatim from the removed comment):

```text
Log the instance-open exactly once per hydrated instance, so an
integration is visible in telemetry even on a path that never
dispatches a handler. integration_type + the full id context are
attached automatically by the bound telemetry service.
```

### IntegrationBase.getLoggerBindings

File: `packages/core/integrations/integration-base.js`

What the code does: Returns the logger child bindings as only integrationId, integrationType, userId and version from getTelemetryContext(), omitting stage and appName.

Recorded rationale (verbatim from the removed comment):

```text
Stage and appName are record resource fields; binding them would
only land in droppedKeys.
```

### IntegrationBase.addError

File: `packages/core/integrations/integration-base.js`

What the code does: Pushes a fixed-title, fixed-text error entry onto this.messages.errors instead of the raw error content.

Recorded rationale (verbatim from the removed comment):

```text
The raw error can echo a request with its credentials, and messages
reach end users, so only a fixed text is stored.
```

### IntegrationBase._mergeExtensions

File: `packages/core/integrations/integration-base.js`

What the code does: When merging extension events into this.events, an event already set by the subclass is left untouched and a warning is logged if the binding declared a handler override for it.

Recorded rationale (verbatim from the removed comment):

```text
Subclass shadowing: if the subclass set this.events[eventName] before initialize(),
it wins. Warn if the binding tried to wire an override that's now ignored.
```

## Consequences

- The reasoning above is the authoritative record for these symbols now that the inline comments are gone. Changes to the listed behaviour should update this ADR.
- The code no longer carries the explanation next to the line, so a reader must follow the file and symbol names here.
