const {
    DocumentDBEncryptionService,
} = require('../documentdb-encryption-service');
const {
    registerCustomSchema,
    resetCustomSchema,
    registerEncryptionOptOut,
    resetEncryptionOptOut,
} = require('../encryption/encryption-schema-registry');

// The service only treats values in the Cryptor envelope format
// (keyId:iv:ciphertext:encryptedKey, all base64, > 50 chars) as encrypted,
// so the mock cryptor emits that shape with the plaintext as the ciphertext.
const MOCK_KEY_ID = Buffer.from('mock-key-id').toString('base64');
const MOCK_IV = Buffer.from('mock-iv-1234').toString('base64');
const MOCK_ENC_KEY = Buffer.from('mock-encrypted-data-key').toString('base64');
const enc = (plaintext) =>
    `${MOCK_KEY_ID}:${MOCK_IV}:${Buffer.from(plaintext).toString(
        'base64'
    )}:${MOCK_ENC_KEY}`;

describe('DocumentDBEncryptionService', () => {
    let service;
    let mockCryptor;

    beforeEach(() => {
        // Create mock cryptor with predictable behavior
        mockCryptor = {
            encrypt: jest.fn(async (val) => {
                const stringVal =
                    typeof val === 'string' ? val : JSON.stringify(val);
                return enc(stringVal);
            }),
            decrypt: jest.fn(async (val) => {
                const parts = val.split(':');
                if (parts.length !== 4 || parts[0] !== MOCK_KEY_ID) {
                    throw new Error('Invalid encrypted format');
                }
                return Buffer.from(parts[2], 'base64').toString();
            }),
        };

        // User.username is not a core field; apps opt in via
        // appDefinition.encryption.schema, which these tests rely on.
        registerCustomSchema({ User: { fields: ['username'] } });

        // Create service with mock cryptor
        service = new DocumentDBEncryptionService({ cryptor: mockCryptor });
    });

    afterEach(() => {
        resetCustomSchema();
    });

    describe('encryptFields', () => {
        it('encrypts User.username (custom field)', async () => {
            const doc = { username: 'test@example.com', type: 'INDIVIDUAL' };

            const encrypted = await service.encryptFields('User', doc);

            expect(encrypted.username).toBe(enc('test@example.com'));
            expect(encrypted.type).toBe('INDIVIDUAL'); // Non-encrypted field unchanged
        });

        it('encrypts User.hashword (core field)', async () => {
            const doc = { hashword: 'hashed_password', type: 'INDIVIDUAL' };

            const encrypted = await service.encryptFields('User', doc);

            expect(encrypted.hashword).toBe(enc('hashed_password'));
            expect(encrypted.type).toBe('INDIVIDUAL');
        });

        it('encrypts both core and custom fields', async () => {
            const doc = {
                username: 'test@example.com',
                hashword: 'hashed',
                type: 'INDIVIDUAL',
            };

            const encrypted = await service.encryptFields('User', doc);

            expect(encrypted.username).toBe(enc('test@example.com'));
            expect(encrypted.hashword).toBe(enc('hashed'));
            expect(encrypted.type).toBe('INDIVIDUAL');
        });

        it('returns document unchanged if no encrypted fields', async () => {
            const doc = { type: 'INDIVIDUAL', email: 'test@example.com' };

            const result = await service.encryptFields('UnknownModel', doc);

            expect(result).toEqual(doc);
            expect(mockCryptor.encrypt).not.toHaveBeenCalled();
        });

        it('returns document unchanged if encryption disabled', async () => {
            const disabledService = new DocumentDBEncryptionService();
            disabledService.enabled = false;
            disabledService.cryptor = mockCryptor;

            const doc = { username: 'test@example.com' };
            const result = await disabledService.encryptFields('User', doc);

            expect(result.username).toBe('test@example.com'); // Not encrypted
            expect(mockCryptor.encrypt).not.toHaveBeenCalled();
        });

        it('handles nested field encryption (Credential.data.access_token)', async () => {
            const doc = {
                userId: '12345',
                data: {
                    access_token: 'secret_token',
                    refresh_token: 'refresh_secret',
                    other_field: 'not_encrypted',
                },
            };

            const encrypted = await service.encryptFields('Credential', doc);

            expect(encrypted.data.access_token).toBe(enc('secret_token'));
            expect(encrypted.data.refresh_token).toBe(enc('refresh_secret'));
            expect(encrypted.data.other_field).toBe('not_encrypted');
            expect(encrypted.userId).toBe('12345');
        });

        it('does not mutate original document', async () => {
            const doc = { username: 'test@example.com', type: 'INDIVIDUAL' };
            const originalUsername = doc.username;

            await service.encryptFields('User', doc);

            // Original should be unchanged
            expect(doc.username).toBe(originalUsername);
        });

        it('handles null/undefined document gracefully', async () => {
            expect(await service.encryptFields('User', null)).toBeNull();
            expect(
                await service.encryptFields('User', undefined)
            ).toBeUndefined();
        });

        it('handles empty object', async () => {
            const result = await service.encryptFields('User', {});
            expect(result).toEqual({});
        });

        it('skips fields that are already encrypted', async () => {
            const doc = {
                username:
                    'YWVzLWtleS0x:TXlJVkhlcmU=:QWN0dWFsQ2lwaGVy:RW5jcnlwdGVk', // Already encrypted format
                hashword: 'plain_text',
            };

            const encrypted = await service.encryptFields('User', doc);

            // Already encrypted field should not be re-encrypted
            expect(encrypted.username).toBe(
                'YWVzLWtleS0x:TXlJVkhlcmU=:QWN0dWFsQ2lwaGVy:RW5jcnlwdGVk'
            );
            // Plain field should be encrypted
            expect(encrypted.hashword).toBe(enc('plain_text'));
        });
    });

    describe('write-side opt-out', () => {
        afterEach(() => {
            resetEncryptionOptOut();
        });

        it('writes a field the app opted out of encryption as plain data', async () => {
            registerEncryptionOptOut({ IntegrationMapping: ['mapping'] });
            const doc = { integrationId: 'i1', mapping: { externalId: '1' } };

            const encrypted = await service.encryptFields(
                'IntegrationMapping',
                doc
            );

            expect(encrypted.mapping).toEqual({ externalId: '1' });
            expect(mockCryptor.encrypt).not.toHaveBeenCalled();
        });
    });

    describe('decryptFields', () => {
        it('decrypts User.username (custom field)', async () => {
            const doc = {
                username: enc('test@example.com'),
                type: 'INDIVIDUAL',
            };

            const decrypted = await service.decryptFields('User', doc);

            expect(decrypted.username).toBe('test@example.com');
            expect(decrypted.type).toBe('INDIVIDUAL');
        });

        it('decrypts User.hashword (core field)', async () => {
            const doc = { hashword: enc('hashed_password') };

            const decrypted = await service.decryptFields('User', doc);

            expect(decrypted.hashword).toBe('hashed_password');
        });

        it('round-trips encryption and decryption', async () => {
            const original = {
                username: 'test@example.com',
                hashword: 'hashed',
                type: 'INDIVIDUAL',
            };

            const encrypted = await service.encryptFields('User', original);
            const decrypted = await service.decryptFields('User', encrypted);

            expect(decrypted).toEqual(original);
        });

        it('handles nested field decryption', async () => {
            const doc = {
                userId: '12345',
                data: {
                    access_token: enc('secret_token'),
                    refresh_token: enc('refresh_token'),
                },
            };

            const decrypted = await service.decryptFields('Credential', doc);

            expect(decrypted.data.access_token).toBe('secret_token');
            expect(decrypted.data.refresh_token).toBe('refresh_token');
        });

        it('does not mutate original document', async () => {
            const doc = { username: enc('test@example.com') };
            const originalUsername = doc.username;

            await service.decryptFields('User', doc);

            expect(doc.username).toBe(originalUsername);
        });

        it('handles null/undefined document gracefully', async () => {
            expect(await service.decryptFields('User', null)).toBeNull();
            expect(
                await service.decryptFields('User', undefined)
            ).toBeUndefined();
        });

        it('returns document unchanged if encryption disabled', async () => {
            const disabledService = new DocumentDBEncryptionService();
            disabledService.enabled = false;
            disabledService.cryptor = mockCryptor;

            const doc = { username: enc('test@example.com') };
            const result = await disabledService.decryptFields('User', doc);

            expect(result.username).toBe(enc('test@example.com')); // Not decrypted
            expect(mockCryptor.decrypt).not.toHaveBeenCalled();
        });

        it('skips non-encrypted values', async () => {
            const doc = {
                username: 'plain_text', // Not in encrypted format
                hashword: enc('hashed'),
            };

            const decrypted = await service.decryptFields('User', doc);

            expect(decrypted.username).toBe('plain_text'); // Unchanged
            expect(decrypted.hashword).toBe('hashed'); // Decrypted
        });
    });

    describe('_isEncryptedValue', () => {
        it('identifies encrypted format (4 colon-separated base64 parts)', () => {
            const encrypted =
                'YWVzLWtleS0x:TXlJVkhlcmU=:QWN0dWFsQ2lwaGVy:RW5jcnlwdGVkS2V5SGVyZVdpdGhMb25nQmFzZTY0U3RyaW5n';
            expect(service._isEncryptedValue(encrypted)).toBe(true);
        });

        it('rejects plain text', () => {
            expect(service._isEncryptedValue('plain_text')).toBe(false);
        });

        it('rejects values with wrong number of colons', () => {
            expect(service._isEncryptedValue('part1:part2:part3')).toBe(false); // Only 3 parts
            expect(
                service._isEncryptedValue('part1:part2:part3:part4:part5')
            ).toBe(false); // 5 parts
        });

        it('rejects short values (< 50 chars)', () => {
            expect(service._isEncryptedValue('a:b:c:d')).toBe(false); // Only 7 chars
            expect(service._isEncryptedValue('YWE=:YmI=:Y2M=:ZGQ=')).toBe(
                false
            ); // 23 chars, too short
        });

        it('rejects non-base64 characters', () => {
            expect(
                service._isEncryptedValue(
                    'inv@lid:ch@rs:in:b@se64characterstomakeitlongenough'
                )
            ).toBe(false);
        });

        it('rejects empty strings', () => {
            expect(service._isEncryptedValue('')).toBe(false);
        });

        it('rejects non-string values', () => {
            expect(service._isEncryptedValue(null)).toBe(false);
            expect(service._isEncryptedValue(undefined)).toBe(false);
            expect(service._isEncryptedValue(123)).toBe(false);
            expect(service._isEncryptedValue({})).toBe(false);
            expect(service._isEncryptedValue([])).toBe(false);
        });

        it('accepts valid encrypted value with minimum length', () => {
            // Minimum valid: 4 parts, all base64, total > 50 chars
            const valid =
                'YWVzLWtleS0x:TXlJVkhlcmU=:QWN0dWFsQ2lwaGVy:RW5jcnlwdGVkS2V5';
            expect(valid.length).toBeGreaterThan(50);
            expect(service._isEncryptedValue(valid)).toBe(true);
        });
    });

    describe('edge cases', () => {
        it('handles Date objects in document', async () => {
            const date = new Date('2025-01-13');
            const doc = { username: 'test@example.com', createdAt: date };

            const encrypted = await service.encryptFields('User', doc);

            expect(encrypted.username).toBe(enc('test@example.com'));
            expect(encrypted.createdAt).toEqual(date); // Date preserved
        });

        it('handles deeply nested objects', async () => {
            const doc = {
                data: {
                    level1: {
                        level2: {
                            access_token: 'secret',
                        },
                    },
                },
            };

            // Note: Current implementation only handles 'data.access_token', not deeper nesting
            // This test documents current behavior
            const encrypted = await service.encryptFields('Credential', doc);

            // Should not encrypt deeply nested (not in schema)
            expect(encrypted.data.level1.level2.access_token).toBe('secret');
        });

        it('handles array values in document', async () => {
            const doc = {
                username: 'test@example.com',
                tags: ['tag1', 'tag2'],
            };

            const encrypted = await service.encryptFields('User', doc);

            expect(encrypted.username).toBe(enc('test@example.com'));
            expect(encrypted.tags).toEqual(['tag1', 'tag2']); // Array preserved
        });
    });

    describe('error handling', () => {
        it('throws on encryption failure', async () => {
            mockCryptor.encrypt.mockRejectedValueOnce(
                new Error('Encryption failed')
            );

            const doc = { username: 'test@example.com' };

            await expect(service.encryptFields('User', doc)).rejects.toThrow(
                'Encryption failed'
            );
        });

        it('throws on decryption failure', async () => {
            mockCryptor.decrypt.mockRejectedValueOnce(
                new Error('Decryption failed')
            );

            const doc = { username: enc('test@example.com') };

            await expect(service.decryptFields('User', doc)).rejects.toThrow(
                'Decryption failed'
            );
        });
    });

    describe('configuration from the environment', () => {
        const ENV_KEYS = [
            'AWS_LAMBDA_FUNCTION_NAME',
            'LAMBDA_TASK_ROOT',
            'AWS_EXECUTION_ENV',
            'IS_OFFLINE',
            'IS_LOCAL',
            'JEST_WORKER_ID',
            'STAGE',
            'NODE_ENV',
            'KMS_KEY_ARN',
            'AES_KEY_ID',
            'AES_KEY',
            'FRIGG_ENCRYPTION_DISABLED',
        ];
        let savedEnv;

        beforeEach(() => {
            savedEnv = Object.fromEntries(
                ENV_KEYS.map((key) => [key, process.env[key]])
            );
            for (const key of ENV_KEYS) delete process.env[key];
        });

        afterEach(() => {
            for (const [key, value] of Object.entries(savedEnv)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        });

        it('refuses to construct when deployed with no key, even on STAGE=dev', () => {
            process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-app-dev-auth';
            process.env.STAGE = 'dev';

            expect(() => new DocumentDBEncryptionService()).toThrow(
                /No field-level encryption key/
            );
        });

        it('encrypts when deployed with a KMS key on STAGE=dev', () => {
            process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-app-dev-auth';
            process.env.STAGE = 'dev';
            process.env.KMS_KEY_ARN = 'arn:aws:kms:us-east-1:123456789012:key/abc';

            const envService = new DocumentDBEncryptionService();

            expect(envService.enabled).toBe(true);
            expect(envService.cryptor.shouldUseAws).toBe(true);
        });

        it('stays disabled under frigg start on STAGE=dev', () => {
            process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-app-dev-auth';
            process.env.IS_OFFLINE = 'true';
            process.env.STAGE = 'dev';

            const envService = new DocumentDBEncryptionService();

            expect(envService.enabled).toBe(false);
        });
    });
});
