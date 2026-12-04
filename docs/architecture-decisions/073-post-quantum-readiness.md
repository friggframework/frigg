# ADR-073: Post-Quantum Readiness

**Status**: Proposed  
**Date**: 2026-12-03  
**Deciders**: Frigg maintainers

## Context

On 2 December 2026, ONCD, NSA and CISA said that frontier AI models found
weaknesses in some cryptography in use, and asked industry to upgrade
"expeditiously". Amazon, Anthropic, Apple, Cloudflare, Google, Microsoft,
OpenAI and Oracle published a joint statement in support. It asks
organizations to move to the NIST post-quantum standards (ML-KEM, FIPS 203;
ML-DSA, FIPS 204; SLH-DSA, FIPS 205) as soon as possible. The Cryptography
Incident Review Group (CIRG) recommends: keep migrating, use the highest
security level, use hybrids, and design for crypto-agility.

For Frigg, the urgent risk is "harvest now, decrypt later": an attacker
records TLS traffic today and decrypts it when the classical key exchange
breaks. Frigg moves long-lived secrets over TLS: OAuth refresh tokens, API
keys of partner systems, KMS data keys, and integration data. Signatures are
less urgent: a forger needs a quantum computer at the time of the attack.

What Frigg had before this ADR:

| Area | State |
| --- | --- |
| Field encryption at rest | Symmetric (AES-256), see ADR-072 |
| Outbound TLS (Lambda to AWS and partner APIs) | Node's TLS stack; the runtime decides the key exchange |
| Inbound TLS (clients to Frigg) | API Gateway HTTP API: `TLS_1_2` policy only, classical key exchange |
| WebSocket API | API Gateway: `TLS_1_2` only, classical |
| Adopter JWT | Stub on `next`; implementation on an open branch |
| Prisma layer runtimes | `nodejs20.x` and `nodejs22.x` |

Facts this ADR builds on:

- Node.js 22.20 and later, and Node.js 24.5 and later, bundle OpenSSL 3.5. Its default
  TLS groups put the hybrid group `X25519MLKEM768` first. We tested Node.js
  22.23.5 with OpenSSL 3.5.9: a default client completes a handshake with a
  server that allows only `X25519MLKEM768`.
- AWS KMS, Secrets Manager, ACM and S3 endpoints accept `X25519MLKEM768`.
- API Gateway lets you choose post-quantum security policies only for REST
  APIs. HTTP and WebSocket APIs support only `TLS_1_2`, which has no
  post-quantum group.
- CloudFront prefers hybrid post-quantum key exchange on all its TLS
  security policies for client-to-edge connections. AWS says support for
  CloudFront-to-origin connections is "coming soon".

## Decision

### 1. Outbound TLS: use the runtime default, and report it

Frigg Lambda functions run on `nodejs22.x`, so outbound TLS offers
`X25519MLKEM768` by default (on a Node.js 22 of 22.20 or later). Frigg sets no
TLS groups, ciphers or versions in code, and must not.

`GET /health/detailed` reports `checks.transportSecurity`: the Node.js and
OpenSSL versions, whether OpenSSL knows `X25519MLKEM768`
(`tls.createSecureContext` accepts it), and whether the default settings offer
it. The check is local and makes no network call. A missing group is a
`warning` with a recommendation. It never changes the overall status.

The Prisma layer declares only the runtime of the functions (`nodejs22.x`).
`nodejs20.x` (OpenSSL 3.0, end-of-life) is removed. The serverless config
schema accepts `nodejs24.x`.

### 2. Inbound TLS: opt-in CloudFront edge

`cloudFront: { enable: true }` in the app definition adds a CloudFront
distribution in front of the HTTP API (`domains/edge/cloudfront-builder.js`):

- Origin: the HTTP API (`Ref: HttpApi`), HTTPS only, 30-second read timeout.
- Behavior: AWS managed `CachingDisabled` and `AllViewerExceptHostHeader`
  policies, all methods, HTTPS only. Every request goes to the API.
