# Architecture Decision Records

This directory contains Architecture Decision Records (ADRs) for the Frigg framework.

## What is an ADR?

An ADR documents a significant architectural decision made in the project, including the context, the decision itself, and its consequences. ADRs help future developers understand why certain choices were made.

## ADR Status

- **Accepted**: The decision is currently in effect
- **Superseded**: The decision has been replaced by another ADR
- **Deprecated**: The decision is no longer relevant
- **Proposed**: Under discussion (use RFCs for new proposals)

## Current ADRs

| ADR | Title | Status | Date |
|-----|-------|--------|------|
| [001](./001-use-vite-for-management-ui.md) | Use Vite + React for Management UI | Accepted | 2025-01-25 |
| [002](./002-no-database-for-local-dev.md) | No Database for Local Development Tools | Accepted | 2025-01-25 |
| [003](./003-runtime-state-only.md) | Runtime State Only for Management GUI | Accepted | 2025-01-25 |
| [004](./004-migration-tool-design.md) | Project Structure Migration Tool | Proposed | 2025-01-25 |
| [005](./005-admin-script-runner.md) | Admin Script Runner Service | Accepted | 2025-12-10 |
| [006](./006-integration-router-v2.md) | Integration Router v2 | Accepted | 2025-12-14 |
| [007](./007-management-ui-architecture.md) | Management UI Architecture | Accepted | 2025-12-14 |
| [008](./008-frigg-cli-start-command.md) | Frigg CLI Start Command | Accepted | 2025-12-14 |
| [009](./009-e2e-test-package.md) | E2E Test Package | Accepted | 2025-12-15 |
| [010](./010-reporting-as-admin-operation.md) | Reporting as an Admin Operation | Accepted | 2026-07-03 |
| [011](./011-integration-telemetry-and-usage-tracking.md) | Integration Telemetry, Eventing & Feature-Usage Tracking | Accepted | 2026-07-03 |
| [012](./012-database-schema-migrations.md) | Database Schema Migrations | Proposed | 2026-07-04 |
| [013](./013-integration-version-migrations.md) | Integration Version Migrations | Proposed | 2026-07-04 |
| [014](./014-consolidate-adr-register.md) | One Numbered ADR Register | Accepted | 2026-07-04 |
| [015](./015-extensions-taxonomy.md) | Extensions Taxonomy | Proposed | 2026-06-09 |
| [016](./016-plugins.md) | Plugins | Proposed | 2026-06-09 |
| [017](./017-core-extensions.md) | Core Extensions | Proposed | 2026-06-09 |
| [018](./018-integration-extensions.md) | Integration Extensions | Implemented | 2026-06-09 |
| [019](./019-api-module-extensions.md) | API Module Extensions | Proposed | 2026-06-09 |
| [020](./020-capabilities.md) | Capabilities | Proposed | 2026-06-09 |
| [021](./021-ontology.md) | Ontology | Proposed | 2026-06-09 |
| [022](./022-artifacts.md) | Artifacts | Proposed | 2026-06-09 |
| [023](./023-integration-templates.md) | Integration Templates | Proposed | 2026-06-09 |
| [024](./024-global-entities.md) | Global Entities | Proposed | 2024-12-18 |
| [025](./025-agent-harness.md) | Agent Harness | Proposed | 2026-06-09 |
| [026](./026-evals.md) | Evals | Proposed | 2026-06-09 |
| [027](./027-ssm-parameter-offload-and-env-scoping.md) | SSM Parameter Offload and Per-Function Environment Scoping | Accepted | 2026-07-10 |
| [030](./030-integration-versioning.md) | Integration Versioning | Proposed | 2026-09-27 |
| [031](./031-concurrent-oauth-credential-refresh.md) | Concurrent OAuth Credential Refresh Across Lambda Invocations | Proposed | 2026-08-11 |
| [042](./042-in-process-single-flight-token-refresh.md) | In-Process Single-Flight Token Refresh | Proposed | 2026-09-04 |
| [048](./048-structured-logging.md) | Structured Logging | Proposed | 2026-09-23 |
| [049](./049-rate-limit-awareness.md) | Rate-Limit Awareness | Accepted | 2026-09-25 |
| [051](./051-app-definition-validation.md) | App Definition Validation and One Source for Its Defaults | Proposed | 2026-10-02 |
| [065](./065-release-versioned-module-documentation-and-catalog.md) | Release-Versioned Module Documentation and Catalog Publishing | Accepted | 2026-10-25 |
| [068](./068-lambda-architecture-arm64.md) | Lambda Architecture Selection (arm64 / Graviton) | Proposed | 2026-11-05 |
| [070](./070-mcp-gateway.md) | MCP Gateway | Proposed | 2026-11-13 |
| [071](./071-bring-your-own-mcp-server.md) | Bring Your Own MCP Server | Proposed | 2026-11-13 |
| [074](./074-execution-context-and-delegation.md) | Execution Context and Delegated Authority | Proposed | 2026-12-16 |
| [075](./075-portable-runtime.md) | Portable Runtime and Local Execution | Proposed | 2026-12-16 |

