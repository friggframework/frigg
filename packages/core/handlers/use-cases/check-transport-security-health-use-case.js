const nodeTls = require('tls');

/**
 * The hybrid key exchange group (X25519 + ML-KEM-768, FIPS 203) that TLS 1.3
 * clients and servers use for post-quantum key agreement. AWS endpoints such
 * as KMS, Secrets Manager and S3 accept it.
 */
const HYBRID_POST_QUANTUM_GROUP = 'X25519MLKEM768';

/** OpenSSL 3.5 is the first release that offers the group by default. */
const FIRST_DEFAULT_OPENSSL = { major: 3, minor: 5 };

const UPGRADE_RECOMMENDATION =
    'Outbound TLS from this runtime uses classical key exchange only. Use a ' +
    'runtime with OpenSSL 3.5 or later (Node.js 22.20 or later, or Node.js 24) ' +
    `to get hybrid post-quantum key exchange (${HYBRID_POST_QUANTUM_GROUP}) ` +
    'on outbound TLS.';

function parseOpensslVersion(version) {
    const match = /^(\d+)\.(\d+)/.exec(String(version || ''));
    if (!match) return null;
    return { major: Number(match[1]), minor: Number(match[2]) };
}

function isAtLeast(version, minimum) {
    if (!version) return false;
    if (version.major !== minimum.major) return version.major > minimum.major;
    return version.minor >= minimum.minor;
}

/**
 * Reports whether outbound TLS from this runtime offers hybrid post-quantum
 * key exchange. Every outbound call goes through Node's TLS stack (AWS SDK
 * calls to KMS, S3 and SQS, and API module calls through node-fetch), so the
 * answer covers all of them. The peer still decides which group it uses.
 *
 * The check is local and cheap: it asks OpenSSL to accept the group and reads
 * the default curve list. It makes no network call.
 *
 * A missing group is a warning, not a failure: the app still works, and the
 * fix is a runtime upgrade.
 */
class CheckTransportSecurityHealthUseCase {
    /**
     * @param {Object} [params]
     * @param {Object} [params.tlsModule] - Node's `tls` module (injectable for tests)
     * @param {Object} [params.versions] - `process.versions`
     * @param {string} [params.nodeVersion] - `process.version`
     */
    constructor({
        tlsModule = nodeTls,
        versions = process.versions,
        nodeVersion = process.version,
    } = {}) {
        this.tls = tlsModule;
        this.versions = versions || {};
        this.nodeVersion = nodeVersion;
    }

    execute() {
        const opensslVersion = this.versions.openssl || null;
        const defaultEcdhCurve = this.tls.DEFAULT_ECDH_CURVE;
        const supported = this._isGroupSupported(HYBRID_POST_QUANTUM_GROUP);
        const offeredByDefault =
            supported &&
            this._isOfferedByDefault(defaultEcdhCurve, opensslVersion);

        const result = {
            status: offeredByDefault ? 'healthy' : 'warning',
            nodeVersion: this.nodeVersion,
            opensslVersion,
            defaultEcdhCurve,
            postQuantumKeyExchange: {
                group: HYBRID_POST_QUANTUM_GROUP,
                supported,
                offeredByDefault,
            },
        };

        if (!offeredByDefault) {
            result.recommendation = this._recommendation(
                supported,
                defaultEcdhCurve
            );
        }

        return result;
    }

    /** OpenSSL refuses a group it does not know ("Failed to set ECDH curve"). */
    _isGroupSupported(group) {
        try {
            this.tls.createSecureContext({ ecdhCurve: group });
            return true;
        } catch {
            return false;
        }
    }

    _isOfferedByDefault(defaultEcdhCurve, opensslVersion) {
        if (!defaultEcdhCurve || defaultEcdhCurve === 'auto') {
            return isAtLeast(
                parseOpensslVersion(opensslVersion),
                FIRST_DEFAULT_OPENSSL
            );
        }
        return String(defaultEcdhCurve)
            .split(':')
            .map((name) => name.trim().toLowerCase())
            .includes(HYBRID_POST_QUANTUM_GROUP.toLowerCase());
    }

    _recommendation(supported, defaultEcdhCurve) {
        const isOverridden = defaultEcdhCurve && defaultEcdhCurve !== 'auto';
        if (supported && isOverridden) {
            return (
                `tls.DEFAULT_ECDH_CURVE is set to "${defaultEcdhCurve}", which ` +
                `does not include ${HYBRID_POST_QUANTUM_GROUP}. Put ` +
                `${HYBRID_POST_QUANTUM_GROUP} first in the list, or remove the ` +
                'override.'
            );
        }
        return UPGRADE_RECOMMENDATION;
    }
}

module.exports = {
    CheckTransportSecurityHealthUseCase,
    HYBRID_POST_QUANTUM_GROUP,
};
