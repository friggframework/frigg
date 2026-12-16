# ADR-075: Portable Runtime and Local Execution

**Status**: Proposed
**Date**: 2026-12-16
**Deciders**: Frigg Core maintainers (review pending)

## Amendment log

| Date | Section | Change | Why | PR |
|---|---|---|---|---|
| *(none yet)* | | | | |

## Context

An adopter wants to move a hosted integration to its own infrastructure. A hobbyist
wants to run a household workflow on a laptop or home server without a Cloud
account. A definition can still depend on vendor modules, registered code,
a scheduler and durable state. Copying the document alone cannot satisfy either
use case.

## Decision

Make the executable release and a host capability check the unit of portability.
Start with a Node process or container and a hosted adapter. A second provider
qualifies by running the same behavioral tests. This is a proposed contract,
not a claim that the adapters or export command ship today.

### Release contents

Include the exact source definition or code, runtime and module versions, dependency
lock and digests, named handlers and transforms, required host capabilities,
configuration schema, secret references, permission manifest, migrations, fixtures
and start instructions. Identify the release by a digest over a deterministic
manifest of files and dependency digests. Verify contents and trusted provenance
before activation. Keep secrets, production payloads and user grants outside it.

Declare dependencies requiring network access, separate licenses or proprietary
artifacts before publication. A disconnected install requires all redistributable
dependencies locally available. Never advertise a release as portable to a target
with unresolved requirements. Keep the same interpreter when exporting data.
Generating standalone classes is optional and needs its own equivalence proof.

### Host obligations

| Capability | Observable contract |
|---|---|
| Identity and secrets | Resolve scoped authority and credentials locally or through a host adapter. Keep tokens out of logs and messages. |
| State | Preserve versions, checkpoints, deduplication and paused runs across restart. Apply compatible migrations before starting consumers. |
| Events and jobs | Verify original webhook bytes where required. Persist accepted work before acknowledgement. Support bounded retries, delayed work and inspection of exhausted jobs. |
| Scheduling | Record due time and installation identity durably. Declare time precision, missed-tick policy and concurrency limits. |
| Network | Declare required ingress, egress and callbacks. An offline-capable workflow cannot require a remote control service. |
| Observability | Correlate run, step, release and outcome locally. Allow opt-in OTLP export. External telemetry failure cannot block local execution. |

Validate requirements against the selected host before creating external resources
or invoking providers. Return a list of missing capabilities and affected steps.
Do not silently substitute volatile storage for a durable workflow. Bind local
administration to loopback by default. Require explicit configuration for remote
access. Use the same execution policy for local and remote principals.

### Qualification

1. Install from a complete bundle with no Cloud account, no AWS credentials and
   outbound network disabled. Deliver a local fixture event, map a field and
   record a notification in a local test sink. Inspect the run locally.
2. Restart during a pause. Resume at the expected checkpoint, replay the input
   and verify one logical effect against an idempotent fixture. With a simulated
   ambiguous non-idempotent response, verify reconciliation is required.
3. On the hosted adapter replay identical fixtures. Compare normalized operations,
   permissions, checkpoints and outcomes, excluding host timestamps and run IDs.
4. Remove a required transform, change a file digest, omit a scheduler and revoke
   a grant in independent negative cases. Each must stop the affected effect.
5. Distinguish project export from live migration. The latter requires a separate
   state compatibility check, credential reconnection, ingress cutover and a
   single active writer. Refuse unsupported in-flight state.

## Consequences

### Positive

A personal installation remains useful offline. A customer can test an exit before
committing to hosting. Providers can qualify for a subset of workflows.

### Negative

Maintainers must version requirements, test adapters and disclose unavailable
dependencies. A local operator owns backups, upgrades and remote exposure.

### Neutral

This does not select a new default provider, guarantee offline access to remote
APIs or require a separate consumer product.

## Alternatives Considered

A cloud-only control service prevents offline execution. Target-specific code
generation multiplies the number of implementations to verify. A lowest common
denominator runtime excludes useful workflows that only some hosts support.

## Related

[ADR-074](./074-execution-context-and-delegation.md), [ADR-011](./011-integration-telemetry-and-usage-tracking.md),
[definitions](https://github.com/friggframework/frigg/pull/692) and the
[Netlify provider](https://github.com/friggframework/frigg/pull/686).
