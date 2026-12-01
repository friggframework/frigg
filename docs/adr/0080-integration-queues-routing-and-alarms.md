# ADR-0080: Integration function routing, queues, DLQ and API alarms

**Status**: Accepted (recorded from code comments)
**Date**: 2026-12-01

## Context

IntegrationBuilder and the base definition generate routes, queues, the DLQ and the API 5xx alarm. The reasoning, including the failure story behind the queue regression tests, was held in comments.

These comments were removed from the source during a comment cleanup and moved here unchanged in substance, so the reasoning is preserved outside the code. No rationale has been added beyond what the comments stated.

## Decision

The decisions below are in force as implemented in the files and symbols listed. Each entry gives the behaviour, then the original reasoning.

### Files covered

- `packages/devtools/infrastructure/domains/integration/integration-builder.js`
- `packages/devtools/infrastructure/domains/integration/integration-builder.test.js`
- `packages/devtools/infrastructure/domains/shared/utilities/base-definition-factory.js`

### IntegrationBuilder.createFunctionDefinitions

File: `packages/devtools/infrastructure/domains/integration/integration-builder.js`

What the code does: Defines the webhook Lambda (POST /api/{name}-integration/webhooks[/{integrationId}]) before the catch-all {proxy+} HTTP handler function for the same integration.

Recorded rationale (verbatim from the removed comment):

```text
Add webhook handler if enabled (BEFORE catch-all proxy route)
CRITICAL: Webhook routes must be defined before the catch-all {proxy+} route
to ensure proper route matching in AWS API Gateway/HTTP API
```

### IntegrationBuilder.createFunctionDefinitions

File: `packages/devtools/infrastructure/domains/integration/integration-builder.js`

What the code does: Derives the per-extension-binding function name `${integrationName}__${sanitizedBindingKey}`, which is also the handler export key in core integration-defined-routers.

Recorded rationale (verbatim from the removed comment):

```text
Wire contract: core's integration-defined-routers derives the
identical handler key. Keep both in sync.
```

### IntegrationBuilder.createInternalErrorQueue

File: `packages/devtools/infrastructure/domains/integration/integration-builder.js`

What the code does: Sets VisibilityTimeout: 300 on the InternalErrorQueue (DLQ) that the dlqProcessor Lambda (timeout 30s) consumes.

Recorded rationale (verbatim from the removed comment):

```text
5 minutes — must be >= 6x DLQ processor Lambda timeout (30s × 6 = 180s)
```

### IntegrationBuilder.useExternalIntegrationQueue

File: `packages/devtools/infrastructure/domains/integration/integration-builder.js`

What the code does: When an integration queue is externally owned, pushes an IAM statement granting SendMessage/GetQueueUrl/GetQueueAttributes/ChangeMessageVisibility on that queue ARN.

Recorded rationale (verbatim from the removed comment):

```text
The base role grants these only on the queues the stack names, and
the queue worker sends, looks up and defers rate-limited messages
on this queue too (ADR-049).
```

### it(THEORY: MessageRetentionPeriod is too short for delayed messages)

File: `packages/devtools/infrastructure/domains/integration/integration-builder.test.js`

What the code does: Regression test asserting the integration queue MessageRetentionPeriod is greater than 900 seconds; written against an earlier 60-second retention (the builder now sets 345600).

Recorded rationale (verbatim from the removed comment):

```text
============================================================
Theory-proving tests: demonstrate current dangerous config
These tests document the root cause of the Modern Midstay bug
where POST_CREATE_SETUP messages were silently lost.
============================================================
POST_CREATE_SETUP uses DelaySeconds=35.
With MessageRetentionPeriod=60, the message is only visible
for 25 seconds before SQS silently deletes it.
Messages that expire are NOT sent to DLQ — they vanish.
The max SQS DelaySeconds is 900. Retention must comfortably
exceed this to ensure delayed messages are never silently lost.
Current value (60) fails this check.
```

### it(THEORY: maxReceiveCount=1 means zero retries on transient failures)

File: `packages/devtools/infrastructure/domains/integration/integration-builder.test.js`

What the code does: Regression test asserting the integration queue RedrivePolicy.maxReceiveCount is at least 3.

Recorded rationale (verbatim from the removed comment):

```text
A single transient error (network blip, cold start timeout,
rate limit) sends the message straight to DLQ with no retry.
Should allow at least 2 retries (maxReceiveCount >= 3)
```

### it(THEORY: SQS event source should enable ReportBatchItemFailures)

File: `packages/devtools/infrastructure/domains/integration/integration-builder.test.js`

What the code does: Regression test asserting the queue worker SQS event source sets functionResponseType to ReportBatchItemFailures.

Recorded rationale (verbatim from the removed comment):

```text
Without this, Lambda can't tell SQS which specific messages
failed — it's all-or-nothing for the entire invocation.
```

### createBaseDefinition (functions.auth events)

File: `packages/devtools/infrastructure/domains/shared/utilities/base-definition-factory.js`

What the code does: Lists the httpApi path prefixes routed to the core auth/integration router Lambda.

Recorded rationale (verbatim from the removed comment):

```text
Every path prefix the core integration router
(createIntegrationRouter) registers must be routed here;
HTTP API has no implicit catch-all, so an unlisted prefix
404s at the gateway before Express sees it. Guarded by
__tests__/management-api-gateway-routes.test.js.
```

### createBaseDefinition (API 5xx CloudWatch alarm)

File: `packages/devtools/infrastructure/domains/shared/utilities/base-definition-factory.js`

What the code does: Defines the API gateway 5xx CloudWatch alarm using the HTTP API metric name and the ApiId dimension referencing HttpApi.

Recorded rationale (verbatim from the removed comment):

```text
The functions above use `httpApi` events, so osls creates
an HTTP API (API Gateway v2, logical ID HttpApi) with only
the `$default` stage. HTTP APIs publish `5xx`, not the REST
API metric `5XXError`, and the ApiId dimension identifies
this API (a Stage dimension would have to be `$default`).
https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-metrics.html
```

## Consequences

- The reasoning above is the authoritative record for these symbols now that the inline comments are gone. Changes to the listed behaviour should update this ADR.
- The code no longer carries the explanation next to the line, so a reader must follow the file and symbol names here.
