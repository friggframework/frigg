# ADR-051: App Definition Validation and One Source for Its Defaults

**Status**: Proposed  
**Date**: 2026-10-02  
**Deciders**: Sean Matthews

## Amendment log

| Date | Section | Change | Why | PR |
|------|---------|--------|-----|----|
| 2026-12-17 | §3 (name rule), new section "Amendment (2026-12-17): Integration names derive AWS ids" | `Definition.name` is no longer used as an AWS name segment: one core helper derives the queue logical id, env key, function keys and handler paths. Names are letter/digit parts joined by single `-` or `_`; collisions, Frigg queue names and handlers over 128 characters are errors | `meta-leads` passed `frigg validate`, then devtools built the logical id `Meta-leadsQueue` (CloudFormation allows letters and digits only) and the env key `META-LEADS_QUEUE_URL`, while core read `META_LEADS_QUEUE_URL` (integration-builder.js and integration-base.js on origin/next) | frigg#749 |

## Context

A Frigg app is configured by the `Definition` object that the backend's
`index.js` exports. Three programs read it:

- the infrastructure builders in `packages/devtools/infrastructure`
  (through `createFriggInfrastructure`, when `osls` loads `infrastructure.js`
  during `frigg build`, `frigg deploy` and `frigg start`);
- core at runtime, through `loadAppDefinition`
  (`packages/core/handlers/app-definition-loader.js`) and a few direct
  readers (`database/config.js`, the encryption schema registry, the admin
  script bootstrap);
- the CLI (`deploy-command` reads `environment` and `deployment`,
  `ssm-command` reads `ssm.parameters`).

`packages/schemas/schemas/app-definition.schema.json` was meant to describe
that object. It had drifted from all three readers, and nothing noticed,
because only `frigg init` ran the schema, as a warning, against a
hard-coded stand-in object instead of the generated file.

### What was wrong

1. **Integrations.** `integrations.items` was `type: object`. Apps list
   integration *classes* (functions), so every app with an integration
   failed `validateAppDefinition`.
2. **Enums the builders reject.** The schema allowed
   `database.postgres.management: 'existing' | 'create-new'` and
   `vpc.management: 'existing'`; the Aurora builder accepts only
   `discover | managed | use-existing` and the VPC builder only
   `discover | create-new | use-existing`. Those values passed the schema and
   failed the build. `vpc.subnets.management` and
   `vpc.natGateway.management` listed values the builder ignores and left
   out the values it acts on (`create`, `createAndManage`).
3. **Defaults nobody applies.** The schema declared defaults that no code
   applied, and several disagreed with the code:
   `managementMode: managed` (the builders default to `discover`),
   `vpcIsolation: isolated` (the builders disagree among themselves),
   `encryption.fieldLevelEncryptionMethod: aes` (omitting it provisions no
   key at all), `postgres.maxCapacity: 1` (the builder uses 4),
   `user.usePassword: true` and `user.individualUserRequired: true`
   (`loadAppDefinition` passed `user` through unchanged, so a `user` block
   without `individualUserRequired` made `POST /user/login` throw, and an app
   without `user` got `userConfig = null` and a TypeError on every
   authenticated request).
4. **Keys the runtime reads that the schema rejected** (with
   `additionalProperties: false`): the ownership/external configuration of
   VPC, Aurora, KMS and migrations, `usePrismaLambdaLayer`, `scheduler`,
   `aws.discovery`, `telemetry`, `admin`, `adminScripts`, `reports`,
   `deployment`, `lambda.keepNestedNodeModules`, `encryption.disable`,
   `encryption.kmsKeyAlias`/`keyAlias`, `user.strictUserValidation`,
   `database.postgres.engineVersion`, `database.dynamodb`, and more.
