/**
 * Ciphertext envelope versions through the Prisma extension, with a real AES
 * Cryptor and a full-strength AES_KEY:
 * - new values are written as v2 (AES-256-GCM);
 * - v1 values (aes-256-ctr, written before v2) still read;
 * - a changed v2 value fails the read instead of returning data;
 * - a v2 value given on write is not encrypted again.
 */
const crypto = require('crypto');
const { createEncryptionExtension } = require('../prisma-encryption-extension');
const { Cryptor } = require('../../../encrypt/Cryptor');

const LEGACY_KEY = '12345678901234567890123456789012';
const HEX_KEY = crypto.randomBytes(32).toString('hex');

/** A v1 value exactly as Cryptor wrote it before v2, AES mode. */
function legacyV1(plaintext, masterKey, keyId) {
    const ctr = (text, key) => {
        const iv = crypto.randomBytes(16);
        const cipher = crypto.createCipheriv('aes-256-ctr', key, iv);
        return `${iv.toString('hex')}:${cipher.update(
            text,
            'utf8',
            'hex'
        )}${cipher.final('hex')}`;
    };
    const dataKey = crypto.randomBytes(32).toString('hex').slice(0, 32);
    return [
        Buffer.from(keyId).toString('base64'),
        ctr(plaintext, dataKey),
        Buffer.from(ctr(dataKey, masterKey)).toString('base64'),
    ].join(':');
}

describe('Prisma encryption extension with v1 and v2 envelopes', () => {
    const originalEnv = { ...process.env };
    let extension;
    let stored;

    const run = (operation, model, args, row) =>
        extension.query.$allModels[operation]({
            model,
            args,
            query: async (finalArgs) => {
                stored = finalArgs;
                return row === undefined
                    ? finalArgs.data ?? finalArgs.create
                    : row;
            },
        });

    beforeEach(() => {
        // After a rotation: the legacy key is deprecated, a 256-bit key is current.
        process.env.AES_KEY_ID = 'key-2026';
        process.env.AES_KEY = HEX_KEY;
        process.env.DEPRECATED_AES_KEY_ID = 'key-legacy';
        process.env.DEPRECATED_AES_KEY = LEGACY_KEY;
        extension = createEncryptionExtension({
            cryptor: new Cryptor({ shouldUseAws: false }),
            enabled: true,
        });
    });

    afterEach(() => {
        process.env = { ...originalEnv };
    });

    it('writes new values as v2 envelopes', async () => {
        await run('create', 'Credential', {
            data: { data: { access_token: 'token-1' } },
        });

        expect(stored.data.data.access_token).toMatch(/^v2:/);
        expect(stored.data.data.access_token.split(':')).toHaveLength(6);
    });

    it('reads a row that holds both v1 and v2 values', async () => {
        await run('create', 'Credential', {
            data: { data: { refresh_token: 'refresh-v2' } },
        });
        const row = {
            id: 'c1',
            data: {
                access_token: legacyV1(
                    JSON.stringify('access-v1'),
                    LEGACY_KEY,
                    'key-legacy'
                ),
                refresh_token: stored.data.data.refresh_token,
                domain: 'example.com',
            },
        };

        const result = await run(
            'findUnique',
            'Credential',
            { where: { id: 'c1' } },
            row
        );

        expect(result.data).toEqual({
            access_token: 'access-v1',
            refresh_token: 'refresh-v2',
            domain: 'example.com',
        });
    });

    it('reads a raw v1 string written before values were JSON-encoded', async () => {
        const row = {
            id: 'u1',
            hashword: legacyV1('$2b$10$hash', LEGACY_KEY, 'key-legacy'),
        };

        const result = await run(
            'findUnique',
            'User',
            { where: { id: 'u1' } },
            row
        );

        expect(result.hashword).toBe('$2b$10$hash');
    });

    it('fails the read when a v2 value was changed', async () => {
        await run('create', 'User', { data: { hashword: 'secret-hash' } });
        const parts = stored.data.hashword.split(':');
        const ciphertext = Buffer.from(parts[3], 'base64');
        ciphertext[0] ^= 0x01;
        parts[3] = ciphertext.toString('base64');

        await expect(
            run(
                'findUnique',
                'User',
                { where: { id: 'u1' } },
                { id: 'u1', hashword: parts.join(':') }
            )
        ).rejects.toThrow(/failed authentication/);
    });

    it('does not encrypt a v2 value again on write', async () => {
        await run('create', 'User', { data: { hashword: 'secret-hash' } });
        const ciphertext = stored.data.hashword;

        await run(
            'update',
            'User',
            { where: { id: 'u1' }, data: { hashword: ciphertext } },
            {
                id: 'u1',
                hashword: ciphertext,
            }
        );

        expect(stored.data.hashword).toBe(ciphertext);
    });
});
