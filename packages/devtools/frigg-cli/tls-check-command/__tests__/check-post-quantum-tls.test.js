const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { execFileSync } = require('child_process');
const {
    checkPostQuantumTls,
    parseEndpoint,
    HYBRID_POST_QUANTUM_GROUP,
} = require('../check-post-quantum-tls');

/** A fake tls module whose socket emits one event on the next tick. */
function fakeTls({ event, error, protocol = 'TLSv1.3', supported = true }) {
    const sockets = [];
    return {
        sockets,
        createSecureContext: jest.fn(() => {
            if (!supported) throw new Error('Failed to set ECDH curve');
            return {};
        }),
        connect: jest.fn(() => {
            const socket = new EventEmitter();
            socket.getProtocol = () => protocol;
            socket.setTimeout = jest.fn((ms, onTimeout) => {
                socket.onTimeout = onTimeout;
            });
            socket.destroy = jest.fn();
            sockets.push(socket);
            process.nextTick(() => {
                if (event === 'timeout') socket.onTimeout();
                else if (event === 'error') socket.emit('error', error);
                else socket.emit('secureConnect');
            });
            return socket;
        }),
    };
}

const codedError = (code, message = code) =>
    Object.assign(new Error(message), { code });

describe('parseEndpoint', () => {
    it('reads host and port from an https URL', () => {
        expect(
            parseEndpoint(
                'https://abc.execute-api.us-east-1.amazonaws.com/prod/health'
            )
        ).toEqual({
            host: 'abc.execute-api.us-east-1.amazonaws.com',
            port: 443,
        });
    });

    it('accepts a bare host and a host with a port', () => {
        expect(parseEndpoint('kms.us-east-1.amazonaws.com')).toEqual({
            host: 'kms.us-east-1.amazonaws.com',
            port: 443,
        });
        expect(parseEndpoint('example.com:8443')).toEqual({
            host: 'example.com',
            port: 8443,
        });
    });

    it('accepts wss URLs (WebSocket APIs)', () => {
        expect(parseEndpoint('wss://ws.example.com/dev')).toEqual({
            host: 'ws.example.com',
            port: 443,
        });
    });

    it('reads an IPv6 address without the URL brackets', () => {
        expect(parseEndpoint('https://[::1]:8443/x')).toEqual({
            host: '::1',
            port: 8443,
        });
        expect(parseEndpoint('[2001:db8::1]')).toEqual({
            host: '2001:db8::1',
            port: 443,
        });
    });

    it('refuses plain http, because there is no TLS to check', () => {
        expect(() => parseEndpoint('http://example.com')).toThrow(/https/);
    });

    it('refuses an empty value', () => {
        expect(() => parseEndpoint('')).toThrow();
    });
});

describe('checkPostQuantumTls', () => {
    it('offers only the hybrid group, over TLS 1.3, with SNI', async () => {
        const tlsModule = fakeTls({ event: 'secureConnect' });

        await checkPostQuantumTls({
            host: 'api.example.com',
            port: 443,
            tlsModule,
        });

        expect(HYBRID_POST_QUANTUM_GROUP).toBe('X25519MLKEM768');
        expect(tlsModule.connect).toHaveBeenCalledWith(
            expect.objectContaining({
                host: 'api.example.com',
                port: 443,
                servername: 'api.example.com',
                ecdhCurve: 'X25519MLKEM768',
                minVersion: 'TLSv1.3',
            })
        );
        expect(tlsModule.sockets[0].destroy).toHaveBeenCalled();
    });

    it('sends no SNI for an IP address (RFC 6066)', async () => {
        const tlsModule = fakeTls({ event: 'secureConnect' });

        await checkPostQuantumTls({ host: '127.0.0.1', port: 9443, tlsModule });

        expect(tlsModule.connect.mock.calls[0][0]).not.toHaveProperty(
            'servername'
        );
    });

    it('gives a short refusal reason, not the full OpenSSL error text', async () => {
        const error = codedError(
            'ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE',
            '80E8:error:0A000410:SSL routines:ssl3_read_bytes:ssl/tls alert handshake failure:../deps/openssl/ssl/record/rec_layer_s3.c:918:SSL alert number 40\n'
        );
        error.reason = 'ssl/tls alert handshake failure';

        const result = await checkPostQuantumTls({
            host: 'api.example.com',
            port: 443,
            tlsModule: fakeTls({ event: 'error', error }),
        });

        expect(result.detail).toBe(
            'The server refused X25519MLKEM768 over TLS 1.3, so clients get classical key exchange only ' +
                '(ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE: ssl/tls alert handshake failure).'
        );
    });

    it('reports accepted when the handshake completes', async () => {
        const result = await checkPostQuantumTls({
            host: 'api.example.com',
            port: 443,
            tlsModule: fakeTls({ event: 'secureConnect' }),
        });

        expect(result).toEqual({
            host: 'api.example.com',
            port: 443,
            result: 'accepted',
            tlsVersion: 'TLSv1.3',
        });
    });

    it.each([
        'ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE', // OpenSSL 3.5
        'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE', // older OpenSSL
        'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION', // server has no TLS 1.3
        'ERR_SSL_BAD_KEY_SHARE', // HelloRetryRequest for a classical group
    ])('reports refused for the TLS alert %s', async (code) => {
        const result = await checkPostQuantumTls({
            host: 'api.example.com',
            port: 443,
            tlsModule: fakeTls({ event: 'error', error: codedError(code) }),
        });

        expect(result.result).toBe('refused');
        expect(result.detail).toMatch(/classical/);
    });

    it('reports accepted with a certificate error, because TLS 1.3 checks the certificate after the key exchange', async () => {
        const result = await checkPostQuantumTls({
            host: 'api.example.com',
            port: 443,
            tlsModule: fakeTls({
                event: 'error',
                error: codedError(
                    'DEPTH_ZERO_SELF_SIGNED_CERT',
                    'self-signed certificate'
                ),
            }),
        });

        expect(result.result).toBe('accepted');
        expect(result.certificateError).toBe(
            'DEPTH_ZERO_SELF_SIGNED_CERT: self-signed certificate'
        );
    });

    it.each(['ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH'])(
        'reports unreachable for %s',
        async (code) => {
            const result = await checkPostQuantumTls({
                host: 'api.example.com',
                port: 443,
                tlsModule: fakeTls({ event: 'error', error: codedError(code) }),
            });

            expect(result.result).toBe('unreachable');
            expect(result.detail).toContain(code);
        }
    );

    it('reports error, with a middlebox hint, when the connection closes during the handshake', async () => {
        // ECONNRESET needs an open TCP connection (a refused one is ECONNREFUSED).
        const tlsModule = fakeTls({
            event: 'error',
            error: codedError(
                'ECONNRESET',
                'Client network socket disconnected before secure TLS connection was established'
            ),
        });

        const result = await checkPostQuantumTls({
            host: 'api.example.com',
            port: 443,
            tlsModule,
        });

        expect(result.result).toBe('error');
        expect(result.detail).toMatch(/during the TLS handshake/);
        expect(result.detail).toMatch(/ClientHello/);
    });

    it('reports unreachable after the timeout and destroys the socket', async () => {
        const tlsModule = fakeTls({ event: 'timeout' });

        const result = await checkPostQuantumTls({
            host: 'api.example.com',
            port: 443,
            timeoutMs: 1234,
            tlsModule,
        });

        expect(tlsModule.sockets[0].setTimeout).toHaveBeenCalledWith(
            1234,
            expect.any(Function)
        );
        expect(result.result).toBe('unreachable');
        expect(result.detail).toMatch(/1234 ms/);
        expect(tlsModule.sockets[0].destroy).toHaveBeenCalled();
    });

    it('reports error for any other failure', async () => {
        const result = await checkPostQuantumTls({
            host: 'api.example.com',
            port: 443,
            tlsModule: fakeTls({
                event: 'error',
                error: codedError('ERR_SOMETHING_ELSE', 'odd'),
            }),
        });

        expect(result.result).toBe('error');
        expect(result.detail).toBe('ERR_SOMETHING_ELSE: odd');
    });

    it('reports unsupported-client and does not connect when this Node.js cannot offer the group', async () => {
        const tlsModule = fakeTls({ event: 'secureConnect', supported: false });

        const result = await checkPostQuantumTls({
            host: 'api.example.com',
            port: 443,
            tlsModule,
        });

        expect(result.result).toBe('unsupported-client');
        expect(result.detail).toMatch(/OpenSSL 3\.5/);
        expect(tlsModule.connect).not.toHaveBeenCalled();
    });
});

