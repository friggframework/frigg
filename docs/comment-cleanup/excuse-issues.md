# Excuse issue drafts

Drafts of issues for shortcuts, placeholders, skipped tests and unresolved TODOs that were recorded in code comments before those comments were removed. These are **drafts for the owner to approve**. No GitHub issues have been created.

## 1. Encryption schema silently ignores deeply nested paths

- **File and symbol**: `packages/core/database/__tests__/documentdb-encryption-service.test.js` (test of deeply nested fields in DocumentDBEncryptionService)
- **The shortcut**: DocumentDBEncryptionService encrypts only the schema-listed path data.access_token; fields nested deeper are left in plaintext and the test pins that.
- **Why it matters**: A schema entry deeper than data.access_token is accepted but the field is stored in plaintext, so a misconfigured schema gives a false sense of encryption.
- **Suggested fix**: Either support arbitrary-depth paths in the encryption schema (walk the dotted path) or reject/flag schema paths the service cannot honour, and replace this test with one that asserts the intended behaviour.

## 2. Relation-decryption test asserts the buggy behaviour

- **File and symbol**: `packages/core/database/encryption/postgres-relation-decryption.db.test.js` (it: credential fetched via Entity include)
- **The shortcut**: The test asserts the buggy behaviour (credential data still encrypted when loaded through a Prisma `include`) instead of the correct one; the correct assertion is commented out.
- **Why it matters**: A test that pins an encrypted value after include hides whether the bug is real or fixed; if it is fixed the test is wrong, if not secrets leak through included relations.
- **Suggested fix**: Confirm whether the relation-decryption bug is fixed (postgres-decryption-fix-verification.db.test.js suggests the repositories now decrypt). If fixed, assert tokenValue === TEST_TOKEN or delete this test; if not, fix the Prisma encryption extension to decrypt included relations.

## 3. Direct-vs-include decryption test locks in a known bug

- **File and symbol**: `packages/core/database/encryption/postgres-relation-decryption.db.test.js` (it: direct vs include comparison)
- **The shortcut**: Test pins includeIsDecrypted === false, i.e. it locks in a known decryption bug for relations loaded via include.
- **Why it matters**: The test passes only while nested-relation decryption is broken, so fixing the bug will fail the suite.
- **Suggested fix**: Flip the expectation to true once nested-relation decryption works in the Prisma extension, or remove the test.

## 4. IntegrationBase builds its own repositories and use cases

- **File and symbol**: `packages/core/integrations/integration-base.js` (IntegrationBase (class fields))
- **The shortcut**: IntegrationBase instantiates its own repositories and use cases as class field initialisers (createIntegrationRepository(), new UpdateIntegrationStatus(...)) instead of receiving them, which violates the dependency-injection rule and makes subclasses hard to test.
- **Why it matters**: Hard-wired dependencies break the framework's dependency-injection rule and force tests to mock modules instead of injecting fakes.
- **Suggested fix**: Accept repositories/use cases through the constructor params (with the current factories as defaults) so callers and tests can inject them.

## 5. getOptionDetails exposes only the first module

- **File and symbol**: `packages/core/integrations/integration-base.js` (IntegrationBase.getOptionDetails)
- **The shortcut**: Options is built with only the first module of Definition.modules as `module`, a placeholder tied to the current frontend; multi-module integrations expose just one module in option details.
- **Why it matters**: Multi-module integrations show one module in option details, which may mislead the UI.
- **Suggested fix**: Decide the option-details contract for multi-module integrations (pass all modules or drop the field) and update Options and the management UI together.

## 6. Open design question on setIntegrationRecord hydration

- **File and symbol**: `packages/core/integrations/integration-base.js` (IntegrationBase.setIntegrationRecord)
- **The shortcut**: Open design question left in code: whether the setIntegrationRecord pattern (mutating the instance with the persisted record and modules) should be kept.
- **Why it matters**: An unresolved design question leaves a mutating setter pattern in a core class with no recorded decision.
- **Suggested fix**: Decide and record in an ADR whether hydration stays as a mutating setter or moves to constructor/factory hydration, then remove or refactor accordingly.

