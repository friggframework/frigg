# API Module Definition

This document describes the API module definition structure used by the Frigg Framework. API modules provide the connection layer between Frigg and external APIs.

## Schema Reference

The canonical JSON Schema is at `packages/schemas/schemas/api-module-definition.schema.json`.

## Required Properties

Every API module definition must include these three properties:

| Property | Type | Description |
|----------|------|-------------|
| `moduleName` | string | Unique identifier for the module (pattern: `^[a-zA-Z][a-zA-Z0-9_-]*$`) |
| `getName` | function | Returns the module name |
| `requiredAuthMethods` | object | Authentication method implementations |

## Optional Top-Level Properties

| Property | Type | Description |
|----------|------|-------------|
| `modelName` | string | Entity/credential model name used by the Module runtime (pattern: `^[a-zA-Z][a-zA-Z0-9_]*$`). Distinct from `moduleName`. |
| `API` | class | Requester class for the module |
| `env` | object | Environment variable mapping (snake_case keys) |
| `config` | object | Module configuration metadata |
| `encryption` | object | Module-specific credential field encryption |
| `webhooks` | object | Webhook configuration |
| `manager` | object | Legacy manager configuration |

## Complete Definition Structure

```javascript
const { MyApi } = require('./api');

const Definition = {
    // Required: API class
    API: MyApi,

    // Required: Module identifier
    moduleName: 'my-module',

    // Optional: Model name for entity/credential records
    modelName: 'MyModule',

    // Required: Function returning module name
    getName: () => 'my-module',

    // Required: Authentication methods
    requiredAuthMethods: {
        getToken: async (api, params) => { /* ... */ },
        getEntityDetails: async (api, callbackParams, tokenResponse, userId) => { /* ... */ },
        getCredentialDetails: async (api, userId) => { /* ... */ },
        testAuthRequest: async (api) => { /* ... */ },
        // Optional for API-key / non-OAuth modules:
        getAuthorizationRequirements: () => ({ type: 'apiKey', data: { /* ... */ } }),
        setAuthParams: async (api, params) => { /* apply api key, etc. */ },
        apiPropertiesToPersist: {
            credential: ['access_token', 'refresh_token'],
            entity: ['tenantId']
        }
    },

    // Optional: Environment configuration
    env: {
        client_id: process.env.MY_CLIENT_ID,
        client_secret: process.env.MY_CLIENT_SECRET,
        scope: 'read write',
        redirect_uri: process.env.MY_REDIRECT_URI,
        base_url: process.env.MY_BASE_URL  // Note: snake_case
    },

    // Optional: Module-level encryption for custom credential fields
    encryption: {
        credentialFields: ['api_key', 'webhook_secret']
    }
};

module.exports = { Definition, MyApi };
```

## Required Auth Methods

### getToken

Retrieves and sets authentication tokens. For OAuth2, this typically exchanges an authorization code for tokens:

```javascript
getToken: async (api, params) => {
    const code = params.data?.code;
    return api.getTokenFromCode(code);
}
```

For session-based auth:

```javascript
getToken: async (api, params) => {
    const { email, password } = params.data || {};
    const response = await api.login(email, password);
    return {
        authentication_token: response.token,
        user_id: response.userId
    };
}
```

### getEntityDetails

Retrieves details about the authorized user/organization. Returns identifiers for uniqueness and details for display:

```javascript
getEntityDetails: async (api, callbackParams, tokenResponse, userId) => {
    const userDetails = await api.getUserDetails();

    return {
        identifiers: {
            externalId: userDetails.id,      // Unique ID in external system
            user: userId                      // Frigg user ID
        },
        details: {
            name: userDetails.name,
            email: userDetails.email,
            tenantId: userDetails.tenantId
        }
    };
}
```

### getCredentialDetails

Similar to `getEntityDetails`, but for credential lookup:

```javascript
getCredentialDetails: async (api, userId) => {
    const userDetails = await api.getUserDetails();
    return {
        identifiers: {
            externalId: userDetails.id,
            user: userId
        },
        details: {}
    };
}
```

### testAuthRequest

A simple request to verify authentication is working:

```javascript
testAuthRequest: async (api) => {
    return api.getCurrentUser();  // Any authenticated API call
}
```

### apiPropertiesToPersist

Defines which API properties to save to the database:

```javascript
apiPropertiesToPersist: {
    // Credential: OAuth tokens, API keys, session tokens
    credential: ['access_token', 'refresh_token', 'accessTokenExpire'],

    // Entity: Connection-specific identifiers
    entity: ['tenantId', 'organizationId']
}
```

These properties are:
1. Saved to the database after authentication
2. Passed back to the API class on instantiation
3. Available via `api.propertyName`

### getAuthorizationRequirements

Optional. Returns the authorization requirements for non-OAuth flows (API key, basic, custom forms). Used by `frigg auth test` and the Management API to render credential forms:

```javascript
getAuthorizationRequirements: () => ({
    type: 'apiKey',
    data: {
        jsonSchema: {
            title: 'Service Authentication',
            type: 'object',
            required: ['api_key'],
            properties: {
                api_key: { type: 'string', title: 'API Key' },
            },
        },
        uiSchema: {
            api_key: {
                'ui:widget': 'password',
                'ui:help': 'Generate an API key in the service settings.',
            },
        },
    },
})
```

### setAuthParams

Optional. Applies authorization parameters from the callback/form to the API instance (typically for API-key modules that have no `getToken` OAuth exchange):

```javascript
setAuthParams: async (api, params) => {
    api.setApiKey(params.api_key);
}
```

## Environment Configuration

The `env` object maps environment variables to API configuration. Use **snake_case** for property names:

```javascript
env: {
    // Standard OAuth properties
    client_id: process.env.XERO_CLIENT_ID,
    client_secret: process.env.XERO_CLIENT_SECRET,
    scope: 'openid profile email offline_access',
    redirect_uri: process.env.XERO_REDIRECT_URI,

    // API configuration
    base_url: process.env.XERO_BASE_URL,
    api_key: process.env.XERO_API_KEY
}
```

**Allowed properties:**
- `client_id`, `client_secret` - OAuth credentials
- `scope` - OAuth scopes
- `redirect_uri` - OAuth callback URL
- `api_key` - API key authentication
- `base_url` - Base URL for API requests
- Custom: `UPPER_SNAKE_CASE` pattern (e.g., `CUSTOM_HEADER`)

## Encryption Configuration

Declare which credential fields need encryption beyond the core schema:

```javascript
encryption: {
    credentialFields: ['api_key', 'webhook_secret', 'signing_key']
}
```

**How it works:**
1. Module declares `encryption.credentialFields` array
2. Framework adds `data.` prefix for database storage
3. Fields merge with core encryption schema on startup
4. All credential data transparently encrypted/decrypted

**Core schema (auto-encrypted, no config needed):**
- `access_token`, `refresh_token`, `id_token`
- `username`, `password`
- `domain`

**Common patterns:**

```javascript
// OAuth (no encryption config needed - uses core schema)
apiPropertiesToPersist: {
    credential: ['access_token', 'refresh_token']
}

// API Key
encryption: { credentialFields: ['api_key'] },
apiPropertiesToPersist: { credential: ['api_key'] }

// Custom tokens
encryption: { credentialFields: ['signing_key', 'webhook_secret'] },
apiPropertiesToPersist: { credential: ['signing_key', 'webhook_secret'] }
```

## Rate Limits (`static rateLimit`)

An API module can tell the Requester how its provider limits calls, and how to
read a throttled response. Declare a static `rateLimit` on the API class. Every
key is optional. A module that declares nothing keeps the fixed backoff ladder
for a 429 (1, 3, 10, 30, 60 and 180 s), and reads the time from a 429 with the
default `parsers`: `Retry-After`, the reset headers and the IETF `RateLimit`
headers. The JSON schema still has an older `config.rateLimit: { requests, period }`
that the runtime does not read: only `static rateLimit` on the API class counts.

