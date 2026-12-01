# ADR-0072: HTTP requester timeouts, retries and single-flight token refresh

**Status**: Accepted (recorded from code comments)
**Date**: 2026-12-01

## Context

The core Requester wraps node-fetch for every API module. Its timeout, retry, 401 and token-refresh behaviour, and its log/telemetry/error-redaction rules, were explained only in code comments.

These comments were removed from the source during a comment cleanup and moved here unchanged in substance, so the reasoning is preserved outside the code. No rationale has been added beyond what the comments stated.

## Decision

The decisions below are in force as implemented in the files and symbols listed. Each entry gives the behaviour, then the original reasoning.

### Files covered

- `packages/core/modules/requester/requester.js`

### sanitizedCause

File: `packages/core/modules/requester/requester.js`

What the code does: Helper that builds a sanitized surrogate of a node-fetch error (plus errno/type) to use as FetchError.cause.

Recorded rationale (verbatim from the removed comment):

```text
A node-fetch error message holds the raw URL, and util.inspect prints the
cause chain, so the FetchError keeps only a sanitized copy.
```

### MAX_HINTED_RETRIES

File: `packages/core/modules/requester/requester.js`

What the code does: Constant capping the number of rate-limit-hinted retries per call at 10.

Recorded rationale (verbatim from the removed comment):

```text
Hinted waits are bounded by time, but a provider that always answers with a
short Retry-After would still keep the request in a long loop.
```

### refreshContext

File: `packages/core/modules/requester/requester.js`

What the code does: Module-level AsyncLocalStorage that marks the async chain holding the refresh slot and the requester that holds it; read by _isInsideRefreshFlow().

Recorded rationale (verbatim from the removed comment):

```text
This context marks the async call chain that holds the refresh slot, and
names the requester that holds it. Token requests re-enter _rawRequest
through this._post. A 401 from inside that chain must fail fast: if it
joins the refresh in flight, it awaits its own promise and hangs. The
identity keeps a second requester used inside the chain out of the check.
AsyncLocalStorage reaches the nested calls without help from the subclasses.
```

### Requester constructor

File: `packages/core/modules/requester/requester.js`

What the code does: Initialises this._inFlightRefresh = null, the slot for the shared refresh promise.

Recorded rationale (verbatim from the removed comment):

```text
Concurrent 401s share one refreshAuth() run. See _refreshAuthOnce().
```

### Requester constructor

File: `packages/core/modules/requester/requester.js`

What the code does: Initialises this._authGeneration = 0, incremented in _adoptOrRefresh() when a refresh succeeds.

Recorded rationale (verbatim from the removed comment):

```text
This counter increases when the tokens change. A stale 401 (the
token changed already) then retries and does not refresh again.
```

### Requester constructor

File: `packages/core/modules/requester/requester.js`

What the code does: Resolves this.requestTimeoutMs from params.requestTimeoutMs, then the class static requestTimeoutMs, then DEFAULT_REQUEST_TIMEOUT_MS, reading params directly instead of through get().

Recorded rationale (verbatim from the removed comment):

```text
Per-attempt HTTP timeout. Without this the framework called fetch()
with no AbortController and no timeout — a silently-hung TCP
connection (server accepts but never responds) blocked the calling
promise forever, cascading into stalled batches, stalled syncs,
and worker-lambda timeouts.

Configuration precedence:
  1. Instance param:   new Requester({ requestTimeoutMs: 30_000 })
  2. Class static:     static requestTimeoutMs = 30_000
  3. Default:          DEFAULT_REQUEST_TIMEOUT_MS (60s)

Pass 0 (or null) to disable the timeout entirely — reserved for
test doubles and documented long-running endpoints.
Intentionally NOT using `get(params, ...)` here — the Frigg
`get` helper throws RequiredPropertyError if the key is missing
and no default is provided, which would collide with the fall-
through to the class-level static override.
```

### Requester constructor

File: `packages/core/modules/requester/requester.js`

