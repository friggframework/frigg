# Architecture Decision Records

This index lists ADRs recorded from code comments (0072 onward) and links to the pre-existing ADR register that lives in `docs/architecture-decisions/`.

Note: [ADR-014](../architecture-decisions/014-consolidate-adr-register.md) names `docs/architecture-decisions/` as the single home for ADRs with three-digit numbers. The ADRs in this directory use the four-digit `NNNN-title.md` form and `docs/adr/` as requested for the comment cleanup; numbering continues after the highest existing ADR (071). Reconciling the two locations is left to the owner.

## ADRs recorded from code comments

| Number | Title | Status | Area |
|---|---|---|---|
| [0072](./0072-requester-http-timeouts-retries-and-token-refresh.md) | HTTP requester timeouts, retries and single-flight token refresh | Accepted (recorded from code comments) | packages/core: modules/requester |
| [0073](./0073-integration-creation-deduplication-and-reuse.md) | Integration creation: deduplication, survivor selection and reuse | Accepted (recorded from code comments) | packages/core: integrations/use-cases/create-integration.js |
| [0074](./0074-credential-invalidation-reauthorization-and-integration-status.md) | Credential invalidation, re-authorization and integration status | Accepted (recorded from code comments) | packages/core: modules, integrations, authorization callback |
| [0075](./0075-core-runtime-health-logging-and-error-handling.md) | Core runtime: health handler, encryption schema ordering, telemetry, logging and error storage | Accepted (recorded from code comments) | packages/core: handlers, database, integrations |
| [0076](./0076-aurora-connection-limits-and-database-environment.md) | Aurora connection limits, scaling defaults and database environment | Accepted (recorded from code comments) | packages/devtools/infrastructure: domains/database/aurora-builder.js |
| [0077](./0077-database-migration-lambda-infrastructure.md) | Database migration Lambda infrastructure | Accepted (recorded from code comments) | packages/devtools/infrastructure: domains/database/migration-builder.js |
| [0078](./0078-admin-script-and-report-infrastructure.md) | Admin script and report infrastructure | Accepted (recorded from code comments) | packages/devtools/infrastructure: domains/admin-scripts/admin-script-builder.js |
| [0079](./0079-serverless-base-definition-and-lambda-packaging.md) | Serverless base definition and Lambda package contents | Accepted (recorded from code comments) | packages/devtools/infrastructure: shared/utilities/base-definition-factory.js, integration-builder.js, admin-script-builder.js, scripts/build-prisma-layer.js |
| [0080](./0080-integration-queues-routing-and-alarms.md) | Integration function routing, queues, DLQ and API alarms | Accepted (recorded from code comments) | packages/devtools/infrastructure: domains/integration/integration-builder.js, shared/utilities/base-definition-factory.js |
| [0081](./0081-vpc-ownership-and-discovery-defaults.md) | VPC ownership, discovery and subnet defaults | Accepted (recorded from code comments) | packages/devtools/infrastructure: domains/networking, domains/shared/resource-discovery.js |
| [0082](./0082-cloudformation-logical-id-stability-and-stack-discovery.md) | CloudFormation logical ID stability and stack discovery | Accepted (recorded from code comments) | packages/devtools/infrastructure: domains/networking/vpc-builder.js, domains/shared/cloudformation-discovery.js |
| [0083](./0083-kms-iam-ssm-and-telemetry-environment.md) | KMS, IAM, SSM and telemetry/logging environment | Accepted (recorded from code comments) | packages/devtools/infrastructure: domains/security, domains/shared/environment-builder.js, infrastructure-composer.test.js |
| [0084](./0084-stack-health-import-and-reconciliation.md) | Stack health: import monitoring, change sets and property reconciliation | Accepted (recorded from code comments) | packages/devtools/infrastructure: domains/health |
| [0085](./0085-test-suite-conventions.md) | Test suite conventions and boundaries | Accepted (recorded from code comments) | packages/devtools: frigg-cli tests, infrastructure tests |
| [0086](./0086-website-assistant-and-freya-vendor-bundle.md) | Website assistant and vendored Freya bundle | Accepted (recorded from code comments) | website/friggframework-api, website/tools/freya-vendor |

## Existing ADRs (docs/architecture-decisions)