## 7. IntegrationBase calls the mapping repository directly

- **File and symbol**: `packages/core/integrations/integration-base.js` (IntegrationBase.getMapping / upsertMapping)
- **The shortcut**: The integration base class calls integrationMappingRepository directly instead of going through a use case, bypassing the handler -> use case -> repository layering.
- **Why it matters**: Bypasses the handler -> use case -> repository layering the framework requires, and spreads persistence concerns into the domain class.
- **Suggested fix**: Introduce GetIntegrationMapping / UpsertIntegrationMapping use cases (or a mapping command) and have IntegrationBase delegate to them.

## 8. Module is not a domain class (Delegate and event-based calls)

- **File and symbol**: `packages/core/modules/module.js` (class Module)
- **The shortcut**: Module extends Delegate and uses event-based calls into repositories/use cases, which violates the DDD layering the framework otherwise follows.
- **Why it matters**: Module mixes domain state with repository and use-case calls through Delegate, which conflicts with the DDD layering and makes the class hard to test.
- **Suggested fix**: Refactor Module into a plain domain class; replace Delegate notifications with explicit use-case orchestration.

## 9. Module constructor takes a whole entity object

- **File and symbol**: `packages/core/modules/module.js` (Module.constructor)
- **The shortcut**: The constructor takes a whole `entity` object instead of explicit entity properties.
- **Why it matters**: Passing the entire entity hides which properties the Module actually depends on.
- **Suggested fix**: Replace the `entity` param with the specific properties the Module needs.

## 10. Module.deauthorize creates an API instance without params

- **File and symbol**: `packages/core/modules/module.js` (Module.deauthorize)
- **The shortcut**: deauthorize instantiates a new API with no params (credentials, tokens); nobody verified this is correct.
- **Why it matters**: Unverified behaviour on a security-relevant path (deauthorization).
- **Suggested fix**: Verify the behaviour of a param-less apiClass instance after deauthorize and either pass the definition env params or document why none are needed.

## 11. Module.validateDefinition may be out of date

- **File and symbol**: `packages/core/modules/module.js` (Module.validateDefinition)
- **The shortcut**: The list of props validateDefinition checks may be out of date with the current module definition shape.
- **Why it matters**: A stale validation list either rejects valid definitions or accepts invalid ones.
- **Suggested fix**: Audit validateDefinition against the current module Definition contract and add tests.

## 12. Explicit token persistence works around a silently failing delegate notification

- **File and symbol**: `packages/core/modules/use-cases/process-authorization-callback.js` (ProcessAuthorizationCallback.execute)
- **The shortcut**: Tokens are persisted explicitly via onTokenUpdate because the DLGT_TOKEN_UPDATE notification chain inside setTokens has been observed to no-op silently in some production paths; the root cause is not fixed.
- **Why it matters**: Tokens were observed to be lost in production while the OAuth flow looked successful. The root cause is unfixed, so other call sites that rely on the notification may lose tokens too.
- **Suggested fix**: Find out why the DLGT_TOKEN_UPDATE delegate notification is dropped (missing delegate wiring / swallowed error), fix it and cover with a test, then decide whether the explicit persist is still needed.

## 13. Adopter JWT authentication is a stub

- **File and symbol**: `packages/core/user/use-cases/get-user-from-adopter-jwt.js` (GetUserFromAdopterJwt.execute)
- **The shortcut**: The use case is a stub: execute() always throws Boom.notImplemented (501) and the intended JWT verification / find-or-create flow exists only as commented-out pseudocode after the throw.
- **Why it matters**: The adopterJwt auth mode can be configured but always answers 501; the intended flow exists only as removed pseudocode (preserved below in the fix notes).
- **Suggested fix**: Implement adopter JWT authentication (verify with jwtConfig.secret and algorithm, read userIdClaim/orgIdClaim, find or create the user, map TokenExpiredError/JsonWebTokenError to 401) with tests, or remove the adopterJwt auth mode from the app-definition schema until it is built.

