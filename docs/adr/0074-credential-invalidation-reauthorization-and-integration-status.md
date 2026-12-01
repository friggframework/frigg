# ADR-0074: Credential invalidation, re-authorization and integration status

**Status**: Accepted (recorded from code comments)
**Date**: 2026-12-01

## Context

Module, IntegrationBase and ProcessAuthorizationCallback cooperate to flip integration status when credentials break or are re-authorized. The reasons for the delegate wiring, best-effort failure handling and credential relinking were held in comments.

These comments were removed from the source during a comment cleanup and moved here unchanged in substance, so the reasoning is preserved outside the code. No rationale has been added beyond what the comments stated.

## Decision

The decisions below are in force as implemented in the files and symbols listed. Each entry gives the behaviour, then the original reasoning.

### Files covered

- `packages/core/integrations/integration-base.js`
- `packages/core/modules/module.js`
- `packages/core/modules/use-cases/process-authorization-callback.js`

### IntegrationBase._appendModules

File: `packages/core/integrations/integration-base.js`

What the code does: While attaching each module instance to the integration under its Definition.modules key, sets module.delegate = this.

Recorded rationale (verbatim from the removed comment):

```text
Wire the Delegate pattern so Module can notify this integration
of events it cannot handle itself (e.g. credential invalidation
needing an Integration.status flip). Without this, Module.notify
silently no-ops and Integration.status never updates on auth
failure.
```

### Module.markCredentialsInvalid

File: `packages/core/modules/module.js`

What the code does: After persisting authIsValid=false, notifies the parent delegate with DLGT_CREDENTIAL_INVALIDATED inside a try/catch that swallows errors.

Recorded rationale (verbatim from the removed comment):

```text
Propagate upward so a parent delegate (e.g. IntegrationBase) can
react — for instance by flipping Integration.status to DISABLED.
Delegate.notify is a silent no-op when this.delegate is null, so
Module instances constructed outside of an Integration context
(e.g. during ProcessAuthorizationCallback) remain unaffected.

Best-effort: this method is invoked from the OAuth2Requester 401
refresh catch block, which depends on us NOT throwing. A DB hiccup
in the downstream status flip must not alter refreshAuth's
documented `return false` contract. The credential has already
been persisted as invalid; integrations left un-flipped can be
recovered by the next retry or by operator intervention.
```

### STATUSES_RESET_ON_REAUTH

File: `packages/core/modules/use-cases/process-authorization-callback.js`

What the code does: Constant listing the integration statuses that are reset to ENABLED after a successful re-authorization.

Recorded rationale (verbatim from the removed comment):

```text
Statuses considered "broken" for an integration whose credentials have just
been successfully re-authorized. Both ERROR (system-driven auth failure) and
DISABLED (user paused the integration) are flipped back to ENABLED when the
user completes a new authorization flow.
```

### ProcessAuthorizationCallback.execute

File: `packages/core/modules/use-cases/process-authorization-callback.js`

What the code does: Looks up existing entities for the user/module and constructs the Module with one so the requester starts with prior tokens.

Recorded rationale (verbatim from the removed comment):

```text
Bootstrap the Module with the existing entity (if any) so the API
requester is preloaded with prior tokens. This enables a refresh
fallback when callers lack a fresh OAuth code, and lets us match a
re-auth back to the existing credential record by id.
```

### ProcessAuthorizationCallback.execute (integration status reset)

File: `packages/core/modules/use-cases/process-authorization-callback.js`

What the code does: try/catch around flipping ERROR/DISABLED integrations back to ENABLED after re-auth; failures are logged, not thrown.

Recorded rationale (verbatim from the removed comment):

```text
Best-effort: a hiccup here must not fail a successful re-auth whose
credential + entity are already persisted. Operators can recover
stuck integrations manually.
```

### ProcessAuthorizationCallback.findOrCreateEntity

File: `packages/core/modules/use-cases/process-authorization-callback.js`

What the code does: When an existing entity is found and its linked credential id differs from the credential produced by this auth, the entity's credentialId is updated.

Recorded rationale (verbatim from the removed comment):

```text
Repoint the entity's credentialId when re-auth produced a
different credential than the one currently linked. This
happens when the user re-authenticates against a different
workspace/account of the same provider — `upsertCredential`
matches/creates a credential keyed by externalId, but
findEntity matches the entity by its own externalId, leaving
the entity still linked to the prior workspace's credential
unless we explicitly update the link.
```

## Consequences

- The reasoning above is the authoritative record for these symbols now that the inline comments are gone. Changes to the listed behaviour should update this ADR.
- The code no longer carries the explanation next to the line, so a reader must follow the file and symbol names here.