5. **Keys the schema described that nothing reads**: `auth.*`,
   `security.*` (CORS and rate limits), `webhooks.*`, `custom.*`,
   `secretsManager`, `label`, `user.fields`, `user.model`,
   `database.uri`, `postgres.selfHeal`, `websockets.routeSelectionExpression`.
   The same is true of `rateLimit` on API module definitions (PR #656).
6. **No validation step.** There was no `frigg validate`, and `frigg build`,
   `frigg deploy` and `frigg start` never validated, so a typo such as
   `encrpytion` silently deployed an app without encryption.

The full key-by-key comparison is in the appendix.

## Decision

### 1. The schema describes what the runtime reads

- Every key a builder, core or the CLI reads is in the schema, with the
  values the code acts on as its `enum`.
- A key nothing reads stays in the schema only so existing definitions keep
  validating, marked `"deprecated": true` and without a `default`.
  `frigg validate` warns that it has no effect.
- An enum value the code ignores (but that does not break the build) stays
  accepted for the same reason, and `frigg validate` warns. An enum value
  that makes the build fail (`postgres.management: 'existing'`) is removed:
  rejecting it at validation is the fix.

### 2. Schema defaults are applied by one loader step, used by core and devtools

We considered two ways to make the schema defaults true: apply them, or
delete them. We apply them, in exactly one place:

- `applyAppDefinitionDefaults(definition)` in `@friggframework/schemas`
  (`packages/schemas/app-definition.js`) walks the schema and fills every
  declared `default` the way Ajv `useDefaults` does: only for properties of
  objects that exist, plus blocks that themselves declare a default
  (`user: {}`). It returns a copy, keeps class references, loads only the
  JSON (no Ajv at Lambda cold start) and is idempotent. It also maps the
  deprecated `user.password` to `user.usePassword` when only the old
  spelling is set.
- core's `loadAppDefinition` and devtools' `createFriggInfrastructure` call
  it on the loaded `Definition`; `frigg validate` calls it before its
  semantic checks. No other code applies schema defaults.
- **Rule:** a schema `default` must equal what the code does when the key is
  absent. Where the code has no single default (`managementMode`,
  `vpcIsolation`, `postgres.enable`, `vpc.selfHeal`,
  `createResourceIfNoneFound`, `logging.level`), the schema has no default and
  the description says what omission does. A contract test enforces the rule
  for the builders (section 5).

Applying rather than deleting keeps one declaration for "what happens when I
leave this out" that documentation, editors and the runtime all read, and it
fixes the `user` block, the one place where the documented defaults were
the intended behaviour and the code's were a bug.

**Behaviour changes** (all in `user`, all through `loadAppDefinition`):

| Definition | Before | After |
|---|---|---|
| no `user` block | `userConfig = null`; every authenticated route and `/user/login` throw a TypeError | individual users, appUserId login, Frigg token and shared-secret auth |
| `user: { usePassword: true }` (no `individualUserRequired`) | `/user/login` throws "must require either …" | username/password login works |
| `user: { password: true }` (old spelling) | `password` ignored, login throws | treated as `usePassword: true` |
| `user: { organizationUserRequired: true }` (no `individualUserRequired`) | login looks up the organization user only | `individualUserRequired` defaults to true, as the x-frigg header path and the `User` model already assumed; `frigg validate` warns and suggests `individualUserRequired: false` for organization-only login |

The schema default of `user.usePassword` changes from `true` to `false`
(what core did with an absent value), so apps that identify users by
appUserId keep working; `authModes.sharedSecret` changes from `false` to
`true` (core accepts the shared secret unless it is `false`).

### 3. Integration classes: a serialised view plus structural checks

JSON Schema cannot type a JavaScript class. `validateAppDefinition` now
validates a view of the definition in which every class in `integrations`,
`adminScripts` and `reports` is replaced by `{ Definition: <its static
Definition> }`; the schema item requires `Definition` to be an object. That
keeps non-class garbage (strings, numbers, a class without a Definition)
failing at the schema level with a JSON pointer, while staying independent of
how a class is built.

The class itself is checked structurally by `frigg validate`, mirroring what
core does with it: the entry is a class, `Definition.name` is a valid AWS
resource name segment and unique (**Amended 2026-12-17 (frigg#749)**: see
"Amendment (2026-12-17): Integration names derive AWS ids" below; the name is
no longer itself an AWS name segment, Frigg derives one per target. See the
Amendment log),
`Definition.modules` is an object, and each
module definition passes the same rules as `Module.validateDefinition`
(`moduleName`, `API`, `requiredAuthMethods` including `getToken` for OAuth2
requesters). A missing `version` is a warning. A module `rateLimit` (top level
or under `config`) is a warning: nothing applies it.

We did not make the item schema permissive (`{}`): a definition listing
`'hubspot'` instead of the class would then pass. We did not validate
`Definition` against `integration-definition.schema.json` in this step: real
Definitions carry functions and module objects that schema cannot describe,
and the structural checks cover what the runtime depends on.

### 4. `frigg validate`, and validation before build, deploy, start and init

```
frigg validate [--stage <stage>] [--json] [--verbose]
```

1. Loads the backend's `index.js` the way build does (the current directory
   when it holds `package.json` and `index.js`, else the nearest
   `backend/` above it that holds a `package.json`, as core's
   `findNearestBackendPackageJson` does, even when it has no `index.js`).
   A load error is reported, not thrown.
2. Validates it against the schema (keys, types, enums) and maps Ajv errors
   to issues with a JSON pointer, a message and a fix hint (closest known key
   for typos, allowed values for enums).
3. Applies the schema defaults and runs the semantic checks the schema cannot
   express: integration classes (section 3); a database is enabled; management
   values versus other settings (`use-existing` without ids, `managed` with
   legacy VPC keys that the VPC builder still applies, `managed` without
   `vpcIsolation`, a private Aurora cluster with Lambdas outside a VPC,
   including `use-existing` under `managementMode` `managed`/`existing`,
   which the Aurora builder ignores);
   encryption (`aes` without `AES_KEY_ID`/`AES_KEY` in `environment`, the KMS
   key fallback, no method on a deployed stage, stages `dev`/`test`/`local`
   that never encrypt; `'none'` is an explicit opt-out and is not warned
   about); a user config with which login works (`authModes.adopterJwt`
   without a `jwtConfig.secret` key is an error, an empty value only a
   warning, since `secret: process.env.JWT_SECRET` is unset wherever build
   and deploy validate before `.env` is loaded); `'ssm'`
   environment entries without `ssm.enable`; deprecated keys. `--stage` adds
   the stage-dependent checks.
4. Prints errors, then warnings; `--json` prints
   `{ valid, source, stage, errors: [...], warnings: [...] }`, each issue
   `{ severity, code, pointer, message, hint }`. Exits 1 when there is an
   error.

`frigg build` and `frigg deploy` run the same validation first and stop on
errors; `--skip-validate` bypasses it and prints a highlighted
"VALIDATION SKIPPED" line. `frigg start` runs it and prints errors as
warnings, so local development is never blocked. `frigg init` validates the
generated `index.js` through the same code path (as warnings, and silently
skipped when the file cannot load before `npm install`).

Validation is not added to the Lambda runtime: a cold start must not fail on
a definition that built and deployed.

### 5. A contract test keeps the schema and the builders in step

`packages/devtools/infrastructure/app-definition-schema-contract.test.js`
composes the infrastructure for a matrix of definitions (minimal, scaffold,
discover, create-new, use-existing, managed isolated/shared, existing,
ownership-based stack/external, admin scripts and reports, DocumentDB) with
AWS discovery mocked, wraps each definition in a proxy that records every
key the builders read, and asserts that:

1. every key a builder reads is in the schema;
2. every schema key is read by a builder, or listed with the code that reads
   it (core, the CLI, discovery), or marked `deprecated`;
3. no builder reads a key marked `deprecated`;
4. applying the schema defaults changes nothing in the composed
   infrastructure (each default is the builders' own);
5. the schema accepts every definition in the matrix.

Run against the old schema it reports more than 50 keys the builders read
and the schema rejected. Keys a builder reads only from its own translated copy
(`translateLegacyConfig` clones the definition) are not recorded, which is why
the matrix also includes ownership-based definitions that skip translation.

## Consequences

### Positive

- An app with integrations validates; a typo, an unknown key or a value the
  builders reject stops `frigg build`/`frigg deploy` with a pointer and a fix
  instead of a CloudFormation failure or a silently different deployment.
- "What happens when I omit X" has one answer, read by the runtime, the
  builders, the validator and editors that use the schema.
- Login works with the user block the schema documents, and without one.
- Drift between the builders and the schema fails a unit test.

### Negative

- `@friggframework/core` depends on `@friggframework/schemas` (JSON plus
  Ajv, though the runtime path loads only the JSON).
- An organization-only app that relied on an absent `individualUserRequired`
  must now set it to `false` (`frigg validate` says so).
- `frigg build`/`frigg deploy` can now fail on definitions that used to
  deploy, when the definition contains an unknown key; `--skip-validate` is
  the escape hatch.
- Deprecated keys stay in the schema until a major release removes them.

### Neutral

- The semantic checks encode builder behaviour; when a builder changes, its
  check and the contract test change with it.
- Core keeps reading a few keys directly from the backend module
  (`database/config.js`, the encryption registry); the contract test lists
  them, and none of them has a default that differs from the code.

## Alternatives Considered

- **Delete every default from the schema.** Simpler, but leaves the `user`
  bug in place, loses the single documented answer to "what does omission
  do", and invites the defaults to creep back as code-only fallbacks.
- **Ajv `useDefaults` at runtime.** Same semantics, but compiles the schema
  at every cold start and mutates the app's object; the walker reads only the
  JSON and returns a copy.
- **Validate inside the Lambda runtime and refuse to start.** Turns a
  configuration mistake into an outage of a deployed stage; validation
  belongs before the build.
- **A permissive integrations item (`{}`).** Accepts strings and other
  non-classes; the serialised view keeps those errors at the schema level.
- **TypeScript types for the definition.** Useful later for editors, but most
  Frigg apps are JavaScript and the builders need a runtime check.

## Amendment (2026-10-23): Hosted schemas

This ADR makes the schema the single source of truth for the app definition.
That only holds if every reader means the same file when it names a schema,
so this amendment fixes how Frigg schemas are named, versioned and published.

### Context

- `@friggframework/schemas` used two unversioned `$id` styles:
  `https://friggframework.org/schemas/<name>.json` (the four `api-*`
  schemas) and `https://schemas.friggframework.org/<name>.schema.json` (the
  other six). Neither URL resolved, and `schemas.friggframework.org` does not
  exist.
- The integration-definition work (ADR-063) uses
  `https://friggframework.org/schemas/<name>/v0.1.json` for
  `capability-manifest`, `installation` and `integration-definition`, and the
  API module manifests (`*.capabilities.json`) already reference
  `https://friggframework.org/schemas/capability-manifest/v0.1.json` in
  `$schema`. That URL returned 404, so editors could not use it.
- ADR-063 itself shows a third host:
  `https://schemas.friggframework.org/integration-document/v0.1.json`.
- Nothing in the runtime fetches a schema URL: the package reads its files and
  registers them with `ajv.addSchema`.

### Decision

1. **One URL pattern.** Every Frigg JSON Schema has the `$id`

   ```
   https://friggframework.org/schemas/<name>/v<major>.<minor>.json
   ```

   `<name>` is lower-case kebab-case and names one document family; the
   `$id` is exactly the URL the file is served from. There is no other host
   (`schemas.friggframework.org` is not used) and no unversioned alias on the
   website. A name is used by one family only: `integration-definition` is the
   schema of an integration class's static `Definition` (this package); the
   declarative document of ADR-063 is `integration-document`.

2. **Versions are immutable.** Once a stable (non-prerelease) release of the
   package that owns a schema ships a version, the file at that URL never
   changes. A backward-compatible change (a new optional key, a new enum value)
   is a new minor version; a breaking change (a removed key, a narrowed type, a
   new required key) is a new major version. Until a stable release ships it,
   a version is a draft and may still change in prereleases.
   `0.x` versions mark schemas that are still experimental; `1.0` and later
   mark supported contracts.

   The ten schemas in `@friggframework/schemas` start at **v1.0**. They have
   shipped in every 2.0 prerelease, `frigg validate`, `frigg build` and
   `frigg deploy` enforce `app-definition`, and the `api-*` schemas describe
   the management API that 2.0 ships, so they are supported contracts, not
   experiments. v1.0 is frozen when 2.0.1 ships, including the changes this
   ADR makes to `app-definition`. The ADR-063 schemas stay at v0.1 until that
   work is stable.

3. **Hosting.** friggframework.org is published by Netlify from `website/`.
   The schema files are copied, byte for byte, to
   `website/schemas/<name>/v<x.y>.json` by
   `packages/schemas/scripts/sync-hosted-schemas.js`, which reads each
   schema's `$id` to choose the path. The copies are committed, not generated
   during the Netlify build, because:
   - the site's Netlify base directory is `website/`, which builds only when
     `website/` changes; committed copies make a schema change a website
     change, with no build command or ignore rule to maintain;
   - an old version stays in `website/schemas/` after its schema moves on, so
     every published URL keeps resolving; a build-time copy of the current
     files would drop it;
   - the published bytes are reviewed in the pull request that changes them.

   A unit test in `@friggframework/schemas` fails when a copy is missing or
   differs from its source, or when a file in `website/schemas/` does not sit
   at the path its `$id` names. `website/_headers` serves `/schemas/*` with
   `Content-Type: application/schema+json` and
   `Access-Control-Allow-Origin: *`, so editors and browser tools can fetch
   them.

4. **Validation stays offline.** The `$id` is a name, not a location the
   runtime reads. `frigg validate`, `frigg build`, the CLI and the Lambda
   runtime resolve every `$id` (and every `$ref` between schemas) from the
   installed package, never from the network, and never configure Ajv's
   `loadSchema`. A test loads the package with `http`, `https` and `fetch`
   stubbed to throw and resolves every `$id` and alias. Validation therefore
   works without network access and cannot change behaviour when the website
   changes.

5. **`$schema` in manifests and documents.** JSON files that Frigg reads
   (API module `*.capabilities.json`, integration documents) put the schema
   URL in `$schema`, e.g.
   `"$schema": "https://friggframework.org/schemas/capability-manifest/v0.1.json"`.
   Editors use it for completion and inline validation. Frigg's validators
   use it only to check the version: a URL off the pattern, or a version the
   installed package does not have, is a validation error that names the
   installed versions. They validate against the installed file, never the
   fetched one. A package keeps the previous major version of a schema during
   that major's deprecation window, so documents that declare it keep
   validating.

6. **Migration of the old ids.** The ten schemas in `@friggframework/schemas`
   move to `https://friggframework.org/schemas/<name>/v1.0.json`. Lookups by
   name (`validate('app-definition', ...)`) are unchanged; `getSchema` and
   `validate` also accept the `$id`. Code may have passed an old id to
   `validate`, `getSchema` or the exported Ajv instance, so the package
   registers each old id as an alias of the new schema for one release
   (2.0.1) and removes the aliases in the next. The old URLs never resolved
   over HTTP, so the website does not redirect them.

### Consequences

- The capability-manifest URL that the API module manifests already use
  resolves once the ADR-063 schemas land on `next` and are synced; the sync
  script already reads their directory, so the hosted-copy test fails until
  they are published.
- Changing a schema now means also running `npm run sync:hosted` and, after a
  stable release, bumping its version; reviewers see both in the diff.
- `website/schemas/` grows with every version; the files are small.

## Related

- [ADR-027](./027-ssm-parameter-offload-and-env-scoping.md) (`environment: 'ssm'`, `ssm.*`)
- [ADR-048](./048-structured-logging.md) (`logging.*`)
- [ADR-011](./011-integration-telemetry-and-usage-tracking.md) (`telemetry.*`)
- [ADR-005](./005-admin-script-runner.md), [ADR-010](./010-reporting-as-admin-operation.md) (`admin`, `adminScripts`, `reports`)
- ADR-063, PR #692 (integration documents and capability manifests; the schemas the hosted-schema amendment also covers)
- PR #639 (`database.postgres.management: 'external'` and the `frigg init`
  backend template), PR #663 (`fieldLevelEncryptionMethod: 'none'`),
  PR #656 (module `rateLimit`)

## Appendix: schema versus runtime

| Key | Runtime (file) | Schema before | Schema now |
|---|---|---|---|
| `integrations[]` | classes (`integration-builder.js`, core loader) | `type: object` (rejects classes) | serialised view `{ Definition }` + structural checks |
| `managementMode` | `managed`, `existing`, else discover; default discover (`vpc-builder.js`, `aurora-builder.js`, `kms-builder.js`, `migration-builder.js`) | `managed\|discover\|custom`, default `managed` | `managed\|discover\|existing\|custom` (custom = discover, warns), no default |
| `vpcIsolation` | `\|\| 'shared'` in translation, undefined = isolated in discovery conversion | default `isolated` | no default; validate warns under `managed` |
| `vpc.management` | `discover\|create-new\|use-existing` (`vpc-builder.js` validate) | `discover\|create-new\|existing`, default discover | builder values, no default |
| `vpc.subnets.management` | acts on `create`, `use-existing` | `discover\|create-new\|existing` | adds `create`, `use-existing`; old values warn (no effect) |
| `vpc.natGateway.management` | acts on `createAndManage` only | `discover\|create-new\|existing` | adds `createAndManage`; old values warn |
| `vpc.selfHeal` | translated only when set; `config.selfHeal !== false` | default `false` | no default |
| `vpc.shareAcrossStages`, `vpc.ownership.*`, `vpc.external.*`, `vpc.config.*` | read by `vpc-builder.js`, `vpc-resolver.js` | missing | added |
| `database.postgres.management` | `discover\|managed\|use-existing\|external` (`aurora-builder.js`; `external` skips the builder in every mode) | `discover\|create-new\|existing` | builder values, no default |
| `database.postgres.enable` | Aurora `=== true`; migrations and Prisma layer `!== false` | default `false` | no default (omission documented) |
| `database.postgres.maxCapacity` | default 4 | default 1 | default 4 |
| `database.postgres.engineVersion`, `.ownership.*`, `.external.*`, `.clusterId`, `.instanceId` | `aurora-builder.js`, `aurora-resolver.js`, discovery | missing | added |
| `database.postgres.selfHeal`, `database.uri`, `database.mongoDB.uri` | not read | described | deprecated |
| `database.dynamodb.enable` | `vpc-resolver.js` (DynamoDB endpoint) | missing | added |
| `encryption.fieldLevelEncryptionMethod` | only `=== 'kms'` acts; omitted = no key; core reads env, not this key | `kms\|aes`, default `aes` | `kms\|aes\|none` (`none`: explicit opt-out, PR #663), no default; description says what omission does |
| `encryption.createResourceIfNoneFound` | undefined ≠ false (env-var fallback) | default `false` | no default |
| `encryption.ownership.key`, `.kmsKeyAlias`, `.keyAlias`, `.disable` | `kms-builder.js`, `kms-resolver.js`, discovery, encryption registry | missing | added |
| `user.*` defaults | not applied (`userConfig` passed through, `null` when absent) | declared | applied by the loader; `usePassword` default `false`, `authModes.sharedSecret` default `true` (code behaviour) |
| `user.password` | not read | deprecated alias, default `true` | alias applied by the loader, no default |
| `user.strictUserValidation` | `get-user-from-x-frigg-headers.js` | missing | added |
| `user.fields`, `user.model`, `auth.*`, `security.*`, `webhooks.*`, `custom.*`, `secretsManager`, `label`, `websockets.routeSelectionExpression` | not read | described, with defaults | deprecated, no defaults |
| `logging.level` | sets Lambda log config only when present | default `info` | no default |
| `logging.format` | not read (always JSON) | default `json` | no default |
| `usePrismaLambdaLayer`, `lambda.keepNestedNodeModules`, `scheduler.enable`, `aws.discovery.*`, `migration.ownership.*` | builders | missing | added |
| `telemetry.*`, `admin.*`, `adminScripts`, `reports`, `deployment.*`, `stage`, `region` | core, admin-scripts, CLI, KMS alias | missing | added (`region` deprecated: the region comes from `AWS_REGION`) |
| API module `rateLimit` | not read (`requester.js` has fixed back-off) | described in `api-module-definition` | `frigg validate` warns when set |

## Amendment (2026-12-17): Integration names derive AWS ids

### Context

`Definition.name` is the one canonical integration type: clients send it as
`config.type`, it is stored on the row, and core finds the class by it. The
rule in section 3 ("a valid AWS resource name segment") let `meta-leads`
pass, but devtools then built `Meta-leadsQueue` (CloudFormation logical ids
allow only letters and digits) and wrote `META-LEADS_QUEUE_URL` (Lambda env
keys allow no `-`), while core read `META_LEADS_QUEUE_URL`. So a hyphenated
name passed `frigg validate` and failed at deploy, or deployed a queue that
core could not find. Each builder (integration, resolver, scheduler) and
core's `queueWebhook` derived the ids on its own.

### Decision

1. **One helper derives every id**:
   `packages/core/integrations/utils/integration-resource-names.js`. Core
   (`queueWebhook`, the router and webhook handler exports) and devtools (the
   integration builder, the queue resolver, the scheduler role, the scoped
   function environments) all call it.
   - Queue logical id: split the name on `-` and `_`, upper-case the first
     character of each part, join, add `Queue` (`meta-leads` →
     `MetaLeadsQueue`). A name with no separator keeps the id it always had
     (`zohoCRM` → `ZohoCRMQueue`), so deployed stacks see no change.
   - Queue URL env key: upper-case, `-` → `_`, add `_QUEUE_URL`
     (`META_LEADS_QUEUE_URL`), the key core already read. Integrations read
     it with `IntegrationBase#getQueueUrl()` (key: `getQueueUrlEnvKey()`),
     which `queueWebhook` also uses, so no app builds the key by hand.
   - Function keys, handler exports and HTTP paths keep the name as written
     (`meta-leadsQueueWorker`, `/api/meta-leads-integration`).
2. **Name rule**: letters and digits, with single `-` or `_` between parts,
   starting with a letter (`^[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*$`).
   `meta-`, `a--b` and `a-_b` are refused. The same rule is in
   `integration-definition.schema.json`.
3. **Collisions are errors**, in `frigg validate` and again in
   `IntegrationBuilder.validate` (which `--skip-validate` and direct calls to
   the infrastructure composer do not skip): two integrations, or an
   integration and a Frigg queue (`InternalErrorQueue`, `AdminScriptQueue`,
   `ReportQueue`, `DbMigrationQueue` and their env keys), or an integration
   and a Frigg function (`auth`, `user`, `health`, `prisma`, the admin script,
   report, migration, websocket and DLQ functions), that derive the same
   queue logical id, queue URL env key or function key. An integration named
   `auth` would otherwise replace the auth router when the function
   definitions merge. As a last guard, the builder orchestrator and the
   composer also throw when a function key is defined twice, so a bypassed
   validation cannot replace a function either. This is a behaviour
   change: `metaLeads` and `metaleads` deployed before with two queues that
   shared one env key; the build now stops. The Frigg queue names are
   reserved whether or not admin scripts or reports are on, so an
   integration named `report` or `adminScript` that deploys today now fails
   validation; rename it.
4. **Handler length**: a name that makes a Lambda handler string longer than
   128 characters is an error (the webhook handler reaches it at 26
   characters).

### Not changed

The advertised option type (`IntegrationBase.getOptionDetails()` uses the
first module's name) still differs from `Definition.name` when the first
module's name differs. Making it `Definition.name` is left to the Management
API v2 work (#671), with the v1 consumers in mind.