- **Removed pseudocode**: the intended flow was: verify the JWT with `jwtConfig.secret` and algorithm (default HS256); read the user and org ids from `userIdClaim` (default `sub`) and `orgIdClaim` (default `org_id`); require at least one; look up the individual and organization users; reject with 400 if both exist but belong to different organizations; auto-create the missing user (`jwt-user-<id>` / `<id>@jwt.local` for individuals); return a `User` built from the user config; map `TokenExpiredError` and `JsonWebTokenError` to 401 and anything else to a generic 401.

## 14. Disconnect-error test accepts behaviour contrary to its name

- **File and symbol**: `packages/devtools/frigg-cli/__tests__/unit/utils/database-validator.test.js` (it: handles disconnect errors)
- **The shortcut**: The test title/intent says a disconnect error should still report success, but the implementation returns connected:false on any exception and the test was changed to accept that.
- **Why it matters**: The test name and the asserted behaviour disagree, so the contract for a failing disconnect is undefined.
- **Suggested fix**: Decide the intended contract for a failing disconnect after a successful connection test; align implementation and test name.

## 15. Azure, GCP and interactive generator tests are empty skips

- **File and symbol**: `packages/devtools/frigg-cli/generate-command/__tests__/generate-command.test.js` (describe.skip(Azure Generators / GCP Generators / Interactive Mode))
- **The shortcut**: Six tests for Azure generators, GCP generators and interactive mode are describe.skip with empty bodies; they were disabled when the suite switched to unmocked generators and never rewritten, so those paths have no coverage.
- **Why it matters**: Six paths have no coverage and the skipped placeholders suggest coverage that does not exist.
- **Suggested fix**: Rewrite the Azure ARM/Terraform, GCP Deployment Manager/Terraform and interactive-prompt tests against real generator output (same pattern as the CloudFormation/Terraform tests) and remove describe.skip, or delete the placeholders.

## 16. Repository selection auto-picks the first repository

- **File and symbol**: `packages/devtools/frigg-cli/utils/repo-detection.js` (promptRepositorySelection)
- **The shortcut**: When several Frigg repositories are discovered the function prints the list and then auto-selects the first one; there is no interactive selection.
- **Why it matters**: With several Frigg repositories the user is shown a list but cannot choose, so commands may run against the wrong repository.
- **Suggested fix**: Prompt with @inquirer/prompts select (already used by the doctor command) and return the chosen repository; keep the auto-select only for non-TTY runs.

## 17. Placeholder test for reusing stack resources

- **File and symbol**: `packages/devtools/infrastructure/__tests__/template-generation.test.js` (describe(Ownership-Based Decisions) > it(should use existing stack resources when discovered))
- **The shortcut**: The test body is a placeholder `expect(true).toBe(true)`; it asserts nothing about stack-resource reuse because it would need discovery data.
- **Why it matters**: expect(true).toBe(true) reports a pass for behaviour that is not tested.
- **Suggested fix**: Feed composeServerlessDefinition a mocked discovery result containing stack-managed resources and assert they are kept with STACK ownership, or delete the placeholder test.

## 18. MasterUsername classified MUTABLE although it cannot be changed

- **File and symbol**: `packages/devtools/infrastructure/domains/health/domain/services/property-mutability-config.js` (PROPERTY_MUTABILITY_CONFIG['AWS::RDS::DBCluster'].MasterUsername); `packages/devtools/infrastructure/domains/health/domain/services/property-mutability-config.js` (PROPERTY_MUTABILITY_CONFIG['AWS::RDS::DBInstance'].MasterUsername)
- **The shortcut**: MasterUsername is classified PropertyMutability.MUTABLE even though the comment admits it cannot actually be changed in place, so drift reconciliation may attempt an update that cannot succeed.
- **Why it matters**: Drift reconciliation may attempt an update that cannot succeed on RDS instances and clusters.
- **Suggested fix**: Verify the AWS "Update requires" behaviour for MasterUsername on this resource type and classify it IMMUTABLE (or CONDITIONAL) accordingly, with a test.

