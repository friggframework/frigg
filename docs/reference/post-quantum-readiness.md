# Post-Quantum Readiness and Cryptography Inventory

This page tells you where Frigg uses cryptography, how each use stands against
quantum and AI-assisted attacks, and what to do as an adopter. Give it to
customers who ask for a cryptography inventory or a post-quantum readiness
statement. Decisions are in
[ADR-072](../architecture-decisions/072-crypto-agile-field-encryption.md) and
[ADR-073](../architecture-decisions/073-post-quantum-readiness.md).

## Readiness statement

- **Data at rest** uses AES-256 with full 256-bit keys and authenticated
  encryption (AES-256-GCM). Quantum computers do not break AES-256 in a
  practical way. This meets the CNSA 2.0 requirement for symmetric
  encryption.
- **Outbound traffic** (Frigg to AWS services and to partner APIs) uses hybrid
  post-quantum TLS key exchange (`X25519MLKEM768`, ML-KEM-768 with X25519)
  with every server that supports it. AWS KMS, Secrets Manager, ACM and S3
  support it.
- **Inbound traffic** (clients to Frigg) uses classical TLS key exchange on
  the default API Gateway URL. Post-quantum key exchange for clients is
  available with the opt-in CloudFront edge.
- **Signatures** (TLS certificates, JWTs) are classical. They are not exposed
  to "harvest now, decrypt later". Adopter JWT authentication is not
  available yet. Its design reads the allowed algorithms from configuration,
  so ML-DSA can be added when the JOSE standards are final.
- **Crypto-agility**: every encrypted value has a version marker, so Frigg can
  change the algorithm and rewrite stored values with a built-in script.

## Background

On 2 December 2026, ONCD, NSA and CISA said that frontier AI models found
weaknesses in some cryptography in use, and asked industry to upgrade
"expeditiously". A joint statement from Amazon, Anthropic, Apple, Cloudflare,
Google, Microsoft, OpenAI and Oracle asks organizations to move to the NIST
post-quantum standards as soon as possible.

The main risk for an integration platform is **harvest now, decrypt later**:
an attacker records encrypted traffic today and decrypts it when the classical
key exchange breaks. Frigg moves long-lived secrets: OAuth refresh tokens, API
keys of partner systems, and the data keys that protect stored credentials.

## Cryptography inventory

| Area | What Frigg uses | Quantum exposure | Status |
| --- | --- | --- | --- |
| Field encryption at rest (credentials, tokens, mappings) | Envelope encryption: one 32-byte data key per value, AES-256-GCM, 12-byte IV, 16-byte tag (envelope `v2`). Older values: AES-256-CTR (`v1`), read only | None in practice (symmetric) | Ready. Rewrite `v1` values with the re-encryption script |
| Master key, KMS mode | AWS KMS symmetric key (AES-256 in HSMs), automatic rotation. `v2` data keys carry the KMS encryption context `{"frigg:envelope": "v2"}` | None in practice | Ready |
| Master key, AES mode | `AES_KEY`: 64 hex characters (256 bits). Legacy 32-character keys still work with a warning | None in practice with a full-strength key | Rotate a legacy key |
| Outbound TLS (Lambda to AWS, partner APIs) | Node.js 22 with OpenSSL 3.5: offers `X25519MLKEM768` first; Frigg pins no TLS settings | Hybrid post-quantum with servers that support it; classical with the others | Ready. Check `checks.transportSecurity` |
| Inbound TLS, HTTP API | API Gateway HTTP API, `TLS_1_2` policy | Classical key exchange: exposed to harvest now, decrypt later | Use the CloudFront edge |
| Inbound TLS, CloudFront edge (opt-in) | CloudFront prefers hybrid post-quantum key exchange on all policies | Client-to-edge: hybrid post-quantum. Edge-to-API Gateway: classical | Opt-in |
| Inbound TLS, WebSocket API | API Gateway WebSocket API, `TLS_1_2` | Classical | No option yet |
| Database connections | PostgreSQL `sslmode=require`, DocumentDB TLS, inside the VPC | Classical, private network | Monitor AWS support |
| User passwords and API tokens | bcrypt hashes; 160-bit random tokens | None in practice | Ready |
| Admin API key check | SHA-256 and a constant-time compare | None in practice | Ready |
| Webhook signatures (API modules) | Each API module checks its partner's scheme (the API module library is a separate repository). Partners commonly use HMAC with SHA-256 | HMAC: none in practice. RSA/ECDSA signatures: classical, no harvest now, decrypt later | Check each module |
| Adopter JWT | Not available yet (the auth mode answers 501). Planned: an allow list of algorithms from configuration (HMAC, ECDSA, RSA) | None today. Later: HMAC none in practice; ECDSA/RSA forgeable by a future quantum computer, recorded tokens give nothing | Add ML-DSA when JOSE is final |
| TLS certificates (ACM, custom domains) | RSA or ECDSA | Authentication only; no harvest now, decrypt later | Follow the WebPKI plan |
| SSM Parameter Store, Secrets Manager | KMS-encrypted; SDK calls over TLS | Symmetric at rest; hybrid TLS on Secrets Manager | Ready |

