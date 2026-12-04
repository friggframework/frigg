/**
 * Checks whether a TLS endpoint accepts hybrid post-quantum key exchange.
 *
 * The client offers only the hybrid group X25519MLKEM768 (X25519 + ML-KEM-768,
 * FIPS 203) and only TLS 1.3. A server that accepts the group completes the
 * handshake. A server that knows only classical groups, or has no TLS 1.3,
 * answers with a TLS alert.
 *
 * In TLS 1.3 the client checks the certificate after the server has accepted a
 * key share, so a certificate error still means "accepted".
 *
 * The check connects directly. It does not use HTTPS_PROXY, and a
 * TLS-intercepting proxy on the path is what it then measures.
 */

const net = require('net');
const nodeTls = require('tls');

const HYBRID_POST_QUANTUM_GROUP = 'X25519MLKEM768';
const DEFAULT_TIMEOUT_MS = 10000;

const UNREACHABLE_CODES = new Set([
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'EHOSTUNREACH',
    'ENETUNREACH',
]);

/**
 * @param {string} value an https:// or wss:// URL, a host, or host:port
 * @returns {{ host: string, port: number }}
 */
function parseEndpoint(value) {
    const text = String(value || '').trim();
    if (!text) {
        throw new Error(
            'Give an endpoint: an https:// URL, a host, or host:port.'
        );
    }
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
    const url = new URL(hasScheme ? text : `https://${text}`);
    if (url.protocol !== 'https:' && url.protocol !== 'wss:') {
        throw new Error(
            `"${text}" does not use TLS. Give an https:// or wss:// URL.`
        );
    }
    return {
        // URL keeps the brackets of an IPv6 address ("[::1]").
        host: url.hostname.replace(/^\[(.*)\]$/, '$1'),
        port: url.port ? Number(url.port) : 443,
    };
}

function describeError(error) {
    const code = error && error.code ? `${error.code}: ` : '';
    return `${code}${error && error.message ? error.message : String(error)}`;
}

/**
 * A TLS alert from the server, or a key share the client cannot use (a
 * HelloRetryRequest that asks for a classical group), means "no hybrid group".
 */
function isRefusal(error) {
    const code = String((error && error.code) || '');
    return (
        code.startsWith('ERR_SSL_') &&
        (code.includes('ALERT') || code.includes('KEY_SHARE'))
    );
}

function isCertificateError(error) {
    // Node reports certificate problems with OpenSSL X509 verify codes, for
    // example CERT_HAS_EXPIRED, DEPTH_ZERO_SELF_SIGNED_CERT,
    // UNABLE_TO_VERIFY_LEAF_SIGNATURE or ERR_TLS_CERT_ALTNAME_INVALID.
    const code = String((error && error.code) || '');
    return (
        code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
        /CERT|UNABLE_TO_(GET|VERIFY|DECRYPT|DECODE)|SELF_SIGNED/.test(code)
    );
}

function canOfferGroup(tlsModule) {
    try {
        tlsModule.createSecureContext({ ecdhCurve: HYBRID_POST_QUANTUM_GROUP });
        return true;
    } catch {
        return false;
    }
}

/**
 * @param {object} params
 * @param {string} params.host
 * @param {number} [params.port=443]
 * @param {number} [params.timeoutMs=10000]
 * @param {object} [params.tlsOptions] extra tls.connect options (for example `ca`)
 * @param {object} [params.tlsModule] Node's tls module (injectable for tests)
 * @returns {Promise<{host: string, port: number, result: 'accepted'|'refused'|'unreachable'|'unsupported-client'|'error', tlsVersion?: string, certificateError?: string, detail?: string}>}
 */
function checkPostQuantumTls({
    host,
    port = 443,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    tlsOptions = {},
    tlsModule = nodeTls,
}) {
    const base = { host, port };

    if (!canOfferGroup(tlsModule)) {
        return Promise.resolve({
            ...base,
            result: 'unsupported-client',
            detail:
                `This Node.js (${process.version}, OpenSSL ` +
                `${process.versions.openssl}) cannot offer ` +
                `${HYBRID_POST_QUANTUM_GROUP}. Run the check with OpenSSL 3.5 ` +
                'or later: Node.js 22.20 or later, or Node.js 24.5 or later.',
        });
    }

    return new Promise((resolve) => {
        let settled = false;
        let socket;
        const finish = (outcome) => {
            if (settled) return;
            settled = true;
            if (socket) socket.destroy();
            resolve({ ...base, ...outcome });
        };

        socket = tlsModule.connect({
            ...tlsOptions,
            host,
            port,
            // RFC 6066: SNI carries host names only, never IP addresses.
            ...(net.isIP(host) ? {} : { servername: host }),
            ecdhCurve: HYBRID_POST_QUANTUM_GROUP,
            minVersion: 'TLSv1.3',
        });

        socket.setTimeout(timeoutMs, () =>
            finish({
                result: 'unreachable',
                detail: `No TLS handshake within ${timeoutMs} ms.`,
            })
        );

        socket.on('secureConnect', () =>
            finish({ result: 'accepted', tlsVersion: socket.getProtocol() })
        );

        socket.on('error', (error) => {
            if (isRefusal(error)) {
                finish({
                    result: 'refused',
                    detail:
                        `The server refused ${HYBRID_POST_QUANTUM_GROUP} over ` +
                        'TLS 1.3, so clients get classical key exchange only ' +
                        `(${error.code}: ${error.reason || 'TLS alert'}).`,
                });
            } else if (isCertificateError(error)) {
                finish({
                    result: 'accepted',
                    tlsVersion: 'TLSv1.3',
                    certificateError: describeError(error),
                });
            } else if (error && error.code === 'ECONNRESET') {
                // A reset needs an open TCP connection (a refused one is
                // ECONNREFUSED), so the server or a device on the path
                // dropped the handshake.
                finish({
                    result: 'error',
                    detail:
                        'The connection closed during the TLS handshake. A ' +
                        'firewall or proxy that cannot handle the larger ' +
                        'post-quantum ClientHello (over 1 KB) can cause this. ' +
                        `(${describeError(error)})`,
                });
            } else if (UNREACHABLE_CODES.has(error && error.code)) {
                finish({ result: 'unreachable', detail: describeError(error) });
            } else {
                finish({ result: 'error', detail: describeError(error) });
            }
        });
    });
}

module.exports = {
    checkPostQuantumTls,
    parseEndpoint,
    HYBRID_POST_QUANTUM_GROUP,
};
