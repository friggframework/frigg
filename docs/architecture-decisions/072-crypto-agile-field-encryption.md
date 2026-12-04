# ADR-072: Crypto-Agile Field-Level Encryption Envelope

**Status**: Proposed  
**Date**: 2026-12-03  
**Deciders**: Frigg maintainers

## Context

Field-level encryption (`packages/core/encrypt/Cryptor.js`, used by the Prisma
encryption extension) uses envelope encryption: one data encryption key (DEK)
per value, wrapped by AWS KMS or by the `AES_KEY` master key.

The ONCD/NSA/CISA statements on post-quantum cryptography, CNSA 2.0 and the
CIRG guidance ask systems to use AES-256 with full 256-bit keys and to be
designed for crypto-agility: a system must be able to change an algorithm
without a data migration it cannot do.

Before this ADR the implementation had four problems:

1. **AES mode DEK with 128 bits of entropy.** `generate()` made the DEK with
   `randomBytes(32).toString('hex').slice(0, 32)`: 32 hex characters, used as
   the UTF-8 bytes of an AES-256 key, so 16 random bytes.
2. **Master key with 128 bits of entropy.** The docs said to make `AES_KEY`
   with `openssl rand -hex 16` ("32 characters"), with the same result.
3. **No integrity.** `aes.js` used `aes-256-ctr` with no authentication tag.
   A changed ciphertext decrypted to changed plaintext with no error.
4. **No version marker.** The stored format `keyId:iv:ciphertext:encryptedKey`
   did not tell which algorithm wrote it, so a new algorithm could not be
   added without guessing.

KMS mode already had a 256-bit DEK (`GenerateDataKey` `AES_256`) but had
problems 3 and 4.

## Decision

### 1. Versioned envelope

Every new value is written as envelope `v2`:

```
v2:keyIdB64:ivB64:ciphertextB64:tagB64:encryptedKeyB64
```

- Cipher: AES-256-GCM, 12-byte random IV, 16-byte tag.
- AAD: the header `v2:keyIdB64`, so a changed key id fails authentication.
- `encrypt/envelope.js` owns the format: `formatEnvelope`, `parseEnvelope`,
  `getEnvelopeVersion`, `isEncryptedEnvelope`. `ciphertext-format.js`
  re-exports the detection, so the Prisma extension and the DocumentDB
  service use the same rules.
- The marker cannot collide with v1: a v1 value starts with the padded base64
  of the key id, whose length is a multiple of 4, so it is never `v2` (2
  characters). A 4-character marker such as `v100` decodes to a first byte
  of `0xBF`, a UTF-8 continuation byte, which the base64 of a key id string
  cannot start with. Markers `v3` and later are reserved. Code that does not know a
  marker fails with "Unsupported ciphertext envelope version … Upgrade
  @friggframework/core". It never takes the value for plaintext.
- Detection is structural (six parts, base64 alphabet). Parsing is strict
  (12-byte IV, 16-byte tag). So a damaged v2 value fails loudly.

### 2. Full 256-bit keys in both modes

- AES mode DEK: `crypto.randomBytes(32)`, wrapped with AES-256-GCM under the
  master key (`iv || ciphertext || tag`, AAD `frigg-dek:v2:keyIdB64`).
- KMS mode DEK: unchanged (`GenerateDataKey`, `AES_256`).
- `AES_KEY` (`encrypt/key-material.js`) accepts:
  - 64 hex characters (`openssl rand -hex 32`): full strength;
  - base64 of 32 bytes (`openssl rand -base64 32`): full strength;
  - any other 32-character string: legacy (the UTF-8 bytes, as before).
    Core logs WARN `frigg.encrypt.legacy_aes_key` once per key id, and
    `frigg validate` reports `weak-encryption-key`;
  - anything else: an error that gives the length, never the value.
- `DEPRECATED_AES_KEY_ID` / `DEPRECATED_AES_KEY` keep key rotation working,
  in the same formats. Keys are parsed per key id when first used, so a bad
  deprecated key affects only its own values.

### 3. Read old, write new

`Cryptor.decrypt()` reads v2 and v1 (aes-256-ctr, with the v1 AES-mode DEK
as a 32-character UTF-8 key). `Cryptor.encrypt()` writes only v2. A new
algorithm later (for example a new KEM to wrap the DEK) is one more envelope
version and one decrypt branch.

### 4. Re-encryption of old values

`Cryptor.needsReencryption(value)` is true for v1, and in AES mode for v2
under a key id other than `AES_KEY_ID`. The layers:

- `EncryptedFieldStoreInterface` with PostgreSQL and MongoDB adapters
  (`database/repositories/encrypted-field-store-*.js`): `scan(model, paths,
  { after, limit })` in id order, and `replaceIfUnchanged(model, id, path,
  expected, replacement)`, a compare-and-swap of one field path (raw SQL with
  `jsonb_set` / `#>>`, or a MongoDB `update` with the old value in the
  filter). Raw queries bypass the Prisma extension, so the stored ciphertext
  is read and written as it is.
