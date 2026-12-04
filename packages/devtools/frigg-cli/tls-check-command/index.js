/**
 * `frigg tls-check <endpoint...>`: tells you whether each endpoint accepts
 * hybrid post-quantum TLS key exchange (X25519MLKEM768).
 *
 * Use it on a deployed Frigg API (the API Gateway URL or a CloudFront URL in
 * front of it), on AWS endpoints, or on a partner API.
 *
 * Exit codes: 0 all endpoints accept the group, 1 at least one does not (or
 * a value is not a TLS endpoint), 2 this Node.js cannot offer the group.
 */

const chalk = require('chalk');
const {
    checkPostQuantumTls,
    parseEndpoint,
    HYBRID_POST_QUANTUM_GROUP,
} = require('./check-post-quantum-tls');

const DEFAULT_TIMEOUT_MS = 10000;

function formatResult(entry) {
    const target = `${entry.host}:${entry.port}`;
    switch (entry.result) {
        case 'accepted': {
            const lines = [
                `${chalk.green(
                    '✔'
                )} ${target} accepts ${HYBRID_POST_QUANTUM_GROUP} (${
                    entry.tlsVersion || 'TLSv1.3'
                })`,
            ];
            if (entry.certificateError) {
                lines.push(
                    chalk.yellow(
                        `  ! The certificate is not trusted: ${entry.certificateError}`
                    )
                );
            }
            return lines.join('\n');
        }
        case 'refused':
            return `${chalk.red('✖')} ${target} ${entry.detail}`;
        case 'unsupported-client':
            return `${chalk.red('✖')} ${target} not checked. ${entry.detail}`;
        default:
            return `${chalk.red('✖')} ${target} ${entry.result}: ${
                entry.detail
            }`;
    }
}

/**
 * @param {string[]} endpoints https:// or wss:// URLs, hosts, or host:port
 * @param {object} [options]
 * @param {boolean} [options.json] print JSON
 * @param {string|number} [options.timeout] handshake timeout in ms
 * @param {object} [deps] injectable for tests
 */
async function tlsCheckCommand(
    endpoints = [],
    options = {},
    { check = checkPostQuantumTls, log = console.log } = {}
) {
    if (!endpoints || endpoints.length === 0) {
        log(
            chalk.red(
                'Give at least one endpoint, for example: frigg tls-check https://abc123.execute-api.us-east-1.amazonaws.com'
            )
        );
        process.exitCode = 1;
        return { group: HYBRID_POST_QUANTUM_GROUP, results: [] };
    }

    const timeoutMs =
        options.timeout === undefined
            ? DEFAULT_TIMEOUT_MS
            : Number(options.timeout);
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
        log(
            chalk.red(
                `--timeout must be a whole number of milliseconds above 0 (got "${options.timeout}").`
            )
        );
        process.exitCode = 1;
        return { group: HYBRID_POST_QUANTUM_GROUP, results: [] };
    }
    const results = [];
    for (const value of endpoints) {
        let target;
        try {
            target = parseEndpoint(value);
        } catch (error) {
            results.push({
                endpoint: value,
                result: 'error',
                detail: error.message,
            });
            continue;
        }
        results.push(await check({ ...target, timeoutMs }));
    }

    const report = { group: HYBRID_POST_QUANTUM_GROUP, results };

    if (options.json) {
        log(JSON.stringify(report, null, 2));
    } else {
        log(
            chalk.bold(
                `Hybrid post-quantum TLS check (${HYBRID_POST_QUANTUM_GROUP}, TLS 1.3)`
            )
        );
        for (const entry of results) {
            log(
                entry.endpoint
                    ? `${chalk.red('✖')} ${entry.endpoint}: ${entry.detail}`
                    : formatResult(entry)
            );
        }
        const accepted = results.filter(
            (entry) => entry.result === 'accepted'
        ).length;
        log(
            `${accepted} of ${results.length} endpoints accept ${HYBRID_POST_QUANTUM_GROUP}.`
        );
    }

    if (results.some((entry) => entry.result === 'unsupported-client')) {
        process.exitCode = 2;
    } else if (results.some((entry) => entry.result !== 'accepted')) {
        process.exitCode = 1;
    }
    return report;
}

module.exports = { tlsCheckCommand };