## Conventions

Per [ADR-014](./014-consolidate-adr-register.md), all architecture decisions live **here**, one
numbered register, one structure:

- **Location:** `docs/architecture-decisions/` (the only home for ADRs).
- **Filename:** `NNN-kebab-title.md` (e.g. `010-reporting-as-admin-operation.md`).
- **Heading:** `# ADR-NNN: Human Readable Title` (number and name).
- **Metadata block:** `**Status**` / `**Date**` / `**Deciders**` (bold form, directly under the heading).
- **Sections:** Context / Decision / Consequences (Positive / Negative / Neutral) / Alternatives Considered / Related.
- **Index:** the **Current ADRs** table above is the single source of truth. Add a row for every new ADR.
- **Amendments:** an ADR in effect is amended, never silently rewritten. Each change gets a row in the ADR's **Amendment log** (top of the file, under the metadata block) and an inline callout where the earlier text is now wrong. See below.
- **Number:** take the next unused integer; numbers are stable IDs and never reused.

### Amendments

ADRs here are living documents. The decisions in them land in phases, and a later
phase often changes the decision. Keep the change visible:

- **Amendment log at the top.** Each ADR has this table under its metadata block and
  above `## Context`:

  | Date | Section | Change | Why | PR |
  |------|---------|--------|-----|----|

  Newest last. `Why` names the evidence, not the intention ("load test: 20 workers on
  one key at 10 calls/s still produced 175 provider 429s"), so that a reader can check
  it again.
- **Do not delete the earlier text.** Add a callout where it is now wrong:

  > **Amended 2026-12-07 (frigg#743)**: what changed, and why. See the Amendment log.

- **State a reversal.** When a decided item is reversed, the callout says
  `reverses "<the decided item>"`, and the item moves to Decided with the new answer
  and the reason that the first answer failed. A reader who stops at the first
  "Decided" must not believe the opposite of what shipped.
- **Status stays `Accepted`** through amendments. Only a successor ADR makes an ADR
  `Superseded`. A reversal inside one document does not.
- **Status is honest.** `Proposed` means not in effect. When a part of an ADR is
  implemented, the ADR is `Accepted`, and the body says which part is still open.

## ADR Template

```markdown
# ADR-[NUMBER]: [TITLE]

**Status**: Accepted  
**Date**: [DATE]  
**Deciders**: [List of people involved]  

## Amendment log

| Date | Section | Change | Why | PR |
|------|---------|--------|-----|----|
| *(none yet)* | | | | |

## Context

[What is the issue that we're seeing that is motivating this decision?]

## Decision

[What is the change that we're proposing and/or doing?]

## Consequences

### Positive
- [Positive outcomes]

### Negative
- [Drawbacks or trade-offs]

### Neutral
- [Things that will change but aren't necessarily good or bad]

## Alternatives Considered

[What other options were evaluated?]
```