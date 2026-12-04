const crypto = require('crypto');
const { parseAesKey, describeAesKey } = require('./key-material');

describe('AES master key material', () => {
    const bytes = crypto.randomBytes(32);

    describe('parseAesKey()', () => {
        it('decodes 64 hex characters (openssl rand -hex 32) to 32 bytes', () => {
            const hex = bytes.toString('hex');

            const parsed = parseAesKey(hex);

            expect(parsed.key).toEqual(bytes);
            expect(parsed.format).toBe('hex');
            expect(parsed.strength).toBe('full');
        });

        it('accepts upper-case hex', () => {
            const hex = bytes.toString('hex').toUpperCase();

            expect(parseAesKey(hex).key).toEqual(bytes);
        });

        it('decodes base64 of 32 bytes (openssl rand -base64 32)', () => {
            const b64 = bytes.toString('base64');

            const parsed = parseAesKey(b64);

            expect(parsed.key).toEqual(bytes);
            expect(parsed.format).toBe('base64');
            expect(parsed.strength).toBe('full');
        });

        it('keeps a legacy 32-character key as its UTF-8 bytes, as aes-256-ctr used it', () => {
            const legacy = 'test-aes-key-that-is-32-bytes!!!';

            const parsed = parseAesKey(legacy);

            expect(parsed.key).toEqual(Buffer.from(legacy, 'utf8'));
            expect(parsed.format).toBe('legacy');
            expect(parsed.strength).toBe('legacy');
        });

        it('treats the old documented `openssl rand -hex 16` output as a legacy key', () => {
            const hex16 = crypto.randomBytes(16).toString('hex');

            const parsed = parseAesKey(hex16);

            expect(parsed.strength).toBe('legacy');
            expect(parsed.key).toEqual(Buffer.from(hex16, 'utf8'));
        });

        it('returns a 32-byte key in every format', () => {
            for (const value of [
                bytes.toString('hex'),
                bytes.toString('base64'),
                'x'.repeat(32),
            ]) {
                expect(parseAesKey(value).key).toHaveLength(32);
            }
        });

        it.each([
            ['too short', 'short-key'],
            ['33 characters', 'x'.repeat(33)],
            ['63 hex characters', 'a'.repeat(63)],
            ['64 non-hex characters', 'z'.repeat(64)],
            ['base64 of 16 bytes', crypto.randomBytes(16).toString('base64')],
        ])('rejects a key that is %s', (_label, value) => {
            expect(() => parseAesKey(value)).toThrow(/openssl rand -hex 32/);
        });

        it('does not put the key value in the error message', () => {
            const secret = 'not-a-valid-key-but-still-secret';

            expect(() => parseAesKey(`${secret}!`)).toThrow(
                expect.objectContaining({
                    message: expect.not.stringContaining(secret),
                })
            );
        });

        it.each([
            ['undefined', undefined],
            ['null', null],
            ['an empty string', ''],
        ])('reports a key that is %s as not set', (_label, value) => {
            expect(() => parseAesKey(value)).toThrow(/AES_KEY is not set/);
        });

        it('names the variable in the error', () => {
            expect(() =>
                parseAesKey(undefined, { name: 'DEPRECATED_AES_KEY' })
            ).toThrow(/DEPRECATED_AES_KEY is not set/);
            expect(() =>
                parseAesKey('bad', { name: 'DEPRECATED_AES_KEY' })
            ).toThrow(/DEPRECATED_AES_KEY/);
        });
    });

    describe('describeAesKey()', () => {
        it('reports the format and strength without throwing', () => {
            expect(describeAesKey(bytes.toString('hex'))).toEqual({
                valid: true,
                format: 'hex',
                strength: 'full',
            });
            expect(describeAesKey('x'.repeat(32))).toEqual({
                valid: true,
                format: 'legacy',
                strength: 'legacy',
            });
            expect(describeAesKey('short')).toEqual({ valid: false });
            expect(describeAesKey(undefined)).toEqual({ valid: false });
        });
    });
});
