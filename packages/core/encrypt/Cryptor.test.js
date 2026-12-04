/**
 * Tests for Cryptor: the field-level encryption adapter for AWS KMS and
 * local AES master keys.
 *
 * New values are written as v2 envelopes (AES-256-GCM, 12-byte IV, 16-byte
 * tag, full 32-byte data key). Values written before v2 (v1: aes-256-ctr,
 * no tag) must still decrypt.
 */
const crypto = require('crypto');

const b64 = (value) => Buffer.from(value).toString('base64');

/**
 * aes-256-ctr exactly as Cryptor wrote it before v2: "ivHex:ciphertextHex".
 * Built with `crypto` directly so these fixtures do not depend on the code
 * under test.
 */
function legacyCtrEncrypt(text, key) {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-ctr', key, iv);
    return `${iv.toString('hex')}:${cipher.update(
        text,
        'utf8',
        'hex'
    )}${cipher.final('hex')}`;
}

/** A v1 envelope as the KMS path wrote it. */
const buildCiphertext = (text, dataKey, encryptedKey = 'encrypted-key') =>
    [
        b64('test-key-id'),
        legacyCtrEncrypt(text, dataKey),
        b64(encryptedKey),
    ].join(':');

/** A v1 envelope as the AES path wrote it: a 32-hex-character data key. */
const buildLegacyAesCiphertext = (text, masterKey, keyId) => {
    const dataKey = crypto.randomBytes(32).toString('hex').slice(0, 32);
    return [
        b64(keyId),
        legacyCtrEncrypt(text, dataKey),
        b64(legacyCtrEncrypt(dataKey, masterKey)),
    ].join(':');
};

/**
 * A v2 envelope built from the format description, with `crypto` directly:
 * v2:keyId:iv:ciphertext:tag:encryptedKey, AES-256-GCM, header as AAD.
 */
const buildV2Ciphertext = (
    text,
    dataKey,
    encryptedKey = 'mock-encrypted-key'
) => {
    const keyIdB64 = b64('test-key-id');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', dataKey, iv);
    cipher.setAAD(Buffer.from(`v2:${keyIdB64}`));
    const ciphertext = Buffer.concat([
        cipher.update(text, 'utf8'),
        cipher.final(),
    ]);
    return [
        'v2',
        keyIdB64,
        iv.toString('base64'),
        ciphertext.toString('base64'),
        cipher.getAuthTag().toString('base64'),
        b64(encryptedKey),
    ].join(':');
};

/** Flip one bit in the given base64 part of an envelope. */
const tamper = (envelope, index) => {
    const parts = envelope.split(':');
    const bytes = Buffer.from(parts[index], 'base64');
    bytes[bytes.length - 1] ^= 0x01;
    parts[index] = bytes.toString('base64');
    return parts.join(':');
};

const V2 = { KEY_ID: 1, IV: 2, CIPHERTEXT: 3, TAG: 4, ENCRYPTED_KEY: 5 };

const expectV2Envelope = (envelope) => {
    const parts = envelope.split(':');
    expect(parts).toHaveLength(6);
    expect(parts[0]).toBe('v2');
    expect(Buffer.from(parts[V2.IV], 'base64')).toHaveLength(12);
    expect(Buffer.from(parts[V2.TAG], 'base64')).toHaveLength(16);
    return parts;
};

