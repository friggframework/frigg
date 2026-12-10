/**
 * Recognises values produced by Cryptor.encrypt(), in every envelope version
 * (see ../../encrypt/envelope.js):
 *   v1 (legacy):  keyId:iv:ciphertext:encryptedKey
 *   v2 (current): v2:keyId:iv:ciphertext:tag:encryptedKey
 * A later version marker (v3, ...) is also reported as encrypted, so a value
 * written by a newer Frigg is never mistaken for plaintext.
 *
 * Shared by the Prisma (FieldEncryptionService) and DocumentDB paths so a
 * plaintext value that happens to contain colons (`a:b:c:d`, a URL with
 * userinfo and a port) is never mistaken for ciphertext: on write it gets
 * encrypted, on read it is returned as plaintext.
 */
const {
    isEncryptedEnvelope,
    getEnvelopeVersion,
} = require('../../encrypt/envelope');

module.exports = { isEncryptedEnvelope, getEnvelopeVersion };