| Key | Meaning |
|---|---|
| `scope` | The key a limit counts against: `'entity'` (default), `'credential'`, `'app'`, or a synchronous function `(requester) => key` that returns a string or a number. The Requester puts it on `RateLimitError.scopeKey`, which is `undefined` when the requester has no id for the scope or the function returns another type. |
| `minRetryAfterMs` | A wait never shorter than this. Use it when the docs say "wait 60 seconds" and the response says nothing. |
| `parsers` | The header parsers to read, in order: `retryAfter`, `resetHeaders`, `ietf`. Default: all three. A name that is not built in throws a `TypeError` when the API class is constructed. |
| `headerNames` | The provider's own names for the headers that `resetHeaders` reads: `{ remaining, reset, resetAfter, window }`, each a name or a list. They are read before the standard names. See [Provider header names](#provider-header-names). |
| `resetDeltaUnit` | The unit of a delta in the reset headers: `'s'` (default) or `'ms'`. Set `'ms'` when the provider sends `X-RateLimit-Reset: 60000` for one minute. The size of a delta cannot show its unit (60000 s is also a real daily reset), so the parser cannot find it. Epoch values are not changed. Another value throws a `TypeError` when the API class is constructed. |
| `classify` | Recognises a limit that is not a plain 429, or names its reason. See below. |
| `windows`, `maxConcurrency` | The provider's limits. A window named like the `reason` (`{ name: 'burst', perMs: 10000 }`) sets the wait when no header does, unless `minRetryAfterMs` is longer. A window with `limit` and `perMs` is also a token bucket for [pacing](#pacing), and sets the spacing of retry slots and, with `shared: true`, of shared call slots; its optional `burst` (default 1) is how many calls may go at once. `maxConcurrency` describes one provider key: it sets the reduced pacing rate when the shared store fails, and the build reports it. It does not limit the queue worker. To limit the whole queue, for every tenant, the integration sets `Definition.queueWorker.maximumConcurrency` (an integer from 2 to 1000, or `false`), which becomes the SQS event source's `maximumConcurrency`. |
| `pacing` | `false` turns [pacing](#pacing) off for this module. Default: on. |
| `shared` | `true` keeps the pacing state of each scope key in the app database, so parallel workers (Lambda containers) share it. Default: `false` (state in the process only). |
| `sharedCalls` | With `shared: true`: `false` turns the [shared call slots](#pacing) off, `true` uses them also for a window longer than 60 s. Default: on for a window of at most 60 s. |
| `userHints` | Text and links per `reason` for the `RATE_LIMITED` warning that the queue worker writes on the integration, for example `{ daily: { message, links: [{ label, url }] } }`. `message` replaces the default text. Keep both client-safe. |

### Built-in parsers

| Parser | Reads |
|---|---|
| `retryAfter` | `Retry-After`: delta seconds, an HTTP-date or an ISO timestamp |
| `resetHeaders` | `X-RateLimit-Reset-After` (a delta), else `X-RateLimit-Reset`, `RateLimit-Reset` or `X-Rate-Limit-Reset`: epoch milliseconds, epoch seconds or a delta (told apart by size), or a date. A delta is in seconds, or in milliseconds when `resetDeltaUnit` is `'ms'`. `remaining` comes from `X-RateLimit-Remaining`, `RateLimit-Remaining` or `X-Rate-Limit-Remaining` |
| `ietf` | The IETF `RateLimit` field, as `limit=, remaining=, reset=` or as structured items (`"name";r=0;t=12`). In a list, the item with the fewest remaining calls wins, then the longest wait. `RateLimit-Policy` names the policy |

A parser reads the headers from a `Headers` object, a `Map`, an entries array or
a plain object, and matches the names in any case. A time in the past waits
0 ms. A wait that is negative, not a number or longer than 366 days is ignored.
The package exports the parsers as `parseRetryAfter(value, { now })`,
`parseResetHeaders(headers, { now, resetDeltaUnit, headerNames })` and
`parseIetfRateLimit(headers, { now })`.
Each returns a hint or `null`.

### Provider header names

A provider that sends the remaining calls and the reset under its own header
names needs no code: declare the names, and the `resetHeaders` parser reads
them before the standard ones.

```javascript
class Api extends OAuth2Requester {
    static rateLimit = {
        parsers: ['retryAfter', 'resetHeaders'],
        resetDeltaUnit: 'ms',
        headerNames: {
            remaining: 'X-HubSpot-RateLimit-Remaining',
            window: 'X-HubSpot-RateLimit-Interval-Milliseconds',
        },
    };
}
```

| Key | Header |
|---|---|
| `remaining` | The calls left in the window |
| `reset` | When the window resets: a delta, epoch seconds or milliseconds, or a date, as for `X-RateLimit-Reset` |
| `resetAfter` | A delta until the reset, as for `X-RateLimit-Reset-After` |
| `window` | The length of the window, a delta. It gives the wait only when no reset header is sent; for a rolling window it is the longest wait |

A delta is in seconds, or in milliseconds with `resetDeltaUnit: 'ms'`. An
unknown key, or a name that is not a non-empty string, throws a `TypeError`
when the API class is constructed. With pacing, a `remaining` of 0 blocks the
scope key for the wait, before the provider answers 429.

### What `classify` returns

`classify({ status, headers, body })` runs for a 429, and for any other 4xx or
5xx except 401. `body` is the response text parsed as JSON, whatever the media
type, or `undefined` when the text is not JSON (an HTML error page, for
example). It returns `null` when the response is not a limit, or a hint:

| Field | Meaning |
|---|---|
| `reason` | `'burst'`, `'daily'`, `'monthly'`, `'concurrency'` or `'unknown'` |
| `waitMs` or `retryAt` | When to call again. Leave both out to take the time from the parsers, then from the policy. Step 2 of [How the Requester waits](#how-the-requester-waits) says what happens when neither gives one. |
| `policy` | The provider's own name for the limit, for logs and the UI |
| `remaining` | Calls left in the window, when the response says |
| `source` | `'header'`, `'body'` (default) or `'static'` |

A status other than 429 is a limit only when `classify` returns a hint for it.
A result counts only when it has a known `reason`, a finite `waitMs` or a valid
`retryAt`; anything else, `{}` for example, counts as `null`. `classify` must
be synchronous. A `classify` that throws or returns a Promise is logged
(`rate_limit_classify_failed`) and counts as `null`.

**Warning:** make `classify` match only the provider's limit signal (a status
and a limit code in the body or headers). Do not match a status alone. A
`classify` that names a response that is not a limit (a 404, for example) as a
limit with a time makes the Requester call again after each wait. One request
can make up to 10 hinted retries, and then it throws `RateLimitError`, not the
usual `FetchError`. With no time, it throws `RateLimitError` after one call.
Return `null` for each response that you do not know to be a limit.

```javascript
class Api extends OAuth2Requester {
    static rateLimit = {
        scope: 'entity',
        windows: [{ name: 'burst', limit: 100, perMs: 10_000 }],
        parsers: ['retryAfter', 'resetHeaders'],
        classify({ status, body }) {
            if (status !== 429) return null;
            if (body?.policyName === 'DAILY') return { reason: 'daily', waitMs: 3_600_000 };
            return { reason: 'burst', policy: body?.policyName };
        },
        userHints: {
            daily: { links: [{ label: 'API usage limits', url: 'https://example.com/limits' }] },
        },
    };
}
```

```javascript
class Api extends ApiKeyRequester {
    static rateLimit = { minRetryAfterMs: 60_000 };
}
```

### How the Requester waits

1. It looks for a hint in this order: `classify()`, the parsers, the policy
   (the larger of `minRetryAfterMs` and the `perMs` of the window named by the
   reason).
2. With no time, a 429 keeps the fixed ladder: the same calls, the same delays,
   then a plain `FetchError`, as before. A response with another status that
   `classify` recognises but that gets no time throws `RateLimitError` at once,
   after one call, with `retryAt` and `waitMs` `undefined`: the time is unknown,
   and a ladder of seconds cannot outwait a daily limit. A 5xx that `classify`
   does not recognise keeps the 5xx ladder.
3. With a hint, the wait is the largest of the hint, `minRetryAfterMs` and 1 s,
   plus at most 10 % jitter. The Requester sleeps when the wait fits the time
   this request may still sleep, in total, and the time left in the Lambda
   invocation less one request timeout. That reserve is never more than half
   the time left, so a 29 s HTTP invocation with the default 60 s request
   timeout can still sleep 14.5 s. A Requester with no request timeout
   (`requestTimeoutMs: 0`) keeps half the time left, because its next request
   has no time limit. The caller owns the total, not the module:
   10 s in an HTTP handler, 0 in an integration queue worker, and 300 s
   outside an invocation (tests, scripts, `frigg start`). With 0, a queue
   worker never sleeps for a hint. It defers the message, and the worker slot
   is free again. See
   [The invocation deadline](#the-invocation-deadline). A request makes at most
   10 hinted retries. They do not use the retries of the ladder, so a 5xx after
   a hinted wait still gets the whole 5xx ladder.
4. A wait that does not fit throws `RateLimitError`. It extends `FetchError`, so
   `statusCode` stays, and adds `isRateLimited`, `retryAt`, `waitMs`, `reason`,
   `policy`, `source`, `module` and `scopeKey`.

An HTTP route answers an error with `isRateLimited` (a `RateLimitError`, or a
token-endpoint error that copies the field) with 429 and
`{ error: 'Too Many Requests', retryAt }`. It sets `Retry-After` to the seconds
until `retryAt`. When `retryAt` is unknown, it sends no `Retry-After` and no
`retryAt`. The response does not show the provider URL or body.

A Requester built with `backOff: []` never sleeps: a hinted wait throws
`RateLimitError` at once, and a 429 with no hint throws a plain `FetchError`.

The parsers, `Retry-After` among them, read the headers of a 429 and of a
response that `classify` recognises, and of no other response: a 503 with
`Retry-After` keeps the 5xx ladder unless `classify` recognises it. The queue
worker does not halt a `RateLimitError`, even when its status is 403. It puts
the message back to run at `retryAt` (see the Rate-Limit Deferral section of
the [Integration Patterns Guide](/docs/guides/INTEGRATION-PATTERNS.md)). With
no `retryAt`, it puts the message back to run after the probe interval,
`FRIGG_QUEUE_RATE_LIMIT_PROBE_MS` (default 1 hour). For a wait over 15
minutes, an unknown `retryAt` or a cap, it also writes one `RATE_LIMITED`
warning on the integration, with the text and links of `userHints`.

### Pacing

Pacing (ADR-049 section 6) works for every module that declares `static
rateLimit` and has a scope key. It keeps state for each scope key in a pacer
that every Requester in the process shares, so the new Requester of each queue
message sees what the last one learned.

1. **Headers on every response.** After each response, a 2xx too, the pacer
   reads the `ietf` and `resetHeaders` parsers that `parsers` names, with
   the module's `headerNames` (`retryAfter` is not read). When
   `remaining` is 0, it blocks the key until the reset. A 2xx that says calls
   remain ends, in this process, each block that was set before that request
   was sent. A block that a 429 set while a slow request was in flight stays,
   and so does a store block, which this process then ignores until a later
   one comes. The pacer also learns the burst
   quota from `RateLimit-Policy`: `q=10; w=1` is one call per 100 ms. With
   several policies, the one with the shortest window sets the rate. A
   policy item with `q` under 1 or over 1,000,000, a `w` over one day, or a
   value that is not a finite number is ignored. A learned interval is at
   least 1 ms; one longer than 900 s gives no retry spacing.
2. **A check before each call.** When the key is blocked, or a `windows` token
   bucket is empty, the Requester sleeps when the wait fits its pacing budget:
   the larger of the caller's budget and `FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS`
   (default 5 s), within the time left in the invocation. A short sleep costs
   less than a deferral, also in a queue worker. A longer wait throws
   `RateLimitError` without a call, with `preempted: true` and `statusCode`
   429. The `frigg.apimodule.requests` counter shows it with status `paced`.
   A caller that sleeps until a block ends adds a random part of the block
   (up to 1 s, within its budget), so many
   workers do not all call at the reset.
3. **A 429 blocks the key** for the provider's wait (`Retry-After`, the reset
   headers or `classify`; with no time, the `perMs` of the window that the
   reason names), at least 1 s. `minRetryAfterMs` and the jitter delay only
   the message that got the 429, not the other calls on the key.
4. **Maximum block.** No block is longer than `FRIGG_RATE_LIMIT_MAX_BLOCK_MS`
   (default 15 minutes). A longer limit, such as a daily quota, is left to
   the next call: its 429 defers that one message for the provider's time.
5. **Spread retries.** A `RateLimitError` that the pacer made, or that a 429
   gave, gets its own retry slot (`paced: true`). The slots of a key are one
   call apart at the known rate (the `windows` entry with the shortest
   `perMs`, else the learned quota), and each retry lands at a random point
   in its slot. With no known rate, the retry lands at a random point in
   `[retryAt, retryAt + spread]`, where the spread is `max(wait, 1 s)` but
   never more than `FRIGG_QUEUE_DEFERRAL_JITTER_MAX_MS`. A backlog then drains
   at the provider's rate, not all in one second. A retry that can come back
   inside the 900 s SQS delay stays inside it, and slots exist only inside
   it. A retry past the range takes no slot, so it never makes later short
   retries wait. When every slot up to the end of the range is taken, the
   message takes no slot and comes back at a random point before the end of
   the range. A burst backlog never leaves the delay tier.
6. **Shared state.** With `shared: true`, the block and the retry slots live
   in the `RateLimitState` table (collection), one row for each scope key,
   as `{ blockedUntil, nextSlotMs }` (epoch ms). Every worker that calls with
   the same scope key shares the row, for any entity: two entities on one
   credential, or two credentials with one hashed API key (see below), share
   it. A Requester with no entity shares it too. Each write is one atomic
   statement (a PostgreSQL `INSERT ... ON CONFLICT DO UPDATE`, a MongoDB
   `update` or `findAndModify` with `$max`, `$inc` or `$set`, upsert), so
   parallel workers never get the same slot. The table is apart from
   `Entity`: entity reads and `updateEntity` never see it, and field-level
   encryption does not change it. Each row has an `expiresAt` one hour after
   the latest time it holds. PostgreSQL deletes old rows (each process at
   most every 10 minutes); MongoDB and DocumentDB use a TTL index on
   `expiresAt`. The Prisma schema declares the index by name, so `prisma db
   push` keeps it; Prisma cannot set its TTL, so the store creates it (or
   makes the plain index from `db push` a TTL index with `collMod`) on its
   first write in each process. When that fails, for example without the
   index privilege, the store tries again after 10 minutes, and old rows only
   take space until then. The table comes with the core
   migrations (`prisma migrate deploy` on PostgreSQL, `prisma db push` on
   MongoDB). Each process reads the block at most once per
   `FRIGG_RATE_LIMIT_SHARED_CACHE_MS` (default 1 s). A store call that fails,
   or takes more than `FRIGG_RATE_LIMIT_SHARED_TIMEOUT_MS` (default 1 s),
   does not fail the call: the pacer logs
   `frigg.rate_limit.shared_state_failed`, counts
   `frigg.rate_limit.shared_state_failures`, uses its process state for that
   scope key, and tries the store again for that key after 5 s. With call
   slots (item 7) the process state is a smaller share of the window, so
   some calls are deferred unsent until the store answers. Other keys go on
   using the store. A store that cannot be made is tried again after 5 s, for
   all keys.
7. **Shared call slots.** With `shared: true` and a `windows` entry of at
   most 60 s (or a learned `RateLimit-Policy` quota with `w` of at most 60 s), every call takes the
   next call slot of the key, so all workers together stay at the rate, not
   each process. The state is `nextCallMs` in the same `RateLimitState` row,
   apart from the retry slots. The slot
   interval is `perMs / limit` of the shortest window. Admission is GCRA:
   a call goes at `max(now, blockedUntil, nextCallMs - tolerance)`, and
   `nextCallMs` moves one interval on. The tolerance is `(burst - 1)`
   intervals: `windows: [{ limit: 10, perMs: 1_000, burst: 5 }]` lets 5
   calls go at once, then one per 100 ms. `burst` defaults to 1 (strict
   spacing). The call sleeps until its slot when the slot is within
   `FRIGG_RATE_LIMIT_MAX_SLOT_HORIZON_MS` (default 5 s) and the caller's
   pacing budget. Otherwise it takes no slot and is not sent: it throws the
   paced `RateLimitError` (`preempted: true`), and the queue worker defers it
   without a count against `FRIGG_QUEUE_MAX_DEFERRALS`. After the sleep the
   call checks the block of its process again.
   - PostgreSQL takes a slot in one `INSERT ... ON CONFLICT DO UPDATE ...
     RETURNING`. MongoDB and DocumentDB take it with a `findAndModify` that
     `$inc`s `nextCallMs` while the sequence is ahead of now (one command
     under load, so no caller loses its slot to another), and restart a
     stale sequence with a second `findAndModify` (upsert). Only classic
     update operators are used, so DocumentDB accepts them. Both use the
     clock of the process, not of the database.
   - The process takes its local `windows` tokens before the store call, so
     parallel calls in one process cannot both pass the local check while
     they wait for the store. It gives them back when the store has no slot.
   - Known limit: on an idle key, the first slot is "now" as the process saw
     it before the store call. The call goes when the store answers, so it
     sits closer to the next slot by the time the store call took (a few ms;
     on MongoDB about 100 ms when several workers insert the first document
     of a key at once). A token-bucket or fixed-window provider accepts this;
     a strict sliding-log limit can see one call too many in that window.
   - When the store fails, each process paces at `limit / maxConcurrency`
     (`maxConcurrency` defaults to 10) of the shortest window, not at the full
     window, until the store answers again. Calls over that share are
     deferred unsent (`preempted: true`), and an HTTP handler answers 429.
     Run the core migrations before you set `shared: true`: without the
     `RateLimitState` table every key stays at this share, and only the
     `shared_state_failed` log shows why.
   - Call slots are not used for a window longer than 60 s, declared or
     learned (an hourly or daily quota would space calls far apart). `sharedCalls: true` uses them
     for a longer window too, and `sharedCalls: false` turns them off.
   - The counter `frigg.rate_limit.paced` (labels `module`, `outcome`
     `sent` / `slept` / `deferred`, `admission` `shared` / `degraded` /
     `local`) shows the outcome of each paced call.

Without call slots, the `windows` token buckets are in each process. A bucket
holds `burst` tokens (default 1) and refills so that one process never sends
more than `limit` calls in any window of `perMs`. N parallel workers can each
send that much, so the total can be N times the window: use `shared: true`
when several workers call one key. A module whose provider counts a fixed
window, or does not say, should declare a limit a little under the documented
one.

A paced module may also sleep out its first short hinted 429 within
`FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS`, also in a queue worker, so a message
that already made calls is not replayed. A second hinted 429 defers as usual.

`FRIGG_RATE_LIMIT_PACING=off` turns pacing off in the whole app, and
`pacing: false` turns it off for one module. A token request is never paced:
a request inside an OAuth refresh, and any call to the module's token endpoint
(`_isTokenRequest(url)`; for an `OAuth2Requester`, `tokenUri`), for example a
code exchange or a client-credentials or password grant. Its response headers
and its 429 do not block the key. A refused token call would otherwise mark the
credential invalid although nothing was sent. The
package exports `RateLimitPacer`, `getRateLimitPacer()` and
`setRateLimitPacer(pacer)`, for example to give the pacer another store.

#### Scope for a provider that counts per API key

`scope: 'credential'` keys the limit on the id of the Frigg credential row.
When the provider counts per API key and two credential rows can hold the same
key, give a function that returns a one-way id of the key. This keys both the
process state and the shared state on the API key.

```javascript
const { ApiKeyRequester, hashRateLimitScope } = require('@friggframework/core');

class Api extends ApiKeyRequester {
    static rateLimit = {
        scope: (api) => hashRateLimitScope(api.api_key),
        shared: true,
        windows: [{ name: 'burst', limit: 10, perMs: 1_000 }],
    };
}
```

`hashRateLimitScope(value)` returns the first 32 hex characters of an
HMAC-SHA-256 of the value, with a key derived from an app secret:
`FRIGG_RATE_LIMIT_SCOPE_SECRET`, else `AES_KEY`. Without the secret, a stored
or logged id cannot be checked against guessed values. Every function of the
app must see the same secret; a new secret only starts new, empty state. With
neither variable set, it falls back to a plain SHA-256, which is safe only for
high-entropy values such as random API keys: an app that uses KMS encryption
should set `FRIGG_RATE_LIMIT_SCOPE_SECRET`. Never return the raw key from
`scope`: the scope key goes into logs, errors and the `RateLimitState` table.

A scope function decides which tenants share a limit. Return the value that
the provider counts against. A coarse value (a constant, a subdomain that many
tenants share) makes tenants share one row: a 429 for one of them then blocks
all of them, for up to `FRIGG_RATE_LIMIT_MAX_BLOCK_MS`.

#### The queue worker

For a module that declares `static rateLimit`, the queue worker adds full
jitter to a deferral that the Requester did not pace (a module with no
policy keeps its exact `retryAt`): `retryAt` plus a random part of `min(wait, FRIGG_QUEUE_DEFERRAL_JITTER_MAX_MS)`
(default 5 minutes, `0` turns it off). When `retryAt` is in the 900 s SQS
delay range, the jitter keeps it in that range. A deferral with
`preempted: true` sent no call, so it does not count against
`FRIGG_QUEUE_MAX_DEFERRALS`. It counts in `_frigg.pacedDeferrals` (also in
`delivery.pacedDeferrals` of the `RATE_LIMITED` event). After
`FRIGG_QUEUE_MAX_PACED_DEFERRALS` (default 100) of them, each one counts as a
normal deferral. `FRIGG_QUEUE_MAX_DEFERRED_MS` always applies.

### A client that is not the Requester

A module that drives another client (for example jsforce) calls
`classifyRateLimit` around its own calls and throws the error itself:

```javascript
const { classifyRateLimit, RateLimitError } = require('@friggframework/core');

async withLimits(call) {
    try {
        return await call();
    } catch (err) {
        const hint = classifyRateLimit(Api.rateLimit, {
            status: err.statusCode,
            headers: {},
            body: { errorCode: err.errorCode },
        });
        if (!hint) throw err;
        throw new RateLimitError({ hint, module: this.delegate?.name, cause: err });
    }
}
```

`classifyRateLimit(policy, { status, headers, body }, { now, onClassifyError })`
resolves in the order the Requester uses and returns a hint or `null`. A hint is
`{ retryAt, waitMs, reason, source, policy, remaining }`: `retryAt` is a `Date`,
`waitMs` counts from the call, and `policy` and `remaining` are there only when
known. An error that `classify` throws propagates unless you pass
`onClassifyError`.

`new RateLimitError({ hint, waitMs, module, scopeKey, ...fetchErrorArgs })`
takes the `FetchError` arguments (`resource`, `init`, `response`, `cause`,
`responseBody`). It sets `retryAt` to now plus `waitMs`, or to `hint.retryAt`
when `waitMs` is left out. With no `response`, `statusCode` comes from
`cause.statusCode`.

### A limit in a 2xx body

The Requester calls `classify` only for a 4xx or 5xx: a generic retry of a
"throttled 200" could send a POST twice. A provider that answers 200 with a
limit error (a GraphQL `THROTTLED` error, for example) needs the module to
wrap its own call, classify the body and throw:

```javascript
const { classifyRateLimit, RateLimitError } = require('@friggframework/core');

class Api extends OAuth2Requester {
    static rateLimit = {
        classify({ body }) {
            const throttled = body?.errors?.some(
                (error) => error.extensions?.code === 'THROTTLED'
            );
            return throttled ? { reason: 'burst', waitMs: 2_000 } : null;
        },
    };

    async query(document, variables) {
        const url = `${this.baseUrl}/graphql`;
        const response = await this._post({
            url,
            body: { query: document, variables },
            returnFullRes: true,
        });
        const body = await response.json();
        if (!body.errors?.length) return body.data;

        const cause = new Error(body.errors[0].message);
        const hint = classifyRateLimit(Api.rateLimit, {
            status: response.status,
            headers: response.headers,
            body,
        });
        if (!hint) throw cause;
        throw new RateLimitError({ hint, module: this.delegate?.name, cause, resource: url });
    }
}
```

### The invocation deadline

`runInvocationScope` stores two limits for every Lambda invocation: the end of
the invocation, from `context.getRemainingTimeInMillis()`, and the most one
Requester call may sleep in process, in total. `createHandler` takes the second
as the option `maxInProcessWaitMs`.

| Entry point | `maxInProcessWaitMs` |
|---|---|
| HTTP handlers (`createHandler` default) | `10000` |
| Integration queue worker | `0` |
| Outside an invocation (tests, scripts, `frigg start`) | `300000` |

`remainingInvocationMs()` returns the milliseconds left, or `Infinity` outside
an invocation. `runWithInvocationDeadline({ deadlineAt, maxInProcessWaitMs }, fn)`
runs `fn` with either limit or both. `deadlineAt` is in epoch milliseconds. A
nested call can only lower each limit, field by field. A field that is not a
finite number, or a negative `maxInProcessWaitMs`, sets nothing. `0` means never
sleep: every hinted wait throws `RateLimitError`.

## Proactive token refresh (`static refreshBeforeExpiryMs`)

By default an `OAuth2Requester` refreshes the access token only after the
provider answers 401. Each expired token then costs one failed call. A module
can refresh before the request instead:

```javascript
class Api extends OAuth2Requester {
    static refreshBeforeExpiryMs = 5 * 60_000; // refresh 5 minutes before expiry
}
```

- Before each request, the requester refreshes when `accessTokenExpire` is
  within the window or already past. Concurrent requests share one refresh.
- `accessTokenExpire` must reach a new invocation: add it to
  `apiPropertiesToPersist.credential`. The store returns it as an ISO string,
  which the requester reads. An unknown or unreadable expiry turns the check
  off for that request.
- A failed proactive refresh does not fail the request. The request goes out
  with the current token, the 401 path stays the fallback, and no proactive
  refresh runs for 60 s.
- If the new token also expires inside the window (no `expires_in`, or a
  lifetime shorter than the window), the requester logs a warning and turns
  the proactive refresh off for that instance. Keep the window shorter than
  the token lifetime.
- A call to `tokenUri` itself never starts a proactive refresh, and the
  `client_credentials` grant is left out.
- A constructor param `refreshBeforeExpiryMs` overrides the class value. `0`
  turns it off.
- Opt in only when the provider's refresh token survives a refresh (HubSpot,
  for example). With single-use refresh tokens, each extra refresh is one more
  rotation that a concurrent invocation can lose.
- A scheduled refresher (for example the built-in `refresh-oauth-tokens` admin
  script) checks `isProactiveRefreshEnabled()` (opted in, a refresh token held,
  not `client_credentials`) and calls `refreshAuthNow()`. `refreshAuthNow()`
  uses the same shared refresh as the 401 retry. Do not call `refreshAuth()`
  from outside a refresh.

## Complete OAuth2 Example

```javascript
const { XeroApi } = require('./api');

const Definition = {
    API: XeroApi,
    moduleName: 'xero',
    getName: () => 'xero',

    requiredAuthMethods: {
        getToken: async (api, params) => {
            const code = params.data?.code;
            return api.getTokenFromCode(code);
        },

        getEntityDetails: async (api, callbackParams, tokenResponse, userId) => {
            const tenants = await api.getTenants();
            const selectedTenant = callbackParams?.tenantId
                ? tenants.find(t => t.tenantId === callbackParams.tenantId)
                : tenants[0];

            if (selectedTenant) {
                api.setTenant(selectedTenant.tenantId);
            }

            const org = await api.getOrganisation();

            return {
                identifiers: {
                    externalId: org.id,
                    user: userId
                },
                details: {
                    name: org.name,
                    tenantId: selectedTenant?.tenantId,
                    tenantType: selectedTenant?.tenantType
                }
            };
        },

        apiPropertiesToPersist: {
            credential: ['access_token', 'refresh_token', 'accessTokenExpire'],
            entity: ['tenantId']
        },

        getCredentialDetails: async (api, userId) => {
            const org = await api.getOrganisation();
            return {
                identifiers: { externalId: org.id, user: userId },
                details: {}
            };
        },

        testAuthRequest: async (api) => {
            return api.getOrganisation();
        }
    },

    env: {
        client_id: process.env.XERO_CLIENT_ID,
        client_secret: process.env.XERO_CLIENT_SECRET,
        redirect_uri: process.env.XERO_REDIRECT_URI,
        scope: 'openid profile email accounting.transactions offline_access'
    }
};

module.exports = { Definition, XeroApi };
```

## Session-Based Auth Example

```javascript
const { ProcurementExpressApi } = require('./api');

const Definition = {
    API: ProcurementExpressApi,
    moduleName: 'procurement-express',
    getName: () => 'procurement-express',

    requiredAuthMethods: {
        getToken: async (api, params) => {
            const { email, password } = params.data || {};

            if (!email || !password) {
                throw new Error('Email and password are required');
            }

            const response = await api.login(email, password);

            return {
                authentication_token: response.authentication_token,
                employer_id: response.employer_id,
                user_id: response.id
            };
        },

        getEntityDetails: async (api, callbackParams, tokenResponse, userId) => {
            const user = await api.getCurrentUser();
            const company = user.companies?.[0];

            return {
                identifiers: {
                    externalId: String(user.id),
                    user: userId
                },
                details: {
                    name: user.name,
                    email: user.email,
                    companyId: company?.id,
                    companyName: company?.name
                }
            };
        },

        apiPropertiesToPersist: {
            credential: ['authenticationToken', 'companyId'],
            entity: ['companyId']
        },

        getCredentialDetails: async (api, userId) => {
            const user = await api.getCurrentUser();
            return {
                identifiers: { externalId: String(user.id), user: userId },
                details: {}
            };
        },

        testAuthRequest: async (api) => {
            return api.getCurrentUser();
        }
    },

    env: {
        base_url: process.env.PROCUREMENT_EXPRESS_BASE_URL || 'https://app.example.com/api/v1'
    }
};

module.exports = { Definition, ProcurementExpressApi };
```

## Validation

From an API module directory (one that exports `{ Api, Definition }` from `index.js`), validate the module definition against the schema and the runtime structural checks:

```bash
frigg validate --module
# or
frigg validate module
```

Both accept `--json` and `-v` / `--verbose` like app-mode `frigg validate`. Exit code is non-zero when there are errors; each issue includes a JSON field path (`pointer`).

You can also validate programmatically with `validateApiModuleDefinition` from `@friggframework/schemas` (real Definitions with classes/functions are accepted via a schema view).

The validator checks:
- Required properties are present
- Property types match schema (functions and the API class are accepted via a schema view)
- `env` properties use correct naming (snake_case)
- No additional properties on strict objects (`additionalProperties: false`)
- Structural checks from `checkModuleDefinition` (API class, required auth methods as functions)

## Best Practices

1. **Use snake_case for `env` properties** - The schema enforces this pattern
2. **Keep `moduleName` simple** - Use lowercase with hyphens (e.g., `my-module`)
3. **Persist minimal data** - Only store what's needed for re-authentication
4. **Use core encryption** - OAuth tokens are auto-encrypted; declare custom fields explicitly
5. **Test auth requests** - Use a simple, fast endpoint for `testAuthRequest`

## Related Documentation

- [JSON Schema](/packages/schemas/schemas/api-module-definition.schema.json) - Canonical schema definition
- [Integration Patterns Guide](/docs/guides/INTEGRATION-PATTERNS.md) - Sync, queue, and webhook patterns
- [Encryption README](/packages/core/database/encryption/README.md) - Field-level encryption details