describe('Cryptor', () => {
    let kmsMock;
    let Cryptor;
    let GenerateDataKeyCommand;
    let DecryptCommand;
    let sink;
    const originalEnv = process.env;

    beforeEach(() => {
        jest.resetModules();
        const { mockClient } = require('aws-sdk-client-mock');
        const kms = require('@aws-sdk/client-kms');
        ({ GenerateDataKeyCommand, DecryptCommand } = kms);
        ({ Cryptor } = require('./Cryptor'));
        sink = require('../logs').createMemorySink();
        kmsMock = mockClient(kms.KMSClient);
        jest.clearAllMocks();
        process.env = { ...originalEnv };
    });

    afterEach(() => {
        kmsMock.reset();
        process.env = originalEnv;
    });

    it('exposes the shouldUseAws flag it was built with', () => {
        expect(new Cryptor({ shouldUseAws: true }).shouldUseAws).toBe(true);
        expect(new Cryptor({ shouldUseAws: false }).shouldUseAws).toBe(false);
    });

    describe('KMS Mode (shouldUseAws: true)', () => {
        const dataKey = Buffer.from('mock-plaintext-key-32-bytes-long');

        beforeEach(() => {
            process.env.KMS_KEY_ARN =
                'arn:aws:kms:us-east-1:123456789:key/test-key-id';
            kmsMock.on(GenerateDataKeyCommand).resolves({
                KeyId: 'test-key-id',
                Plaintext: dataKey,
                CiphertextBlob: Buffer.from('mock-encrypted-key'),
            });
            kmsMock.on(DecryptCommand).resolves({ Plaintext: dataKey });
        });

        describe('encrypt()', () => {
            it('writes a v2 envelope with an AES-256 KMS data key', async () => {
                const result = await new Cryptor({
                    shouldUseAws: true,
                }).encrypt('sensitive-data');

                const parts = expectV2Envelope(result);
                expect(Buffer.from(parts[V2.KEY_ID], 'base64').toString()).toBe(
                    'test-key-id'
                );
                expect(
                    Buffer.from(parts[V2.ENCRYPTED_KEY], 'base64').toString()
                ).toBe('mock-encrypted-key');
                expect(kmsMock.calls()).toHaveLength(1);
                expect(kmsMock.call(0).args[0].input).toMatchObject({
                    KeyId: process.env.KMS_KEY_ARN,
                    KeySpec: 'AES_256',
                });
            });

            it('encrypts with AES-256-GCM under the KMS data key', async () => {
                const parts = (
                    await new Cryptor({ shouldUseAws: true }).encrypt(
                        'sensitive-data'
                    )
                ).split(':');

                const decipher = crypto.createDecipheriv(
                    'aes-256-gcm',
                    dataKey,
                    Buffer.from(parts[V2.IV], 'base64'),
                    { authTagLength: 16 }
                );
                decipher.setAAD(Buffer.from(`v2:${parts[V2.KEY_ID]}`));
                decipher.setAuthTag(Buffer.from(parts[V2.TAG], 'base64'));
                const plaintext = Buffer.concat([
                    decipher.update(
                        Buffer.from(parts[V2.CIPHERTEXT], 'base64')
                    ),
                    decipher.final(),
                ]).toString();

                expect(plaintext).toBe('sensitive-data');
            });

            it('uses a fresh IV for every value', async () => {
                const cryptor = new Cryptor({ shouldUseAws: true });

                const first = (await cryptor.encrypt('same')).split(':');
                const second = (await cryptor.encrypt('same')).split(':');

                expect(first[V2.IV]).not.toBe(second[V2.IV]);
                expect(first[V2.CIPHERTEXT]).not.toBe(second[V2.CIPHERTEXT]);
            });

            it('should handle KMS errors during encryption', async () => {
                kmsMock
                    .on(GenerateDataKeyCommand)
                    .rejects(new Error('KMS unavailable'));

                const cryptor = new Cryptor({ shouldUseAws: true });

                await expect(cryptor.encrypt('sensitive-data')).rejects.toThrow(
                    'KMS unavailable'
                );
            });
        });

        describe('decrypt()', () => {
            it('decrypts a v2 value written elsewhere with one KMS Decrypt call', async () => {
                const encrypted = buildV2Ciphertext('test-data', dataKey);

                const decrypted = await new Cryptor({
                    shouldUseAws: true,
                }).decrypt(encrypted);

                expect(decrypted).toBe('test-data');
                expect(kmsMock.commandCalls(DecryptCommand)).toHaveLength(1);
                expect(kmsMock.call(0).args[0].input).toMatchObject({
                    KeyId: 'test-key-id',
                    CiphertextBlob: Buffer.from('mock-encrypted-key'),
                });
            });

            it('still decrypts a v1 (aes-256-ctr) value', async () => {
                const decrypted = await new Cryptor({
                    shouldUseAws: true,
                }).decrypt(buildCiphertext('test-data', dataKey));

                expect(decrypted).toBe('test-data');
                expect(kmsMock.calls()).toHaveLength(1);
                expect(kmsMock.call(0).args[0].input.CiphertextBlob).toEqual(
                    Buffer.from('encrypted-key')
                );
            });

            it.each([
                ['ciphertext', V2.CIPHERTEXT],
                ['auth tag', V2.TAG],
                ['IV', V2.IV],
                ['key id (authenticated as associated data)', V2.KEY_ID],
            ])(
                'rejects a v2 value whose %s was changed',
                async (_label, index) => {
                    const cryptor = new Cryptor({ shouldUseAws: true });
                    const encrypted = await cryptor.encrypt(
                        'account-balance:100'
                    );

                    await expect(
                        cryptor.decrypt(tamper(encrypted, index))
                    ).rejects.toThrow(/failed authentication/);
                }
            );

            it('rejects a v2 value with a truncated auth tag', async () => {
                const cryptor = new Cryptor({ shouldUseAws: true });
                const parts = (await cryptor.encrypt('secret')).split(':');
                parts[V2.TAG] = Buffer.from(parts[V2.TAG], 'base64')
                    .subarray(0, 12)
                    .toString('base64');

                await expect(
                    cryptor.decrypt(parts.join(':'))
                ).rejects.toThrow();
            });

            it('refuses an envelope version it does not know', async () => {
                const future = `v3:${b64('k')}:${crypto
                    .randomBytes(48)
                    .toString('base64')}`;

                await expect(
                    new Cryptor({ shouldUseAws: true }).decrypt(future)
                ).rejects.toThrow(/Unsupported ciphertext envelope version v3/);
            });

            it('should handle KMS errors during decryption', async () => {
                kmsMock
                    .on(DecryptCommand)
                    .rejects(new Error('Invalid ciphertext'));

                const cryptor = new Cryptor({ shouldUseAws: true });
                const fakeEncrypted =
                    Buffer.from('test-key-id').toString('base64') +
                    ':fake:data:' +
                    Buffer.from('fake-key').toString('base64');

                await expect(cryptor.decrypt(fakeEncrypted)).rejects.toThrow(
                    'Invalid ciphertext'
                );
            });
        });

        describe('needsReencryption()', () => {
            it('is true for v1 values and false for v2 values', async () => {
                const cryptor = new Cryptor({ shouldUseAws: true });

                expect(
                    cryptor.needsReencryption(buildCiphertext('x', dataKey))
                ).toBe(true);
                expect(
                    cryptor.needsReencryption(await cryptor.encrypt('x'))
                ).toBe(false);
                expect(cryptor.needsReencryption('plain text')).toBe(false);
            });

            it('is false, and does not throw, for a damaged v2 value', async () => {
                process.env.AES_KEY_ID = 'local-key-id';
                const cryptor = new Cryptor({ shouldUseAws: false });
                const parts = buildV2Ciphertext('x', dataKey).split(':');
                parts[V2.IV] = Buffer.alloc(16).toString('base64');

                expect(cryptor.needsReencryption(parts.join(':'))).toBe(false);
            });
        });
    });

    describe('KMS data key cache', () => {
        const dataKey = Buffer.from('test-data-key-is-32-bytes-long!!');
        const decryptCalls = () => kmsMock.commandCalls(DecryptCommand).length;
        const generateCalls = () =>
            kmsMock.commandCalls(GenerateDataKeyCommand).length;
        let keyCounter;

        const stubKms = () => {
            keyCounter = 0;
            kmsMock.on(GenerateDataKeyCommand).callsFake(() => ({
                KeyId: 'test-key-id',
                Plaintext: dataKey,
                CiphertextBlob: Buffer.from(`encrypted-key-${keyCounter++}`),
            }));
            kmsMock.on(DecryptCommand).resolves({ Plaintext: dataKey });
        };

        const uncachedCiphertext = (text) => buildCiphertext(text, dataKey);

        beforeEach(() => {
            process.env.KMS_KEY_ARN =
                'arn:aws:kms:us-east-1:123456789:key/test-key-id';
            stubKms();
        });

        afterEach(() => {
            jest.useRealTimers();
        });

        it('decrypts the same value twice with one KMS Decrypt call', async () => {
            const encrypted = uncachedCiphertext('secret');
            const cryptor = new Cryptor({ shouldUseAws: true });

            expect(await cryptor.decrypt(encrypted)).toBe('secret');
            expect(await cryptor.decrypt(encrypted)).toBe('secret');

            expect(decryptCalls()).toBe(1);
        });

        it('decrypts a value it just encrypted without calling KMS Decrypt', async () => {
            const cryptor = new Cryptor({ shouldUseAws: true });

            const encrypted = await cryptor.encrypt('secret');

            expect(await cryptor.decrypt(encrypted)).toBe('secret');
            expect(decryptCalls()).toBe(0);
        });

        it('generates a fresh data key for every encrypt', async () => {
            const cryptor = new Cryptor({ shouldUseAws: true });

            await cryptor.encrypt('one');
            await cryptor.encrypt('two');

            expect(generateCalls()).toBe(2);
        });

        it('calls KMS Decrypt again once the entry is older than 60 minutes', async () => {
            jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
            const encrypted = uncachedCiphertext('secret');
            const cryptor = new Cryptor({ shouldUseAws: true });

            await cryptor.decrypt(encrypted);
            jest.setSystemTime(new Date('2026-01-01T00:59:59Z'));
            await cryptor.decrypt(encrypted);
            expect(decryptCalls()).toBe(1);

            jest.setSystemTime(new Date('2026-01-01T01:00:01Z'));
            await cryptor.decrypt(encrypted);
            expect(decryptCalls()).toBe(2);
        });

        const fillCache = async (cryptor, count) => {
            for (let i = 0; i < count; i++) {
                await cryptor.encrypt(`value-${i}`);
            }
            kmsMock.resetHistory();
        };

        it('evicts the least recently used entry when more than 10000 data keys are cached', async () => {
            const cryptor = new Cryptor({ shouldUseAws: true });
            const first = await cryptor.encrypt('first');
            await fillCache(cryptor, 10000);

            await cryptor.decrypt(first);
            expect(decryptCalls()).toBe(1);

            kmsMock.resetHistory();
            const latest = await cryptor.encrypt('latest');
            kmsMock.resetHistory();
            await cryptor.decrypt(latest);
            expect(decryptCalls()).toBe(0);
        });

        it('keeps a frequently read data key when newer keys fill the cache', async () => {
            const encrypted = uncachedCiphertext('credential');
            const cryptor = new Cryptor({ shouldUseAws: true });
            await cryptor.decrypt(encrypted);
            await fillCache(cryptor, 9999);

            await cryptor.decrypt(encrypted);
            await fillCache(cryptor, 9999);

            await cryptor.decrypt(encrypted);
            expect(decryptCalls()).toBe(0);
        });

        it('shares the cache across Cryptor instances', async () => {
            const encrypted = uncachedCiphertext('secret');

            await new Cryptor({ shouldUseAws: true }).decrypt(encrypted);
            await new Cryptor({ shouldUseAws: true }).decrypt(encrypted);

            expect(decryptCalls()).toBe(1);
        });

        it('shares one Decrypt call between concurrent decrypts of the same uncached key', async () => {
            const encrypted = uncachedCiphertext('secret');
            const cryptor = new Cryptor({ shouldUseAws: true });

            const results = await Promise.all([
                cryptor.decrypt(encrypted),
                cryptor.decrypt(encrypted),
            ]);

            expect(results).toEqual(['secret', 'secret']);
            expect(decryptCalls()).toBe(1);
        });

        it('does not cache a failed Decrypt', async () => {
            const encrypted = uncachedCiphertext('secret');
            const cryptor = new Cryptor({ shouldUseAws: true });
            kmsMock
                .on(DecryptCommand)
                .rejectsOnce(new Error('throttled'))
                .resolves({ Plaintext: dataKey });

            await expect(cryptor.decrypt(encrypted)).rejects.toThrow(
                'throttled'
            );
            expect(await cryptor.decrypt(encrypted)).toBe('secret');
        });
    });

    describe('Local AES Mode (shouldUseAws: false)', () => {
        const LEGACY_KEY = 'test-aes-key-that-is-32-bytes!!!';
        const HEX_KEY = crypto.randomBytes(32).toString('hex');
        const BASE64_KEY = crypto.randomBytes(32).toString('base64');

        const useKeys = (current, deprecated) => {
            process.env.AES_KEY_ID = 'local-key-id';
            process.env.AES_KEY = current;
            if (deprecated) {
                process.env.DEPRECATED_AES_KEY_ID = 'old-key-id';
                process.env.DEPRECATED_AES_KEY = deprecated;
            }
        };

        describe.each([
            ['64 hex characters', HEX_KEY],
            ['base64 of 32 bytes', BASE64_KEY],
            ['a legacy 32-character key', LEGACY_KEY],
        ])('with AES_KEY as %s', (_label, key) => {
            beforeEach(() => useKeys(key));

            it('writes a v2 envelope and reads it back', async () => {
                const cryptor = new Cryptor({ shouldUseAws: false });

                const encrypted = await cryptor.encrypt('test-data');

                expectV2Envelope(encrypted);
                expect(await cryptor.decrypt(encrypted)).toBe('test-data');
                expect(kmsMock.calls()).toHaveLength(0);
            });

            it('wraps a full 32-byte random data key (IV + key + tag = 60 bytes)', async () => {
                const parts = (
                    await new Cryptor({ shouldUseAws: false }).encrypt('x')
                ).split(':');

                expect(
                    Buffer.from(parts[V2.ENCRYPTED_KEY], 'base64')
                ).toHaveLength(12 + 32 + 16);
            });

            it('rejects a value whose wrapped data key was changed', async () => {
                const cryptor = new Cryptor({ shouldUseAws: false });
                const encrypted = await cryptor.encrypt('secret');

                await expect(
                    cryptor.decrypt(tamper(encrypted, V2.ENCRYPTED_KEY))
                ).rejects.toThrow(/failed authentication/);
            });

            it('rejects a value whose ciphertext was changed', async () => {
                const cryptor = new Cryptor({ shouldUseAws: false });
                const encrypted = await cryptor.encrypt('secret');

                await expect(
                    cryptor.decrypt(tamper(encrypted, V2.CIPHERTEXT))
                ).rejects.toThrow(/failed authentication/);
            });
        });

        it('still decrypts a v1 value written with a legacy AES_KEY', async () => {
            useKeys(LEGACY_KEY);
            const legacy = buildLegacyAesCiphertext(
                'test-data',
                LEGACY_KEY,
                'local-key-id'
            );

            expect(
                await new Cryptor({ shouldUseAws: false }).decrypt(legacy)
            ).toBe('test-data');
        });

        it('reads v1 and v2 values under DEPRECATED_AES_KEY after a rotation to a full-strength key', async () => {
            useKeys(LEGACY_KEY);
            const writtenBefore = await new Cryptor({
                shouldUseAws: false,
            }).encrypt('v2 value');
            const legacy = buildLegacyAesCiphertext(
                'v1 value',
                LEGACY_KEY,
                'local-key-id'
            );

            // Rotate: the legacy key moves to DEPRECATED_*, a new key takes over.
            process.env.DEPRECATED_AES_KEY_ID = 'local-key-id';
            process.env.DEPRECATED_AES_KEY = LEGACY_KEY;
            process.env.AES_KEY_ID = 'new-key-id';
            process.env.AES_KEY = HEX_KEY;
            const cryptor = new Cryptor({ shouldUseAws: false });

            expect(await cryptor.decrypt(writtenBefore)).toBe('v2 value');
            expect(await cryptor.decrypt(legacy)).toBe('v1 value');
            const written = await cryptor.encrypt('new value');
            expect(
                Buffer.from(written.split(':')[V2.KEY_ID], 'base64').toString()
            ).toBe('new-key-id');
        });

        it('does not need a valid DEPRECATED_AES_KEY to use the current key', async () => {
            useKeys(HEX_KEY, 'not-a-valid-key');
            const cryptor = new Cryptor({ shouldUseAws: false });

            expect(await cryptor.decrypt(await cryptor.encrypt('x'))).toBe('x');
        });

        it('refuses to encrypt with an AES_KEY of the wrong size', async () => {
            useKeys('short-key');

            await expect(
                new Cryptor({ shouldUseAws: false }).encrypt('x')
            ).rejects.toThrow(/openssl rand -hex 32/);
        });

        it('warns once that a legacy AES_KEY has at most 128 bits of entropy', async () => {
            useKeys(LEGACY_KEY);
            const cryptor = new Cryptor({ shouldUseAws: false });

            await cryptor.encrypt('one');
            await cryptor.encrypt('two');

            const warnings = sink.records.filter(
                (r) => r.eventName === 'frigg.encrypt.legacy_aes_key'
            );
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toMatchObject({
                level: 'WARN',
                keyId: 'local-key-id',
            });
            expect(JSON.stringify(warnings[0])).not.toContain(LEGACY_KEY);
        });

        it('does not warn about a full-strength AES_KEY', async () => {
            useKeys(HEX_KEY);

            await new Cryptor({ shouldUseAws: false }).encrypt('one');

            expect(
                sink.records.filter(
                    (r) => r.eventName === 'frigg.encrypt.legacy_aes_key'
                )
            ).toHaveLength(0);
        });

        it('should throw error if encryption key not found', async () => {
            useKeys(HEX_KEY);
            delete process.env.AES_KEY_ID;

            const cryptor = new Cryptor({ shouldUseAws: false });
            const fakeEncrypted = [
                Buffer.from('unknown-key').toString('base64'),
                'iv',
                'data',
                Buffer.from('key').toString('base64'),
            ].join(':');

            await expect(cryptor.decrypt(fakeEncrypted)).rejects.toThrow(
                'Encryption key not found'
            );
        });

        it('throws "Encryption key not found" for a v2 value under an unknown key id', async () => {
            useKeys(HEX_KEY);
            const encrypted = await new Cryptor({
                shouldUseAws: false,
            }).encrypt('x');
            process.env.AES_KEY_ID = 'another-key-id';

            await expect(
                new Cryptor({ shouldUseAws: false }).decrypt(encrypted)
            ).rejects.toThrow('Encryption key not found');
        });

        describe('needsReencryption()', () => {
            it('is true for v1 values and for v2 values under DEPRECATED_AES_KEY_ID', async () => {
                useKeys(LEGACY_KEY);
                const underOldKey = await new Cryptor({
                    shouldUseAws: false,
                }).encrypt('x');
                const legacy = buildLegacyAesCiphertext(
                    'x',
                    HEX_KEY.slice(0, 32),
                    'new-key-id'
                );
                process.env.DEPRECATED_AES_KEY_ID = 'local-key-id';
                process.env.DEPRECATED_AES_KEY = LEGACY_KEY;
                process.env.AES_KEY_ID = 'new-key-id';
                process.env.AES_KEY = HEX_KEY;
                const cryptor = new Cryptor({ shouldUseAws: false });

                expect(cryptor.needsReencryption(legacy)).toBe(true);
                expect(cryptor.needsReencryption(underOldKey)).toBe(true);
                expect(
                    cryptor.needsReencryption(await cryptor.encrypt('x'))
                ).toBe(false);
                expect(cryptor.needsReencryption(null)).toBe(false);
            });
        });
    });

    describe('KMS encryption context (no v2-to-v1 downgrade)', () => {
        const dataKey = Buffer.from('mock-plaintext-key-32-bytes-long');
        const V2_CONTEXT = { 'frigg:envelope': 'v2' };

        /**
         * Behave like KMS: a data key generated with an encryption context
         * unwraps only with the same context.
         */
        const stubContextAwareKms = () => {
            let counter = 0;
            const contexts = new Map();
            kmsMock.on(GenerateDataKeyCommand).callsFake(async (input) => {
                const blob = Buffer.from(`wrapped-key-${counter++}`);
                contexts.set(blob.toString('base64'), JSON.stringify(input.EncryptionContext || {}));
                return { KeyId: 'test-key-id', Plaintext: dataKey, CiphertextBlob: blob };
            });
            kmsMock.on(DecryptCommand).callsFake(async (input) => {
                const expected = contexts.get(Buffer.from(input.CiphertextBlob).toString('base64'));
                if (expected !== undefined && expected !== JSON.stringify(input.EncryptionContext || {})) {
                    const error = new Error('InvalidCiphertextException');
                    error.name = 'InvalidCiphertextException';
                    throw error;
                }
                return { Plaintext: dataKey };
            });
        };

        /** Rewrite a v2 envelope as a v1 envelope with the same keystream. */
        const downgradeToV1 = (envelope) => {
            const [, keyIdB64, ivB64, ciphertextB64, , encryptedKey] = envelope.split(':');
            const counterBlock = Buffer.concat([
                Buffer.from(ivB64, 'base64'),
                Buffer.from([0, 0, 0, 2]),
            ]);
            return [
                keyIdB64,
                `${counterBlock.toString('hex')}:${Buffer.from(ciphertextB64, 'base64').toString('hex')}`,
                encryptedKey,
            ].join(':');
        };

        beforeEach(() => {
            process.env.KMS_KEY_ARN = 'arn:aws:kms:us-east-1:123456789:key/test-key-id';
            stubContextAwareKms();
        });

        it('generates v2 data keys with the v2 encryption context', async () => {
            await new Cryptor({ shouldUseAws: true }).encrypt('secret');

            expect(kmsMock.commandCalls(GenerateDataKeyCommand)[0].args[0].input.EncryptionContext).toEqual(V2_CONTEXT);
        });

        it('unwraps v2 data keys with the v2 encryption context', async () => {
            const encrypted = buildV2Ciphertext('secret', dataKey, 'not-cached-key');

            expect(await new Cryptor({ shouldUseAws: true }).decrypt(encrypted)).toBe('secret');
            expect(kmsMock.commandCalls(DecryptCommand)[0].args[0].input.EncryptionContext).toEqual(V2_CONTEXT);
        });

        it('unwraps v1 data keys without an encryption context, as before', async () => {
            await new Cryptor({ shouldUseAws: true }).decrypt(buildCiphertext('old', dataKey));

            expect(kmsMock.commandCalls(DecryptCommand)[0].args[0].input).not.toHaveProperty('EncryptionContext');
        });

        it('(attack check) a v2 value rewritten as v1 has the same keystream', () => {
            const [, ivAndCiphertext] = downgradeToV1(buildV2Ciphertext('account-balance:100', dataKey))
                .match(/^[^:]+:([^:]+:[^:]+):[^:]+$/);
            const [ivHex, ciphertextHex] = ivAndCiphertext.split(':');
            const decipher = crypto.createDecipheriv('aes-256-ctr', dataKey, Buffer.from(ivHex, 'hex'));

            expect(decipher.update(ciphertextHex, 'hex', 'utf8') + decipher.final('utf8')).toBe('account-balance:100');
        });

        it('refuses a v2 value rewritten as v1 (no tag), because KMS unwraps its data key only with the v2 context', async () => {
            const cryptor = new Cryptor({ shouldUseAws: true });
            const encrypted = await cryptor.encrypt('account-balance:100');

            await expect(cryptor.decrypt(downgradeToV1(encrypted))).rejects.toThrow(/InvalidCiphertext/);
        });

        it('refuses the downgraded value even while the v2 data key is cached', async () => {
            const cryptor = new Cryptor({ shouldUseAws: true });
            const encrypted = await cryptor.encrypt('account-balance:100');
            expect(await cryptor.decrypt(encrypted)).toBe('account-balance:100');

            await expect(cryptor.decrypt(downgradeToV1(encrypted))).rejects.toThrow(/InvalidCiphertext/);
        });
    });

    describe('FRIGG_ENCRYPTION_WRITE_VERSION (upgrade of a running app)', () => {
        afterEach(() => {
            delete process.env.FRIGG_ENCRYPTION_WRITE_VERSION;
        });

        describe('KMS mode', () => {
            const dataKey = Buffer.from('mock-plaintext-key-32-bytes-long');

            beforeEach(() => {
                process.env.KMS_KEY_ARN = 'arn:aws:kms:us-east-1:123456789:key/test-key-id';
                kmsMock.on(GenerateDataKeyCommand).resolves({
                    KeyId: 'test-key-id',
                    Plaintext: dataKey,
                    CiphertextBlob: Buffer.from('mock-encrypted-key'),
                });
                kmsMock.on(DecryptCommand).resolves({ Plaintext: dataKey });
            });

            it('reports the write version: v2 by default, v1 while the switch is set', () => {
                const cryptor = new Cryptor({ shouldUseAws: true });
                expect(cryptor.getWriteVersion()).toBe('v2');
                process.env.FRIGG_ENCRYPTION_WRITE_VERSION = 'v1';
                expect(cryptor.getWriteVersion()).toBe('v1');
            });

            it('writes v2 by default', async () => {
                expectV2Envelope(await new Cryptor({ shouldUseAws: true }).encrypt('x'));
            });

            it('writes a v1 envelope that the pre-v2 reader reads, when set to v1', async () => {
                process.env.FRIGG_ENCRYPTION_WRITE_VERSION = 'v1';
                const encrypted = await new Cryptor({ shouldUseAws: true }).encrypt('token-123');

                const parts = encrypted.split(':');
                expect(parts).toHaveLength(4);
                expect(Buffer.from(parts[0], 'base64').toString()).toBe('test-key-id');
                expect(Buffer.from(parts[3], 'base64').toString()).toBe('mock-encrypted-key');
                // The pre-v2 reader: aes-256-ctr with the KMS plaintext.
                const decipher = crypto.createDecipheriv('aes-256-ctr', dataKey, Buffer.from(parts[1], 'hex'));
                expect(decipher.update(parts[2], 'hex', 'utf8') + decipher.final('utf8')).toBe('token-123');
                // A v1 data key carries no encryption context.
                expect(kmsMock.commandCalls(GenerateDataKeyCommand)[0].args[0].input).not.toHaveProperty('EncryptionContext');
            });

            it('still reads the v1 values it wrote, and flags them for re-encryption', async () => {
                process.env.FRIGG_ENCRYPTION_WRITE_VERSION = 'v1';
                const cryptor = new Cryptor({ shouldUseAws: true });
                const encrypted = await cryptor.encrypt('token-123');

                expect(await cryptor.decrypt(encrypted)).toBe('token-123');
                expect(cryptor.needsReencryption(encrypted)).toBe(true);
            });

            it('refuses an unknown write version with a clear error', async () => {
                process.env.FRIGG_ENCRYPTION_WRITE_VERSION = 'v9';
                await expect(new Cryptor({ shouldUseAws: true }).encrypt('x')).rejects.toThrow(
                    /FRIGG_ENCRYPTION_WRITE_VERSION must be v1 or v2/
                );
            });
        });

        describe('local AES mode', () => {
            const LEGACY_KEY = 'test-aes-key-that-is-32-bytes!!!';

            beforeEach(() => {
                process.env.AES_KEY_ID = 'local-key-id';
            });

            it('writes a v1 envelope that the pre-v2 reader reads, with a legacy AES_KEY', async () => {
                process.env.AES_KEY = LEGACY_KEY;
                process.env.FRIGG_ENCRYPTION_WRITE_VERSION = 'v1';
                const encrypted = await new Cryptor({ shouldUseAws: false }).encrypt('token-123');

                const parts = encrypted.split(':');
                expect(parts).toHaveLength(4);
                // The pre-v2 reader: unwrap the data key with AES_KEY as a
                // UTF-8 string, then use the data key as a UTF-8 string.
                const legacyDecrypt = (text, key) => {
                    const [ivHex, ctHex] = text.toString().split(':');
                    const decipher = crypto.createDecipheriv('aes-256-ctr', key, Buffer.from(ivHex, 'hex'));
                    return decipher.update(ctHex, 'hex', 'utf8') + decipher.final('utf8');
                };
                const dataKeyText = legacyDecrypt(Buffer.from(parts[3], 'base64'), LEGACY_KEY);
                expect(Buffer.byteLength(dataKeyText)).toBe(32);
                // More than the 128 bits of the old 32-hex-character data key.
                expect(dataKeyText).not.toMatch(/^[0-9a-f]{32}$/);
                expect(legacyDecrypt(`${parts[1]}:${parts[2]}`, dataKeyText)).toBe('token-123');
            });

            it('refuses v1 writes with a full-strength AES_KEY, which no pre-v2 reader can use', async () => {
                process.env.AES_KEY = crypto.randomBytes(32).toString('hex');
                process.env.FRIGG_ENCRYPTION_WRITE_VERSION = 'v1';

                await expect(new Cryptor({ shouldUseAws: false }).encrypt('x')).rejects.toThrow(
                    /legacy 32-character AES_KEY/
                );
            });
        });
    });

    describe('repair of values a pre-v2 core encrypted twice', () => {
        const dataKey = Buffer.from('mock-plaintext-key-32-bytes-long');

        beforeEach(() => {
            process.env.KMS_KEY_ARN = 'arn:aws:kms:us-east-1:123456789:key/test-key-id';
            kmsMock.on(GenerateDataKeyCommand).resolves({
                KeyId: 'test-key-id',
                Plaintext: dataKey,
                CiphertextBlob: Buffer.from('mock-encrypted-key'),
            });
            kmsMock.on(DecryptCommand).resolves({ Plaintext: dataKey });
        });

        it('reads v1(v2(x)) as x and logs the repair', async () => {
            const cryptor = new Cryptor({ shouldUseAws: true });
            const inner = await cryptor.encrypt('refresh-token-abc');
            // A pre-v2 core read `inner` as plaintext and encrypted it again.
            const nested = buildCiphertext(inner, dataKey);

            expect(await cryptor.decrypt(nested)).toBe('refresh-token-abc');
            expect(cryptor.needsReencryption(nested)).toBe(true);
            expect(sink.records.some((r) => r.eventName === 'frigg.encrypt.nested_envelope_repaired')).toBe(true);
        });

        it('reads v1(JSON(v2(x))) as x: FieldEncryptionService stores every value as JSON', async () => {
            const cryptor = new Cryptor({ shouldUseAws: true });
            const inner = await cryptor.encrypt(JSON.stringify('refresh-token-abc'));
            // A pre-v2 FieldEncryptionService read `inner` as plaintext,
            // then wrote it back with JSON.stringify and encrypt.
            const nested = buildCiphertext(JSON.stringify(inner), dataKey);

            expect(await cryptor.decrypt(nested)).toBe(JSON.stringify('refresh-token-abc'));
        });

        it('returns a v1 plaintext that only looks like the start of an envelope unchanged', async () => {
            const cryptor = new Cryptor({ shouldUseAws: true });
            const plaintext = 'v2:not:really:an:envelope:value-that-is-long-enough-1234567890';

            expect(await cryptor.decrypt(buildCiphertext(plaintext, dataKey))).toBe(plaintext);
        });

        it('fails loudly when the inner envelope cannot be decrypted', async () => {
            const cryptor = new Cryptor({ shouldUseAws: true });
            const inner = tamper(await cryptor.encrypt('refresh-token-abc'), V2.TAG);

            await expect(cryptor.decrypt(buildCiphertext(inner, dataKey))).rejects.toThrow(
                /failed authentication/
            );
        });
    });
});