## What to do as an adopter

1. **Keep the runtime current.** Frigg functions run on `nodejs22.x`.
   Node.js 22.20 and later bundle OpenSSL 3.5. Check a deployed app:

   ```bash
   curl -s https://<your-api>/health/detailed -H "x-frigg-health-api-key: $HEALTH_API_KEY"
   ```

   In `checks.transportSecurity`, `postQuantumKeyExchange.offeredByDefault`
   must be `true`. If it is `false`, follow `recommendation`. Do not set
   `tls.DEFAULT_ECDH_CURVE` or an `ecdhCurve` option in your code.

2. **Upgrade field encryption.** See
   [Upgrading a running app to v2](../../packages/core/database/encryption/README.md#upgrading-a-running-app-to-v2).
   An app with encrypted data sets `FRIGG_ENCRYPTION_WRITE_VERSION=v1` for the
   first deploy, removes it on the next deploy, and then runs the
   `frigg-reencrypt-legacy-fields` admin script.

3. **Rotate a legacy AES key.** In AES mode, make the key with
   `openssl rand -hex 32`. `frigg validate` warns about a legacy key.

4. **Protect client traffic.** Turn on the CloudFront edge:

   ```javascript
   const appDefinition = {
       // ...
       cloudFront: {
           enable: true,
           // Optional custom domain (ACM certificate in us-east-1):
           // domainNames: ['api.example.com'],
           // certificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/...',
       },
   };
   ```

   After the deploy, the stack output `FriggCloudFrontUrl` gives the URL.
   Use it for your clients, for OAuth redirect URIs (`REDIRECT_URI`) and for
   webhook URLs that partners call. Run `frigg generate-iam` again: the deploy
   user needs the CloudFront permissions.

5. **Check your endpoints.** From a machine with Node.js 22.20 or later:

   ```bash
   frigg tls-check https://<api-id>.execute-api.<region>.amazonaws.com https://<distribution>.cloudfront.net
   ```

   The command offers only `X25519MLKEM768` over TLS 1.3. `accepted` means the
   endpoint supports hybrid post-quantum key exchange. You can also check the
   partner APIs your integrations call. The check connects directly, not
   through a proxy.

## Known limits

- The default `execute-api` URL stays reachable with classical TLS, also when
  the CloudFront edge is on.
- CloudFront connects to API Gateway with classical TLS. AWS says origin
  support is coming.
- With the default `*.cloudfront.net` certificate, CloudFront also accepts
  TLS 1.0 and 1.1 clients. A custom domain (`domainNames` and
  `certificateArn`) requires TLS 1.2 or later.
- The WebSocket API has no post-quantum option.
- A partner API that does not support hybrid key exchange gets classical TLS.
  Frigg cannot change that.
- Database TLS stays classical inside the VPC.

## References

- [Anthropic: Joint statement on post-quantum cryptography](https://www.anthropic.com/news/joint-statement-post-quantum-cryptography)
- [CISA: ONCD, NSA and CISA joint statement](https://www.cisa.gov/news-events/news/joint-statement-recent-advances-cryptographic-and-cybersecurity-capabilities)
- [CIRG statement 1](https://cirg.org/statements/1/)
- [AWS KMS: hybrid post-quantum TLS](https://docs.aws.amazon.com/kms/latest/developerguide/pqtls.html)
- [API Gateway: security policies](https://docs.aws.amazon.com/apigateway/latest/developerguide/apigateway-custom-domain-tls-version.html)
- [CloudFront: post-quantum TLS](https://aws.amazon.com/about-aws/whats-new/2025/09/amazon-cloudfront-TLS-policy-post-quantum-support/)
- [Node.js 22.20.0 (OpenSSL 3.5)](https://nodejs.org/en/blog/release/v22.20.0)