What the code does: Sets this.telemetry from params.telemetry or the process singleton getTelemetry().

Recorded rationale (verbatim from the removed comment):

```text
Defaults to the process singleton. Pass an integration's bound
`this.telemetry` to attribute out-of-band requests — setup/OAuth calls
made before an integration context exists aren't rolled up otherwise.
```

### Requester constructor

File: `packages/core/modules/requester/requester.js`

What the code does: Sets this._logger from params?.logger with a null default.

Recorded rationale (verbatim from the removed comment):

```text
Not `get(params, 'logger')`: it throws when the key is missing.
```

### Requester.logger getter

File: `packages/core/modules/requester/requester.js`

What the code does: Getter returning the injected logger or getLogger(`module.<label>`) computed on each read.

Recorded rationale (verbatim from the removed comment):

```text
Resolved per read, so a delegate set after construction names the logger.
```

### Requester._request

File: `packages/core/modules/requester/requester.js`

What the code does: Span attributes for frigg.apimodule.request; url.path is the sanitized URL.

Recorded rationale (verbatim from the removed comment):

```text
Redacted (no query/userinfo) — never emit raw URLs.
```

### Requester._request

File: `packages/core/modules/requester/requester.js`

What the code does: busContext { url: safeUrl } passed to telemetry.count as bus-only context, separate from the metric labels {module, method, status}.

Recorded rationale (verbatim from the removed comment):

```text
Redacted url (unbounded) rides the bus-only context for North Star
derived-from-trace matching — never a metric label.
```

### Requester._rawRequest

File: `packages/core/modules/requester/requester.js`

What the code does: Captures this._authGeneration before dispatch so a later 401 can be compared against the current generation.

Recorded rationale (verbatim from the removed comment):

```text
A 401 that arrives after a concurrent refresh is stale. It is not
proof that the new token failed.
```

### Requester._rawRequest

File: `packages/core/modules/requester/requester.js`

What the code does: Creates a fresh AbortController and setTimeout per attempt when requestTimeoutMs > 0.

Recorded rationale (verbatim from the removed comment):

```text
Per-attempt timeout — fresh AbortController per call so the retry
recursion (with its own backoff sleeps) always gets a clean
signal. Timer is cleared in the finally block regardless of
outcome.
```

### Requester._rawRequest

File: `packages/core/modules/requester/requester.js`

What the code does: clearRequestTimer closure; the timer is cleared only after the body is consumed, or before each recursive retry.

Recorded rationale (verbatim from the removed comment):

```text
Timer must stay active through body consumption. node-fetch v2
resolves the fetch() promise when headers arrive, not when the
body is fully read — so a server that sends headers and then
stalls the body would still hang parsedBody() or
FetchError.create()'s response.text() call. We clear the timer
only after the body is fully consumed (success path) or
deliberately before each recursive retry so the new attempt
starts with its own fresh timer.
```

### Requester._rawRequest

File: `packages/core/modules/requester/requester.js`

What the code does: catch around this.fetch(): ECONNRESET is retried on the backOff ladder, a timeout (AbortError / type aborted) is not retried.

Recorded rationale (verbatim from the removed comment):

```text
AbortController fires AbortError (name) / ETIMEDOUT-shaped
errors (type on node-fetch) when we hit the timeout. No
retry on timeout: a slow endpoint is a downstream problem,
and each retry would wait another `timeoutMs` before giving
up — amplifying the hang into a per-record multi-minute
stall at batch scale.
```

### Requester._rawRequest

File: `packages/core/modules/requester/requester.js`

What the code does: On timeout sets fetchError.isTimeout = true and fetchError.timeoutMs.

Recorded rationale (verbatim from the removed comment):

```text
Flag + machine-readable fields so callers can
distinguish a timeout from a generic network error
without parsing the message.
```

### Requester._rawRequest

File: `packages/core/modules/requester/requester.js`

