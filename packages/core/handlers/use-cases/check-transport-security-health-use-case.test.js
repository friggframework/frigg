const tls = require('tls');
const {
    CheckTransportSecurityHealthUseCase,
    HYBRID_POST_QUANTUM_GROUP,
} = require('./check-transport-security-health-use-case');

const acceptingTls = (defaultCurve = 'auto') => ({
    DEFAULT_ECDH_CURVE: defaultCurve,
    createSecureContext: jest.fn(() => ({})),
});

const rejectingTls = (defaultCurve = 'auto') => ({
    DEFAULT_ECDH_CURVE: defaultCurve,
    createSecureContext: jest.fn(() => {
        const error = new Error('Failed to set ECDH curve');
        error.code = 'ERR_CRYPTO_OPERATION_FAILED';
        throw error;
    }),
});

const build = ({ tlsModule, openssl = '3.5.9', nodeVersion = 'v22.23.5' }) =>
    new CheckTransportSecurityHealthUseCase({
        tlsModule,
        versions: { openssl },
        nodeVersion,
    });

describe('CheckTransportSecurityHealthUseCase', () => {
    it('names the hybrid ML-KEM group that TLS 1.3 clients use', () => {
        expect(HYBRID_POST_QUANTUM_GROUP).toBe('X25519MLKEM768');
    });

    it('is healthy when OpenSSL knows the group and the default curve list is OpenSSL default', () => {
        const tlsModule = acceptingTls('auto');

        const result = build({ tlsModule }).execute();

        expect(tlsModule.createSecureContext).toHaveBeenCalledWith({
            ecdhCurve: 'X25519MLKEM768',
        });
        expect(result).toEqual({
            status: 'healthy',
            nodeVersion: 'v22.23.5',
            opensslVersion: '3.5.9',
            defaultEcdhCurve: 'auto',
            postQuantumKeyExchange: {
                group: 'X25519MLKEM768',
                supported: true,
                offeredByDefault: true,
            },
        });
    });

    it('warns and recommends a newer runtime when OpenSSL does not know the group', () => {
        const result = build({
            tlsModule: rejectingTls('auto'),
            openssl: '3.0.15+quic',
            nodeVersion: 'v20.19.0',
        }).execute();

        expect(result.status).toBe('warning');
        expect(result.opensslVersion).toBe('3.0.15+quic');
        expect(result.postQuantumKeyExchange).toEqual({
            group: 'X25519MLKEM768',
            supported: false,
            offeredByDefault: false,
        });
        expect(result.recommendation).toMatch(/OpenSSL 3\.5/);
        expect(result.recommendation).toMatch(/Node\.js 22\.20/);
    });

    it('does not count the OpenSSL default list as post-quantum before OpenSSL 3.5', () => {
        // A provider can add the group to an older OpenSSL, but its default
        // key shares stay classical.
        const result = build({
            tlsModule: acceptingTls('auto'),
            openssl: '3.4.1',
        }).execute();

        expect(result.status).toBe('warning');
        expect(result.postQuantumKeyExchange.supported).toBe(true);
        expect(result.postQuantumKeyExchange.offeredByDefault).toBe(false);
    });

    it('warns when tls.DEFAULT_ECDH_CURVE is overridden without the group', () => {
        const result = build({
            tlsModule: acceptingTls('X25519:P-256'),
        }).execute();

        expect(result.status).toBe('warning');
        expect(result.defaultEcdhCurve).toBe('X25519:P-256');
        expect(result.postQuantumKeyExchange.offeredByDefault).toBe(false);
        expect(result.recommendation).toMatch(/DEFAULT_ECDH_CURVE/);
        expect(result.recommendation).toMatch(/X25519MLKEM768/);
    });

    it('is healthy when an override lists the group, in any letter case', () => {
        const result = build({
            tlsModule: acceptingTls('x25519mlkem768:X25519:P-256'),
        }).execute();

        expect(result.status).toBe('healthy');
        expect(result.postQuantumKeyExchange.offeredByDefault).toBe(true);
        expect(result).not.toHaveProperty('recommendation');
    });

    it('warns when tls.DEFAULT_MAX_VERSION is below TLS 1.3, which the hybrid group needs', () => {
        const tlsModule = { ...acceptingTls('auto'), DEFAULT_MAX_VERSION: 'TLSv1.2' };

        const result = build({ tlsModule }).execute();

        expect(result.status).toBe('warning');
        expect(result.postQuantumKeyExchange.offeredByDefault).toBe(false);
        expect(result.recommendation).toMatch(/DEFAULT_MAX_VERSION/);
        expect(result.recommendation).toMatch(/TLS 1\.3/);
    });

    it('names the first Node.js 24 release with OpenSSL 3.5 in the upgrade advice', () => {
        const result = build({ tlsModule: rejectingTls('auto'), openssl: '3.0.15+quic' }).execute();

        expect(result.recommendation).toMatch(/Node\.js 24\.5 or later/);
    });

    it('does not throw on an OpenSSL version it cannot parse', () => {
        const result = build({
            tlsModule: acceptingTls('auto'),
            openssl: null,
        }).execute();

        expect(result.status).toBe('warning');
        expect(result.opensslVersion).toBeNull();
        expect(result.postQuantumKeyExchange.offeredByDefault).toBe(false);
    });

    it('does not rethrow an unexpected error from createSecureContext', () => {
        const tlsModule = {
            DEFAULT_ECDH_CURVE: 'auto',
            createSecureContext: () => {
                throw new TypeError('boom');
            },
        };

        const result = build({ tlsModule }).execute();

        expect(result.status).toBe('warning');
        expect(result.postQuantumKeyExchange.supported).toBe(false);
    });

    it('agrees with the real TLS stack of this runtime', () => {
        let accepted = true;
        try {
            tls.createSecureContext({ ecdhCurve: 'X25519MLKEM768' });
        } catch {
            accepted = false;
        }

        const result = new CheckTransportSecurityHealthUseCase().execute();

        expect(result.nodeVersion).toBe(process.version);
        expect(result.opensslVersion).toBe(process.versions.openssl);
        expect(result.postQuantumKeyExchange.supported).toBe(accepted);
    });
});