/**
 * Real handshakes against local servers. They need the openssl CLI (for a
 * throwaway certificate) and a Node.js that knows the group.
 */
function canRunRealHandshakes() {
    try {
        tls.createSecureContext({ ecdhCurve: 'X25519MLKEM768' });
        execFileSync('openssl', ['version'], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
}

const describeReal = canRunRealHandshakes() ? describe : describe.skip;

describeReal('checkPostQuantumTls against real local TLS servers', () => {
    let dir;
    let key;
    let cert;

    beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frigg-tls-check-'));
        execFileSync(
            'openssl',
            [
                'req',
                '-x509',
                '-newkey',
                'ec',
                '-pkeyopt',
                'ec_paramgen_curve:P-256',
                '-nodes',
                '-keyout',
                path.join(dir, 'key.pem'),
                '-out',
                path.join(dir, 'cert.pem'),
                '-days',
                '1',
                '-subj',
                '/CN=localhost',
                '-addext',
                'subjectAltName=DNS:localhost',
            ],
            { stdio: 'ignore' }
        );
        key = fs.readFileSync(path.join(dir, 'key.pem'));
        cert = fs.readFileSync(path.join(dir, 'cert.pem'));
    });

    afterAll(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    async function withServer(serverOptions, run) {
        const server = tls.createServer(
            { key, cert, ...serverOptions },
            (socket) => socket.end()
        );
        server.on('tlsClientError', () => {});
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
            return await run(server.address().port);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    }

    it('accepted: a server with the default OpenSSL 3.5 groups', async () => {
        const result = await withServer({}, (port) =>
            checkPostQuantumTls({
                host: 'localhost',
                port,
                tlsOptions: { ca: cert },
            })
        );

        expect(result).toEqual(
            expect.objectContaining({
                result: 'accepted',
                tlsVersion: 'TLSv1.3',
            })
        );
        expect(result).not.toHaveProperty('certificateError');
    });

    it('refused: a server that allows only classical groups', async () => {
        const result = await withServer({ ecdhCurve: 'X25519:P-256' }, (port) =>
            checkPostQuantumTls({
                host: 'localhost',
                port,
                tlsOptions: { ca: cert },
            })
        );

        expect(result.result).toBe('refused');
    });

    it('refused: a server without TLS 1.3', async () => {
        const result = await withServer({ maxVersion: 'TLSv1.2' }, (port) =>
            checkPostQuantumTls({
                host: 'localhost',
                port,
                tlsOptions: { ca: cert },
            })
        );

        expect(result.result).toBe('refused');
    });

    it('accepted with a certificate error: an untrusted certificate', async () => {
        const result = await withServer({}, (port) =>
            checkPostQuantumTls({ host: 'localhost', port })
        );

        expect(result.result).toBe('accepted');
        expect(result.certificateError).toMatch(/self-signed/);
    });
});
