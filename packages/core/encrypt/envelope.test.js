const crypto = require('crypto');
const {
    CURRENT_ENVELOPE_VERSION,
    getEnvelopeVersion,
    isEncryptedEnvelope,
    parseEnvelope,
    formatEnvelope,
} = require('./envelope');

const b64 = (value) => Buffer.from(value).toString('base64');

const v1Envelope = () =>
    [
        b64('aes-key-1'),
        crypto.randomBytes(16).toString('hex'),
        crypto.randomBytes(24).toString('hex'),
        b64(`${crypto.randomBytes(16).toString('hex')}:${'a'.repeat(64)}`),
    ].join(':');

const v2Parts = (overrides = {}) => ({
    keyIdB64: b64('aes-key-1'),
    iv: crypto.randomBytes(12),
    ciphertext: crypto.randomBytes(20),
    tag: crypto.randomBytes(16),
    encryptedKey: crypto.randomBytes(60).toString('base64'),
    ...overrides,
});

describe('ciphertext envelope', () => {
    it('writes v2', () => {
        expect(CURRENT_ENVELOPE_VERSION).toBe('v2');
    });

    describe('formatEnvelope() / parseEnvelope() for v2', () => {
        it('writes v2:keyId:iv:ciphertext:tag:encryptedKey with base64 parts', () => {
            const parts = v2Parts();

            const envelope = formatEnvelope(parts);
            const fields = envelope.split(':');

            expect(fields).toHaveLength(6);
            expect(fields[0]).toBe('v2');
            expect(fields[1]).toBe(parts.keyIdB64);
            expect(Buffer.from(fields[2], 'base64')).toEqual(parts.iv);
            expect(Buffer.from(fields[3], 'base64')).toEqual(parts.ciphertext);
            expect(Buffer.from(fields[4], 'base64')).toEqual(parts.tag);
            expect(fields[5]).toBe(parts.encryptedKey);
        });

        it('parses what it writes', () => {
            const parts = v2Parts();

            expect(parseEnvelope(formatEnvelope(parts))).toEqual({
                version: 'v2',
                keyIdB64: parts.keyIdB64,
                keyId: 'aes-key-1',
                iv: parts.iv,
                ciphertext: parts.ciphertext,
                tag: parts.tag,
                encryptedKey: parts.encryptedKey,
                header: `v2:${parts.keyIdB64}`,
            });
        });

        it('round-trips an empty ciphertext', () => {
            const parts = v2Parts({ ciphertext: Buffer.alloc(0) });

            expect(parseEnvelope(formatEnvelope(parts)).ciphertext).toEqual(
                Buffer.alloc(0)
            );
        });

        it('refuses to write an IV that is not 12 bytes or a tag that is not 16 bytes', () => {
            expect(() =>
                formatEnvelope(v2Parts({ iv: crypto.randomBytes(16) }))
            ).toThrow(/12-byte IV/);
            expect(() =>
                formatEnvelope(v2Parts({ tag: crypto.randomBytes(12) }))
            ).toThrow(/16-byte/);
        });
    });

    describe('parseEnvelope() for v1 (legacy aes-256-ctr)', () => {
        it('parses keyId:iv:ciphertext:encryptedKey', () => {
            const envelope = v1Envelope();
            const [keyIdB64, ivHex, ctHex, encryptedKey] = envelope.split(':');

            expect(parseEnvelope(envelope)).toEqual({
                version: 'v1',
                keyIdB64,
                keyId: 'aes-key-1',
                encryptedText: `${ivHex}:${ctHex}`,
                encryptedKey,
            });
        });
    });

    describe('getEnvelopeVersion()', () => {
        it('tells v1 and v2 apart', () => {
            expect(getEnvelopeVersion(v1Envelope())).toBe('v1');
            expect(getEnvelopeVersion(formatEnvelope(v2Parts()))).toBe('v2');
        });

        it('never reads a v1 key id as a version marker: base64 parts are padded to 4 characters', () => {
            // "v2" can only be a v1 first part if it were unpadded base64,
            // which Buffer#toString('base64') never writes.
            for (const keyId of ['v2', 'v', 'v2:', 'aes-key-1', 'x']) {
                expect(b64(keyId).length % 4).toBe(0);
                expect(b64(keyId)).not.toBe('v2');
            }
        });

        it('recognises a later version so that older code fails instead of treating it as plaintext', () => {
            const future = `v3:${b64('kms-key')}:${crypto
                .randomBytes(48)
                .toString('base64')}`;

            expect(getEnvelopeVersion(future)).toBe('v3');
            expect(isEncryptedEnvelope(future)).toBe(true);
            expect(() => parseEnvelope(future)).toThrow(
                /Unsupported ciphertext envelope version v3/
            );
        });

        it.each([
            ['an IV of the wrong size', { iv: crypto.randomBytes(16) }],
            ['a short tag', { tag: crypto.randomBytes(8) }],
        ])(
            'reports a damaged v2 value with %s as ciphertext, so reading it fails instead of returning it as data',
            (_label, override) => {
                const parts = v2Parts();
                const envelope = [
                    'v2',
                    parts.keyIdB64,
                    (override.iv || parts.iv).toString('base64'),
                    parts.ciphertext.toString('base64'),
                    (override.tag || parts.tag).toString('base64'),
                    parts.encryptedKey,
                ].join(':');

                expect(getEnvelopeVersion(envelope)).toBe('v2');
                expect(() => parseEnvelope(envelope)).toThrow(
                    /Malformed v2 ciphertext envelope/
                );
            }
        );

        it.each([
            ['plaintext', 'plain_text'],
            ['a value with colons', 'a:b:c:d'],
            [
                'a URL with userinfo and a port',
                'https://user:pass@example.com:8443/x',
            ],
            [
                'six parts that are not v2',
                'keyId:longer:data:with:colons:enckey',
            ],
            ['a short v2-looking value', 'v2:a:b:c:d:e'],
            ['v1 as a prefix', `v1:${b64('k')}:${'A'.repeat(60)}`],
            ['v0 as a prefix', `v0:${b64('k')}:${'A'.repeat(60)}`],
            ['an empty string', ''],
            ['null', null],
            ['an object', {}],
            ['a number', 42],
        ])('does not take %s for ciphertext', (_label, value) => {
            expect(getEnvelopeVersion(value)).toBeNull();
            expect(isEncryptedEnvelope(value)).toBe(false);
        });
    });

    it('throws a clear error when parsing a value that is not an envelope', () => {
        expect(() => parseEnvelope('plain_text')).toThrow(
            /not a Frigg ciphertext envelope/
        );
    });
});
