/**
 * AES master key material (AES_KEY, DEPRECATED_AES_KEY).
 *
 * AES-256 needs 32 bytes of key. Accepted encodings:
 *   - 64 hex characters:       openssl rand -hex 32     (full 256 bits)
 *   - base64 of 32 bytes:      openssl rand -base64 32  (full 256 bits)
 *   - legacy 32 characters:    the UTF-8 bytes of the string, which is what
 *     aes-256-ctr used before envelope v2. Frigg's docs used to say
 *     `openssl rand -hex 16`, which gives 32 hex characters: 32 bytes of key
 *     but only 128 bits of entropy. Still accepted so existing data reads.
 *
 * The encodings cannot overlap: a legacy key is 32 bytes long, a hex key is
 * 64 characters and a base64 key is 44 characters.
 *
 * Errors never contain the key value.
 */

const KEY_BYTES = 32;
const HEX_KEY = /^[0-9a-fA-F]{64}$/;
const BASE64_KEY = /^[A-Za-z0-9+/]{43}=$/;

const GENERATE_HINT =
    'Generate one with `openssl rand -hex 32` (64 hex characters) or `openssl rand -base64 32`.';

function describeAesKey(value) {
    if (typeof value !== 'string' || value.length === 0) {
        return { valid: false };
    }
    if (HEX_KEY.test(value)) {
        return { valid: true, format: 'hex', strength: 'full' };
    }
    if (
        BASE64_KEY.test(value) &&
        Buffer.from(value, 'base64').length === KEY_BYTES
    ) {
        return { valid: true, format: 'base64', strength: 'full' };
    }
    if (Buffer.byteLength(value, 'utf8') === KEY_BYTES) {
        return { valid: true, format: 'legacy', strength: 'legacy' };
    }
    return { valid: false };
}

/**
 * @param {string|null|undefined} value
 * @param {{ name?: string }} [options] variable name for error messages
 * @returns {{ key: Buffer, format: 'hex'|'base64'|'legacy', strength: 'full'|'legacy' }}
 */
function parseAesKey(value, { name = 'AES_KEY' } = {}) {
    if (value === undefined || value === null || value === '') {
        throw new Error(`${name} is not set. ${GENERATE_HINT}`);
    }
    const description = describeAesKey(value);
    if (!description.valid) {
        throw new Error(
            `${name} must be 32 random bytes as 64 hex characters or base64 ` +
                `(a legacy 32-character key is also accepted); the value has ` +
                `${
                    typeof value === 'string' ? value.length : 0
                } characters. ${GENERATE_HINT}`
        );
    }
    const encoding = { hex: 'hex', base64: 'base64', legacy: 'utf8' }[
        description.format
    ];
    return {
        key: Buffer.from(value, encoding),
        format: description.format,
        strength: description.strength,
    };
}

module.exports = { parseAesKey, describeAesKey, KEY_BYTES };
