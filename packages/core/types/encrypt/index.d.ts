declare module "@friggframework/encrypt" {
  export class Cryptor {
    constructor(params: { shouldUseAws?: boolean });
    /** Encrypts as envelope v2 (AES-256-GCM, 256-bit data key). */
    encrypt(plaintext: string): Promise<string>;
    /** Decrypts every envelope version this release knows (v2 and legacy v1). */
    decrypt(ciphertext: string): Promise<string>;
    /**
     * True when a stored value should be rewritten with encrypt(): a legacy v1
     * value, or (AES mode) a v2 value under a key id other than AES_KEY_ID.
     */
    needsReencryption(value: unknown): boolean;
    /** 'v2', or 'v1' while FRIGG_ENCRYPTION_WRITE_VERSION=v1 (upgrade deploy). */
    getWriteVersion(): 'v1' | 'v2';
  }
}