## 19. Orphan relationship analysis spec skipped (feature never built)

- **File and symbol**: `packages/devtools/infrastructure/domains/health/infrastructure/adapters/__tests__/orphan-detection-relationship-analysis.test.js` (describe.skip('Orphan Detection with Relationship Analysis (TDD)'))
- **The shortcut**: The whole suite is skipped: it is a red-phase TDD spec for AWSResourceDetector.findOrphanedResourcesWithRelationships(), _extractReferencedResourceIds() and analyzeOrphanSummary(), none of which exist.
- **Why it matters**: A whole red-phase suite is skipped and the feature it specifies does not exist, so orphan detection may misreport resources that are referenced elsewhere.
- **Suggested fix**: Implement the relationship analysis described in domains/health/docs/ORPHAN-DETECTION-ANALYSIS.md and un-skip the suite, or delete the spec. Tracked in https://github.com/friggframework/frigg/issues/709

## 20. Resource-mode reconciliation is a simplified, VPC-only mock

- **File and symbol**: `packages/devtools/infrastructure/domains/health/infrastructure/adapters/aws-property-reconciler.js` (AWSPropertyReconciler._reconcileViaResource / direct resource update); `packages/devtools/infrastructure/domains/health/infrastructure/adapters/aws-property-reconciler.js` (AWSPropertyReconciler._reconcileViaResource)
- **The shortcut**: Direct resource updates are implemented only for AWS::EC2::VPC; other resource types are rejected. Also: Simplified resource-mode path: only EnableDns* VPC properties are handled and the ModifyVpcAttribute call is issued against the hard-coded VpcId 'vpc-placeholder' instead of the real resource.
- **Why it matters**: Direct resource updates only support VPC attributes and one path calls ModifyVpcAttribute against a placeholder VPC id, so it cannot work against a real resource.
- **Suggested fix**: Add per-resource-type updaters or document resource mode as VPC/Lambda-only in the strategy returned to callers. Also: Resolve the physical resource ID and resource type and dispatch to the real updater (_updateVpcProperty), or delete this path.

## 21. Lambda reconciliation handles only VpcConfig

- **File and symbol**: `packages/devtools/infrastructure/domains/health/infrastructure/adapters/aws-property-reconciler.js` (AWSPropertyReconciler._updateLambdaFunction)
- **The shortcut**: Lambda resource-mode reconciliation only applies VpcConfig changes; every other property mismatch is returned as unsupported.
- **Why it matters**: Other mutable Lambda property drift is reported unsupported instead of reconciled.
- **Suggested fix**: Map further mutable Lambda properties onto UpdateFunctionConfiguration, or surface the limitation in the reconciliation strategy.

## 22. Route-table association logical IDs for existing stacks unresolved (#714)