- Optional `domainNames` with an ACM `certificateArn` in us-east-1 (SNI,
  `TLSv1.2_2021`). Without them, the `*.cloudfront.net` name.
- Stack outputs `FriggCloudFrontUrl` and `FriggCloudFrontDistributionId`.
  The orchestrator now merges `outputs` from builders.
- `frigg generate-iam` adds the CloudFront permissions for the deploy user
  when the option is on.

Limits, stated in the docs: the CloudFront-to-API Gateway hop is classical;
the `execute-api` URL stays reachable with classical TLS; the WebSocket API is
not covered. Clients, OAuth redirect URIs and webhook URLs must use the
CloudFront URL to get the protection.

### 3. A repeatable check: `frigg tls-check`

`frigg tls-check <endpoint...>` connects to each endpoint offering only
`X25519MLKEM768` over TLS 1.3, and reports `accepted`, `refused`,
`unreachable`, `unsupported-client` or `error`. A certificate error after
the handshake still means `accepted`, because TLS 1.3 checks the certificate
after the server accepts a key share. Exit code 0 when all endpoints accept,
1 when one does not, 2 when the local Node.js cannot offer the group. It
connects directly, not through `HTTPS_PROXY`.

### 4. Signatures and adopter JWT

- Algorithms come from configuration as an allow list (`jwtConfig.algorithms`).
  `none` is never accepted. HMAC and key-based algorithms are never mixed.
  No algorithm is hard-coded. (The open adopter JWT branch already does this.)
- HS256/HS512 with a secret of 256 bits or more is not weakened by quantum
  computers in a practical way, and is the default for a shared secret.
- ES256/RS256 (JWKS) stay for adopters that use them. They are classical
  signatures: a quantum computer could forge them, but recorded tokens give
  nothing later, so the risk is not urgent.
- When the JOSE algorithm names for ML-DSA are final and the JWT library
  supports them, add them to the supported list. The allow list makes this a
  one-line change for the framework and a config change for adopters.

### 5. Data at rest

ADR-072 covers field encryption (AES-256-GCM, full 256-bit keys, versioned
envelope). AES-256 meets CNSA 2.0. KMS symmetric keys (AES-256 in HSMs) need
no change.

## Consequences

### Positive

- Outbound traffic, including the KMS data keys, gets hybrid post-quantum key
  exchange from the runtime, with no code to maintain.
- Operators can see the state of each deployment (`/health/detailed`) and of
  each public endpoint (`frigg tls-check`).
- Adopters who need post-quantum protection for client traffic can turn it on
  with one setting.

### Negative

- The CloudFront option adds a resource, cost, and a second URL. The
  `execute-api` URL stays open with classical TLS.
- The CloudFront-to-origin hop stays classical until AWS supports it.
- The WebSocket API has no post-quantum option.

### Neutral

- TLS certificates (RSA/ECDSA) stay classical. They give authentication, not
  confidentiality, so recorded traffic gives nothing later. Follow the WebPKI
  plan for post-quantum certificates.
- Database connections stay classical and stay inside the VPC.

## Alternatives Considered

- **Move Frigg to REST APIs with a `_PQ_` security policy.** REST APIs cost
  more and need a migration of every route and of the custom domains. Keep it
  as a later option.
- **Close the `execute-api` URL.** Needs a custom domain on the HTTP API, and
  then the domain itself is classical. Not useful until HTTP APIs support a
  post-quantum policy.
- **Probe TLS with a real handshake in the health check.** Needs a network
  call or a certificate in the function. The local check gives the same
  answer for outbound traffic.

## Related

- [ADR-072](./072-crypto-agile-field-encryption.md) Crypto-Agile Field-Level Encryption Envelope
- [Post-Quantum Readiness and Cryptography Inventory](../reference/post-quantum-readiness.md)