| Number | Title | Status |
|---|---|---|
| [001](../architecture-decisions/001-use-vite-for-management-ui.md) | Use Vite + React for Management UI | Accepted |
| [002](../architecture-decisions/002-no-database-for-local-dev.md) | No Database for Local Development Tools | Accepted |
| [003](../architecture-decisions/003-runtime-state-only.md) | Runtime State Only for Management GUI | Accepted |
| [004](../architecture-decisions/004-migration-tool-design.md) | Project Structure Migration Tool | Proposed |
| [005](../architecture-decisions/005-admin-script-runner.md) | Admin Script Runner Service | Accepted |
| [006](../architecture-decisions/006-integration-router-v2.md) | Integration Router v2 | Accepted |
| [007](../architecture-decisions/007-management-ui-architecture.md) | Management UI Architecture | Accepted |
| [008](../architecture-decisions/008-frigg-cli-start-command.md) | Frigg CLI Start Command | Accepted |
| [009](../architecture-decisions/009-e2e-test-package.md) | E2E Test Package | Accepted |
| [010](../architecture-decisions/010-reporting-as-admin-operation.md) | Reporting as an Admin Operation | Accepted |
| [011](../architecture-decisions/011-integration-telemetry-and-usage-tracking.md) | Integration Telemetry, Eventing & Feature-Usage Tracking | Accepted |
| [012](../architecture-decisions/012-database-schema-migrations.md) | Database Schema Migrations | Proposed |
| [013](../architecture-decisions/013-integration-version-migrations.md) | Integration Version Migrations | Proposed |
| [014](../architecture-decisions/014-consolidate-adr-register.md) | One Numbered ADR Register | Accepted |
| [015](../architecture-decisions/015-extensions-taxonomy.md) | Extensions Taxonomy | Proposed |
| [016](../architecture-decisions/016-plugins.md) | Plugins | Proposed |
| [017](../architecture-decisions/017-core-extensions.md) | Core Extensions | Proposed |
| [018](../architecture-decisions/018-integration-extensions.md) | Integration Extensions | Implemented |
| [019](../architecture-decisions/019-api-module-extensions.md) | API Module Extensions | Proposed |
| [020](../architecture-decisions/020-capabilities.md) | Capabilities | Proposed |
| [021](../architecture-decisions/021-ontology.md) | Ontology | Proposed |
| [022](../architecture-decisions/022-artifacts.md) | Artifacts | Proposed |
| [023](../architecture-decisions/023-integration-templates.md) | Integration Templates | Proposed |
| [024](../architecture-decisions/024-global-entities.md) | Global Entities | Proposed |
| [025](../architecture-decisions/025-agent-harness.md) | Agent Harness | Proposed |
| [026](../architecture-decisions/026-evals.md) | Evals | Proposed |
| [027](../architecture-decisions/027-ssm-parameter-offload-and-env-scoping.md) | SSM Parameter Offload and Per-Function Environment Scoping | Accepted |
| [030](../architecture-decisions/030-integration-versioning.md) | Integration Versioning | Proposed |
| [031](../architecture-decisions/031-concurrent-oauth-credential-refresh.md) | Concurrent OAuth Credential Refresh Across Lambda Invocations | Proposed |
| [042](../architecture-decisions/042-in-process-single-flight-token-refresh.md) | In-Process Single-Flight Token Refresh | Proposed |
| [048](../architecture-decisions/048-structured-logging.md) | Structured Logging | Proposed |
| [049](../architecture-decisions/049-rate-limit-awareness.md) | Rate-Limit Awareness | Proposed |
| [051](../architecture-decisions/051-app-definition-validation.md) | App Definition Validation and One Source for Its Defaults | Proposed |
| [065](../architecture-decisions/065-release-versioned-module-documentation-and-catalog.md) | Release-Versioned Module Documentation and Catalog Publishing | Accepted |
| [068](../architecture-decisions/068-lambda-architecture-arm64.md) | Lambda Architecture Selection (arm64 / Graviton) | Proposed |
| [070](../architecture-decisions/070-mcp-gateway.md) | MCP Gateway | Proposed |
| [071](../architecture-decisions/071-bring-your-own-mcp-server.md) | Bring Your Own MCP Server | Proposed |