What the code does: 401 handling: when _isInsideRefreshFlow() is true the request invalidates auth and throws instead of joining the refresh.

Recorded rationale (verbatim from the removed comment):

```text
A 401 from inside the refresh flow means the provider
rejected the credential itself (invalid_client). A new
refresh cannot help. A join would await this same call.
```

### Requester._rawRequest

File: `packages/core/modules/requester/requester.js`

What the code does: 401 handling: when the auth generation changed while the request was in flight, retry with the current token without refreshing.

Recorded rationale (verbatim from the removed comment):

```text
This request did not try the current token. Retry with
it. Do not spend one more provider-side rotation.
```

### Requester._rawRequest

File: `packages/core/modules/requester/requester.js`

What the code does: 401 handling for non-refreshable requesters: up to MAX_AUTH_RETRIES grace retries on the backOff ladder before _invalidateAuth.

Recorded rationale (verbatim from the removed comment):

```text
Up to MAX_AUTH_RETRIES grace retries before invalidating
— a 401 alone isn't proof the credential is bad.
```

### Requester._rawRequest

File: `packages/core/modules/requester/requester.js`

What the code does: 401 handling for refreshable requesters: refreshCount is only incremented and checked by the caller that starts the refresh; others await _refreshAuthOnce().

Recorded rationale (verbatim from the removed comment):

```text
Concurrent 401s share one refresh. Independent refreshes
kill each other, because many providers use single-use
refresh tokens. Only the initiator spends the retry budget.
```

### Requester._rawRequest

File: `packages/core/modules/requester/requester.js`

What the code does: status >= 400 path: FetchError.create reads the response body while the request timer is still armed.

Recorded rationale (verbatim from the removed comment):

```text
If the error wasn't retried, throw. FetchError.create reads
the response body (response.text()) — timer must still be
alive to catch a stalled body stream.
```

### Requester._rawRequest

File: `packages/core/modules/requester/requester.js`

What the code does: Success path resets this.refreshCount and this.authGraceRetryCount to 0.

Recorded rationale (verbatim from the removed comment):

```text
Successful response: reset the per-instance refresh budget so
a later 401 in the same Requester lifetime can attempt refresh
again instead of silently falling through.
```

### Requester._rawRequest

File: `packages/core/modules/requester/requester.js`

What the code does: Success path returns the full response or awaits parsedBody(response) while the request timer is still armed.

Recorded rationale (verbatim from the removed comment):

```text
parsedBody consumes the response body stream. If the server
stalls mid-stream the timer (still armed) aborts it.
```

### Requester._rawRequest

File: `packages/core/modules/requester/requester.js`

What the code does: Outer catch flags aborts during body consumption via _maybeFlagTimeoutDuringBodyRead and wraps fetch-library errors.

Recorded rationale (verbatim from the removed comment):

```text
If the abort fired during body consumption, node-fetch emits
the error as an AbortError on the body stream. Surface the
same isTimeout flag callers use for header-phase timeouts.
```

### Requester._wrapFetchLibraryError

File: `packages/core/modules/requester/requester.js`

What the code does: Wraps node-fetch FetchError/AbortError objects in the framework FetchError with a sanitized cause; framework FetchError instances pass through.

Recorded rationale (verbatim from the removed comment):

```text
node-fetch names its own error class FetchError too, and its message
holds the raw URL. Only our class passes through unwrapped.
```

### Requester._refreshAuthOnce

File: `packages/core/modules/requester/requester.js`

What the code does: Stores this._adoptOrRefresh().finally(() => { this._inFlightRefresh = null }) as the in-flight refresh promise.

Recorded rationale (verbatim from the removed comment):

```text
Keep .finally last. The stored promise must be the promise
that clears the slot. Then the slot is free before a waiter
resumes.
```

## Consequences

- The reasoning above is the authoritative record for these symbols now that the inline comments are gone. Changes to the listed behaviour should update this ADR.
- The code no longer carries the explanation next to the line, so a reader must follow the file and symbol names here.