- `ReencryptLegacyFieldsUseCase`: one page; decrypt, encrypt, replace if
  unchanged. Counts `reencrypted`, `changedConcurrently` and `failed`.
- `createEncryptionCommands()`: `listEncryptedModels()`,
  `reencryptLegacyFields({ model, after, limit, dryRun })`.
- Built-in admin script `frigg-reencrypt-legacy-fields` (opt-in): walks every
  model, follows the cursor, and queues a continuation.

An app write between the read and the replace always wins. A page with rows
returns its last id as `next`, and only an empty page ends a model: a page
can be short before the end, because MongoDB caps one batch at 16 MB.

### 5. Safe upgrade of a running app (review follow-up)

A core before v2 does not know the v2 marker. Its `FieldEncryptionService`
returns a v2 value as plaintext (a token that is really ciphertext), and a
write-back stores it as v1 around v2. During a rolling deploy, old and new
functions run at the same time, so this can happen without a rollback.

- **Expand, then contract.** `FRIGG_ENCRYPTION_WRITE_VERSION=v1` makes the new
  core write v1 values that the old core reads (KMS mode; AES mode only with
  the legacy 32-character `AES_KEY`, which is the only key the old core can
  use). Set it for the deploy that brings v2 into a running app. Remove it on
  the next deploy, then run the re-encryption script. A new app does not need
  it. Any other value is an error.
- **Repair on read.** When a v1 value contains a v2 envelope (bare, or as a
  JSON string, because `FieldEncryptionService` stores every value with
  `JSON.stringify`), `Cryptor.decrypt()` decrypts the inner value and logs
  WARN `frigg.encrypt.nested_envelope_repaired`. The re-encryption script
  rewrites such values as plain v2. Only a complete v2 envelope (IV and tag
  of the right size) counts, and a failed inner read fails loudly.

### 6. KMS encryption context for v2 data keys (review follow-up)

In KMS mode, v1 and v2 used the same unwrapped data key, and GCM encrypts the
first block with counter `IV || 00000002`. So a person with write access to
the database could rewrite a v2 value as a v1 value (AES-256-CTR, no tag) that
decrypts to the same plaintext and can then be changed bit by bit.

v2 data keys are now generated and unwrapped with the KMS encryption context
`{"frigg:envelope": "v2"}`; v1 data keys have none. KMS refuses to unwrap a v2
data key on the v1 path, so the rewritten value fails. The data-key cache is
keyed by envelope version and wrapped key, so a cached v2 key cannot serve a
v1 value. AES mode was not affected: its v1 and v2 data keys are wrapped in
different ways.

## Consequences

### Positive

- New writes use authenticated AES-256-GCM with full 256-bit keys in KMS and
  AES mode.
- Old data decrypts with no action. Operators can rewrite it with one script.
- A changed ciphertext, IV, tag or key id fails the read.
- The format can change again without guessing.

### Negative

- A v2 value is longer than a v1 value (marker, tag, and in AES mode a 60-byte
  wrapped DEK).
- A release before this change cannot read v2 values. Do not roll back core
  after v2 values are written. For the upgrade deploy itself, use
  `FRIGG_ENCRYPTION_WRITE_VERSION=v1` (section 5).
- v2 values written by a build of this change from before the KMS context
  (section 6) do not unwrap in KMS mode. This change was not released before
  section 6 was added; a canary build that wrote KMS-mode v2 values needs
  those values written again.
- An app with a legacy `AES_KEY` must rotate to get 256-bit master-key
  strength. Values stay protected by the legacy key until rotation and
  re-encryption.

### Neutral

- `getEnvelopeVersion()` takes any value shaped like `v2:` plus five base64
  parts (50 characters or more), or `vN:` (N of 3 or more) plus base64
  parts, for ciphertext, so that a damaged value fails instead of being
  returned as data. A plaintext secret of that exact shape would be stored
  unencrypted and fail its read. This is a deliberate trade-off; such
  plaintext is very unlikely.
- The read path still accepts plaintext in an encrypted field (this was so
  before). An attacker with write access to the database can replace a value
  with plaintext. Possible next steps: bind the AAD to the record (model, id,
  field path), and an option to refuse v1 and plaintext reads after the
  migration.

## Alternatives Considered

- **Keep CTR and add an HMAC.** Two keys and more code for the same result as
  GCM.
- **Detect the format by trying to decrypt.** Slow, ambiguous, and a damaged
  value could be taken for plaintext.
- **Migrate all data on deploy.** Not safe for large tables and Lambda limits;
  the opt-in, resumable admin script does the same work under operator
  control.

## Related

- [ADR-005](./005-admin-script-runner.md) Admin Script Runner (built-in scripts)
- [ADR-048](./048-structured-logging.md) Structured Logging (WARN event names)
- [ADR-051](./051-app-definition-validation.md) App Definition Validation
  (`frigg validate` checks)
- `packages/core/database/encryption/README.md`
