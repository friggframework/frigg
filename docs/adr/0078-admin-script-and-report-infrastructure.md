# ADR-0078: Admin script and report infrastructure

**Status**: Accepted (recorded from code comments)
**Date**: 2026-12-01

## Context

AdminScriptBuilder generates queues, IAM statements and scheduler wiring for admin scripts and reports. The reasoning for each grant and for router-scoped environment was held in comments.

These comments were removed from the source during a comment cleanup and moved here unchanged in substance, so the reasoning is preserved outside the code. No rationale has been added beyond what the comments stated.

## Decision

The decisions below are in force as implemented in the files and symbols listed. Each entry gives the behaviour, then the original reasoning.

### Files covered

- `packages/devtools/infrastructure/domains/admin-scripts/admin-script-builder.js`

### AdminScriptBuilder.build

File: `packages/devtools/infrastructure/domains/admin-scripts/admin-script-builder.js`

What the code does: Decides whether to provision the ReportArtifactBucket: only when a report produces non-JSON output.

Recorded rationale (verbatim from the removed comment):

```text
Only non-JSON report output is stored in S3, so provision the bucket
only for that. Built-in reports emit JSON, so they don't trigger it.
```

### AdminScriptBuilder (admin script queue / report queue creation)

File: `packages/devtools/infrastructure/domains/admin-scripts/admin-script-builder.js`

What the code does: Creates the admin-script and report SQS queues and also registers each queue name under result.custom.

Recorded rationale (verbatim from the removed comment):

```text
Registered under custom so the serverless plugin creates it in LocalStack offline
Registered under custom so the serverless plugin creates it in LocalStack offline
```

### AdminScriptBuilder (admin script queue creation)

File: `packages/devtools/infrastructure/domains/admin-scripts/admin-script-builder.js`

What the code does: Pushes an explicit sqs:SendMessage IAM statement for the admin script queue used by the router (async executions) and by scripts (queueScript()/queueScriptBatch() continuations).

Recorded rationale (verbatim from the removed comment):

```text
The router enqueues async executions and scripts enqueue continuations
via queueScript()/queueScriptBatch(). The base role's wildcard does not
cover this queue's name, so grant SendMessage explicitly.
```

### AdminScriptBuilder (report queue creation)

File: `packages/devtools/infrastructure/domains/admin-scripts/admin-script-builder.js`

What the code does: Pushes an explicit sqs:SendMessage IAM statement for the report queue used by the report router for async recorded/snapshot runs.

Recorded rationale (verbatim from the removed comment):

```text
The report router enqueues async recorded/snapshot runs. The base
role's wildcard does not cover this queue's name, so grant
SendMessage explicitly.
```

### AdminScriptBuilder (scheduler configuration)

File: `packages/devtools/infrastructure/domains/admin-scripts/admin-script-builder.js`

What the code does: Builds the executor Lambda ARNs for EventBridge Scheduler targets as constructed Fn::Sub ARN strings rather than Fn::GetAtt references.

Recorded rationale (verbatim from the removed comment):

```text
Constructed ARNs, not Fn::GetAtt: a GetAtt edge to an executor closes a
CloudFormation circular dependency via the shared Lambda execution role.
```

### AdminScriptBuilder (scheduler configuration)

File: `packages/devtools/infrastructure/domains/admin-scripts/admin-script-builder.js`

What the code does: Sets the scheduler environment (SCHEDULER_PROVIDER=aws, role/group/executor references) on the admin-script router function environment only, not on provider-wide environment.

Recorded rationale (verbatim from the removed comment):

```text
Router-scoped, not shared provider env. Two reasons: broadcasting the
resource references to every function creates CloudFormation circular
deps; and SCHEDULER_PROVIDER='aws' is only valid for the admin-scripts
adapter (the routers are its sole consumers) — core's scheduler
factory, used by integration Lambdas, rejects 'aws', so it must not
leak app-wide.
```

### AdminScriptBuilder (scheduler configuration)

File: `packages/devtools/infrastructure/domains/admin-scripts/admin-script-builder.js`

What the code does: Gives the report router the shared scheduler role/group but its own executor target via REPORT_EXECUTOR_LAMBDA_ARN.

Recorded rationale (verbatim from the removed comment):

```text
Report schedules reuse the shared role/group but must target the
report executor, not the script one (REPORT_EXECUTOR_LAMBDA_ARN).
```

### AdminScriptBuilder (scheduler configuration)

File: `packages/devtools/infrastructure/domains/admin-scripts/admin-script-builder.js`

What the code does: Adds IAM statements granting the routers scheduler:* actions on the schedule group and iam:PassRole on the scheduler role.

Recorded rationale (verbatim from the removed comment):

```text
The router manages schedules through the AWS scheduler adapter, so it
needs scheduler:* on this group plus iam:PassRole for the role it hands
to EventBridge. (UpdateSchedule covers the upsert conflict path.)
```

## Consequences

- The reasoning above is the authoritative record for these symbols now that the inline comments are gone. Changes to the listed behaviour should update this ADR.
- The code no longer carries the explanation next to the line, so a reader must follow the file and symbol names here.
