# ADR-0073: Integration creation: deduplication, survivor selection and reuse

**Status**: Accepted (recorded from code comments)
**Date**: 2026-12-01

## Context

CreateIntegration decides whether a create request makes a new row or reuses an existing one. The reasoning for the race check, the IN_DELETION exclusion, superset matching and the IN_CREATION handling was held in comments.

These comments were removed from the source during a comment cleanup and moved here unchanged in substance, so the reasoning is preserved outside the code. No rationale has been added beyond what the comments stated.

## Decision

The decisions below are in force as implemented in the files and symbols listed. Each entry gives the behaviour, then the original reasoning.

### Files covered

- `packages/core/integrations/use-cases/create-integration.js`

### CreateIntegration.execute

File: `packages/core/integrations/use-cases/create-integration.js`

What the code does: After createIntegration inserts the row, execute calls _findSurvivor; if an older matching integration exists it deletes the row it just created and reuses the survivor, before ON_CREATE is sent.

Recorded rationale (verbatim from the removed comment):

```text
A concurrent request may have created a matching row between the
lookup above and this insert; re-check before any side effects run.
```

### CreateIntegration._reuseExisting

File: `packages/core/integrations/use-cases/create-integration.js`

What the code does: When an existing integration is reused and a non-empty config was passed, the config is written with integrationRepository.patchIntegrationConfig before the instance is built.

Recorded rationale (verbatim from the removed comment):

```text
The caller may be reconnecting with changed settings. Persist the
requested config onto the reused row as a shallow patch, so new
values take effect while keys added during the original create
(webhook ids, secrets) survive. `type` is re-written to the same
value it dedupe-matched on, which is a harmless no-op.
```

### CreateIntegration._reuseExisting

File: `packages/core/integrations/use-cases/create-integration.js`

What the code does: If the reused integration is still in status IN_CREATION, the code only logs a warning and continues to testAuth; it does not send ON_CREATE again.

Recorded rationale (verbatim from the removed comment):

```text
ON_CREATE never finished for this row (crashed mid-setup or is
still running concurrently). Re-firing ON_CREATE here would
risk re-registering a webhook a partially-completed attempt
already created — unsafe without idempotent setup, which is a
separate, larger change. Surfaced loudly rather than silently
reused as if healthy, so it's diagnosable; testAuth below still
runs and can at least surface bad credentials as ERROR.
```

### CreateIntegration._reuseExisting

File: `packages/core/integrations/use-cases/create-integration.js`

What the code does: On reuse the code runs testAuth and reconcileAuthStatus, then sets a DISABLED integration back to ENABLED.

Recorded rationale (verbatim from the removed comment):

```text
User is actively trying to reconnect; here if the integration is
disabled, we can enable it again.
```

### CreateIntegration._findMatches

File: `packages/core/integrations/use-cases/create-integration.js`

What the code does: Candidate integrations of the user are filtered to those whose status is not IN_DELETION and whose config.type equals the requested type, before exact and superset entity matching.

Recorded rationale (verbatim from the removed comment):

```text
An IN_DELETION row is either mid-teardown or a zombie left
behind by a failed deleteIntegrationById call — never a live
integration. Treating it as a duplicate would hand a
reinstall attempt a row nothing will ever move out of
IN_DELETION, silently discarded by the queue worker forever.
Let a fresh create proceed instead; the zombie is cleaned up
out-of-band, matching how teardown failures are already
handled here.
```

### CreateIntegration._findMatches

File: `packages/core/integrations/use-cases/create-integration.js`

What the code does: Besides exact entity-set matches, _findMatches returns supersets: live integrations whose entities include every requested entity (empty when no entities were requested).

Recorded rationale (verbatim from the removed comment):

```text
Entities may have been attached after create (addEntitiesToIntegration),
so a reconnect that sends the original entities must still find the
integration that now holds them, instead of creating a second one
that would share those entities.
```

### CreateIntegration._findSurvivor

File: `packages/core/integrations/use-cases/create-integration.js`

What the code does: _findSurvivor runs after the insert and returns the oldest integration among the matches, which decides whether the newly created row is a duplicate to delete.

Recorded rationale (verbatim from the removed comment):

```text
After an insert the new row is itself an exact match, so the survivor
is the oldest of every exact or superset match (the new row included):
an older integration that already holds these entities always wins.
```

### CreateIntegration._findSurvivor

File: `packages/core/integrations/use-cases/create-integration.js`

What the code does: The survivor is picked from supersets when there are any, otherwise from exact matches.

Recorded rationale (verbatim from the removed comment):

```text
supersets includes the exact matches; it is empty only for an
empty entity set, where exact matching alone applies.
```

## Consequences

- The reasoning above is the authoritative record for these symbols now that the inline comments are gone. Changes to the listed behaviour should update this ADR.
- The code no longer carries the explanation next to the line, so a reader must follow the file and symbol names here.