- **File and symbol**: `packages/devtools/infrastructure/domains/networking/vpc-builder.test.js` (it.skip('should add UpdateReplacePolicy to force association recreation on updates')); `packages/devtools/infrastructure/domains/networking/vpc-builder.test.js` (test 'should use OLD logical IDs for backwards compatibility (FriggNATRoute, VPCEndpointS3 pattern)')
- **The shortcut**: The test is skipped (it.skip) because source and test disagree on which subnet route-table association logical IDs an existing stack should keep; the source always emits the new IDs, which may hit Resource.AlreadyAssociated on upgrade. Also: The old-naming production-stack test deliberately omits assertions on subnet route-table association IDs because the expected behaviour is unresolved (#714).
- **Why it matters**: Always emitting the new IDs may hit Resource.AlreadyAssociated on upgrade of existing stacks, and the covering test is skipped.
- **Suggested fix**: Resolve https://github.com/friggframework/frigg/issues/714: decide whether existing stacks keep FriggSubnetNRouteAssociation or migrate to FriggPrivateSubnetNRouteTableAssociation, implement it in createNatGatewayRouting, then un-skip or rewrite the test. Also: Once #714 is decided, add assertions for the association logical IDs to this test.

## 23. Flat discovery structure kept as a temporary shim

- **File and symbol**: `packages/devtools/infrastructure/domains/shared/cloudformation-discovery-v2.js` (CloudFormationDiscovery.discoverFromStack)
- **The shortcut**: A flat discovery structure is kept alongside the structured one as a 'temporary' backwards-compat shim.
- **Why it matters**: A shim marked temporary tends to become permanent and keeps two result shapes alive.
- **Suggested fix**: Migrate remaining consumers to the `_structured` result and remove the flat properties.

## 24. Management UI connection test is simulated

- **File and symbol**: `packages/devtools/management-ui/server/api/connections.js` (router.post('/:id/test'))
- **The shortcut**: The connection test endpoint does not call the integration: auth, API connectivity, permissions and sample-data checks are each a setTimeout delay that always reports success.
- **Why it matters**: The endpoint reports auth, API, permission and data checks as passing without calling anything, so users get a false healthy signal.
- **Suggested fix**: Run the real checks through the integration's API module (testAuthRequest etc.) or remove the endpoint/label the results as simulated.

## 25. Management UI entity sync is simulated

- **File and symbol**: `packages/devtools/management-ui/server/api/connections.js` (router.post('/:id/sync'))
- **The shortcut**: Entity sync is faked: the sync result is built from Math.random() counts and durations, no entities are synced.
- **Why it matters**: The endpoint returns random counts and durations, so users see sync results that did not happen.
- **Suggested fix**: Implement the sync against the integration, or return 501 until it exists.

## 26. Management UI OAuth callback stores random tokens

- **File and symbol**: `packages/devtools/management-ui/server/api/connections.js` (router.get('/oauth/callback'))
- **The shortcut**: The OAuth callback never exchanges the authorization code: it marks the session completed and stores random bytes as access and refresh tokens.
- **Why it matters**: The callback marks the session completed and stores random bytes as tokens, so an apparently successful connection is unusable.
- **Suggested fix**: Exchange the code at the provider token endpoint (with the stored PKCE verifier) and store the real tokens; fail the session on error.

## 27. Management UI connection health uses random API call stats

- **File and symbol**: `packages/devtools/management-ui/server/api/connections.js` (router.get('/:id/health'))
- **The shortcut**: Connection health reports API call statistics generated with Math.random() rather than from real logs.
- **Why it matters**: Health numbers are fabricated rather than measured.
- **Suggested fix**: Derive the counts from recorded request logs/metrics, or omit the apiCalls block until that data exists.

## 28. Integration configure endpoint writes an ad-hoc config file

- **File and symbol**: `packages/devtools/management-ui/server/api/integrations.js` (router.post(/:integrationName/configure))
- **The shortcut**: The configure endpoint does not apply integration configuration to the running app; it only writes the posted config to a JSON file under ../../../backend/config.
- **Why it matters**: The configuration is not applied to the running app, so the UI can report a change that has no effect.
- **Suggested fix**: Persist integration configuration through the framework (integration config use case / Management API) instead of an ad-hoc config file, or document the file as the supported mechanism.

## 29. Project restart calls its own start endpoint over HTTP

- **File and symbol**: `packages/devtools/management-ui/server/api/project.js` (router.post('/restart'))
- **The shortcut**: The restart route starts the project again by sending an HTTP POST to its own /api/project/start endpoint on localhost (port from process.env.PORT, default 3001) instead of calling shared start logic; it also sleeps a fixed 1 s first.
- **Why it matters**: Fragile (depends on PORT and a fixed 1 s sleep) and duplicates start logic through the network.
- **Suggested fix**: Extract the body of the /start handler into a startProject() function and call it from both routes.

## 30. Management UI sessions are an in-memory development-only store

- **File and symbol**: `packages/devtools/management-ui/server/api/users/sessions.js` (sessions / sessionsByUser (module scope))
- **The shortcut**: Sessions are kept in two module-level Maps: they are lost on restart, not shared between processes, and the session tokens sit in memory unhashed. The comment says the store is for development only, but nothing enforces that.
- **Why it matters**: Sessions vanish on restart and tokens sit unhashed in memory, and nothing prevents use outside development.
- **Suggested fix**: Put the store behind an interface with a persistent implementation, or refuse to mount the router when NODE_ENV is production.

## 31. Process metrics report the manager's memory, not the child's

- **File and symbol**: `packages/devtools/management-ui/server/processManager.js` (FriggProcessManager.getMetrics)
- **The shortcut**: getMetrics reports process.memoryUsage() of the management server itself under memoryUsage, not the memory of the spawned Frigg (serverless offline) child process.
- **Why it matters**: The memoryUsage field is misleading for anyone monitoring the Frigg child process.
- **Suggested fix**: Measure the child by pid (for example with pidusage) or rename/remove the field so it is not read as the child's memory.

## 32. Historical metrics return only the latest metrics

- **File and symbol**: `packages/devtools/management-ui/server/services/aws-monitor.js` (AWSMonitoringService.getHistoricalMetrics)
- **The shortcut**: Historical metrics are not implemented; the method just returns the latest metrics.
- **Why it matters**: The endpoint name promises history that is not provided.
- **Suggested fix**: Back historical metrics with a time-series source (CloudWatch GetMetricData over the requested range) or remove the endpoint.

## 33. Template engine code generators are placeholders

- **File and symbol**: `packages/devtools/management-ui/server/services/template-engine.js` (TemplateEngine.generateIntegrationCode and the other generate* methods)
- **The shortcut**: Every generate* method of TemplateEngine (integration code, test code, package.json, README, router, service, OpenAPI spec, scaffold files, env example, serverless.yml, Dockerfile, docker-compose, CI config) is a placeholder that returns a one-line stub string or a minimal JSON object, so generateIntegration / generateAPIEndpoints / generateProjectScaffold write near-empty files.
- **Why it matters**: Generation endpoints write near-empty files while appearing to scaffold projects and integrations.
- **Suggested fix**: Implement the generators with real Handlebars templates (reuse the frigg-cli template patterns), or remove the code-generation endpoints from the management UI until they exist.

## 34. Workflow testConnection is randomized

- **File and symbol**: `packages/devtools/management-ui/src/workflows/phase2-integration-workflows.js` (Phase2IntegrationWorkflows.testConnection)
- **The shortcut**: testConnection waits a random delay and returns healthy with ~90% probability (Math.random() > 0.1) instead of testing the connection.
- **Why it matters**: About 10% of runs fail at random and the result does not reflect the real connection.
- **Suggested fix**: Call the management API connection test endpoint and return its real result.

## 35. Workflow persistence methods store nothing

- **File and symbol**: `packages/devtools/management-ui/src/workflows/phase2-integration-workflows.js` (Phase2IntegrationWorkflows.storeTestUser / storeConnection / saveIntegrationConfig / updateEnvironmentFile)
- **The shortcut**: The persistence methods are placeholders that return their argument without storing anything (no database, config file or .env write).
- **Why it matters**: Steps that claim to save test users, connections, config and .env updates do nothing.
- **Suggested fix**: Implement persistence through the management-ui server API, or remove the workflow steps that claim to save.

## 36. Project analysis returns mock data

- **File and symbol**: `packages/devtools/management-ui/src/workflows/phase2-integration-workflows.js` (Phase2IntegrationWorkflows.analyzeExistingProject)
- **The shortcut**: Project analysis returns hard-coded mock data (version 0.1.0, slack/hubspot, NODE_ENV) and never inspects the project at projectPath.
- **Why it matters**: The analysis never inspects the project, so decisions based on it are wrong.
- **Suggested fix**: Read the project's package.json, integrations and .env to produce the analysis.

## 37. backupProject does not copy files

- **File and symbol**: `packages/devtools/management-ui/src/workflows/phase2-integration-workflows.js` (Phase2IntegrationWorkflows.backupProject)
- **The shortcut**: backupProject returns a backup path and timestamp without copying any files, so the later rollback has nothing to restore.
- **Why it matters**: A later rollback has nothing to restore, so the safety net is absent.
- **Suggested fix**: Copy the project directory to the backup path (and make rollbackProject restore from it).

