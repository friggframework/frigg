# ADR-074: Execution Context and Delegated Authority

**Status**: Proposed
**Date**: 2026-12-16
**Deciders**: Frigg Core maintainers (review pending)

## Amendment log

| Date | Section | Change | Why | PR |
|---|---|---|---|---|
| *(none yet)* | | | | |

## Context

An adopter can serve many organizations in one app. A managed host can serve many
adopters. Two unrelated adopters can both have a user 42 in an organization 7.
A queued retry can run after a membership changed. A local installation can have
one owner and no organization or network identity provider.

The [app profiles proposal](https://github.com/friggframework/frigg/pull/677)
defines ownership inside an app. [Definitions as data](https://github.com/friggframework/frigg/pull/692)
introduces publishing and interpretation. A user ID alone cannot identify a hosted
workspace. We need the same ownership decision at publish, installation and execution.

## Decision

Give the runtime a trusted execution context. The host supplies an immutable app
and environment namespace, unique across its tenants. A managed host includes its
verified tenant binding when resolving that namespace. A local host can persist a
single namespace and local owner. Core requires neither a Cloud organization nor
a commercial plan. Only an explicitly configured single-owner host may use that
profile. Missing authentication on a shared host must never select it.

| Context | Meaning |
|---|---|
| Namespace | The app and environment in which identifiers resolve |
| Principal | Authenticated user, service or agent making this request |
| Authority | Direct permission or a reference to a revocable delegation with owner, subject, allowed operations, resources and expiry |
| Active organization | The adopter's selected organization when applicable. Verify current membership and role for organization access. |
| Work | Installation, pinned release, run and correlation identifiers as applicable. Hosts that can move workloads must fence stale work by assignment generation. |

Resolve the context at a trusted boundary. Ignore caller-supplied claims to another
namespace. Load objects by namespace and authorized ownership scope together.
Apply this to listings, caches, credentials, locks, schedules, approvals, exports
and telemetry reads. Private names must be unique within their authorized owner
scope, with explicit precedence for public catalog entries. A private collision
must not disclose another tenant's record.

### Delegation

An agent operates for a named subject within a bounded grant. Effective access
is the intersection of current subject rights, caller policy, grant scope and
operation policy. A connection only supplies a credential after authorization.
A delegated agent cannot expand its own grant. A schedule needs an explicit
durable owner and authority. Ending a browser session does not revoke such a
schedule. Removing its authority stops subsequent effects.

Persist references and release identity on work items. Never enqueue bearer
credentials. At dequeue and before an external effect, reload current authority,
validate target ownership and reject expired, revoked or stale work. If the host
cannot check authority, defer the effect. Treat a changed release as new work.
Deduplicate by logical effect across retries and moves. Reconcile an uncertain
vendor outcome before retrying an operation that could duplicate a write.

### Interface boundaries

REST, CLI and MCP adapters call the same application operation under the resolved
context. Preserve the backend-only caller model in [ADR-070](./070-mcp-gateway.md)
§5. Authenticate the adopter backend before trusting its user and organization
assertions. Never expose its secret to an embed. An authenticated backend alone
does not prove an agent has a delegation. Require a verifiable binding for that
agent or deny delegated operations.

Keep connector discovery, starting consent, managing connector policy and invoking
provider tools independently grantable. Return a consent link when appropriate.
Keep approval UX in the caller. An MCP-only grant cannot power a scheduled sync.
Recheck tool pins and access class on invocation per [ADR-071](./071-bring-your-own-mcp-server.md).

### Changes to coordinate before implementation

- In the ownership and definitions stacks, replace implicit user-as-workspace
  lookups together with uniqueness constraints and background lookups. Backfill
  only unambiguous single-owner records. Quarantine ambiguous rows for review.
- Preserve existing grant precedence within the authorized namespace. A denied
  explicit grant cannot silently fall back to a broader owner.
- Reuse the same fixtures through HTTP, CLI, tool calls and workers. Two apps with
  identical inner IDs and private names must remain isolated. Exercise a user in
  two organizations, an agent permitted to list but denied invocation, and
  revocation between enqueue and retry. Assert no vendor call on denial.

## Consequences

### Positive

Shared and local hosts can enforce the same ownership rules. An operator can
trace actions to the initiating principal and the effective subject.

### Negative

Repositories and existing queued messages need migration. Authorization checks
can delay work when the authority store is unavailable.

### Neutral

Hosts choose identity providers, local storage and deployment topology. This
proposal does not enable pooled hosting or authorize anonymous access.

## Alternatives Considered

One global organization identifier conflates host and adopter boundaries.
Snapshotting permissions in queue messages makes revoked access difficult to stop.
Requiring a Cloud account for local use would prevent disconnected operation.

## Related

[ADR-075](./075-portable-runtime.md) defines target conformance.
[ADR-011](./011-integration-telemetry-and-usage-tracking.md) supplies instrumentation.
