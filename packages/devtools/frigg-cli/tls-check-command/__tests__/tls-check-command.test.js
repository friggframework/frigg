const { tlsCheckCommand } = require('..');

const stripAnsi = (text) => text.replace(/\u001b\[[0-9;]*m/g, '');

function run(endpoints, options, results) {
    const lines = [];
    const check = jest.fn(async ({ host, port }) => ({
        host,
        port,
        ...results[host],
    }));
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    return tlsCheckCommand(endpoints, options, {
        check,
        log: (line) => lines.push(stripAnsi(String(line))),
    }).then((report) => {
        const exitCode = process.exitCode;
        process.exitCode = previousExitCode;
        return { report, lines, check, exitCode };
    });
}

describe('frigg tls-check', () => {
    it('checks every endpoint and exits 0 when all accept the hybrid group', async () => {
        const { lines, check, exitCode } = await run(
            ['https://d111.cloudfront.net/api', 'kms.us-east-1.amazonaws.com'],
            {},
            {
                'd111.cloudfront.net': {
                    result: 'accepted',
                    tlsVersion: 'TLSv1.3',
                },
                'kms.us-east-1.amazonaws.com': {
                    result: 'accepted',
                    tlsVersion: 'TLSv1.3',
                },
            }
        );

        expect(check).toHaveBeenCalledTimes(2);
        expect(check).toHaveBeenCalledWith(
            expect.objectContaining({
                host: 'd111.cloudfront.net',
                port: 443,
                timeoutMs: 10000,
            })
        );
        expect(exitCode).toBeUndefined();
        const text = lines.join('\n');
        expect(text).toMatch(
            /d111\.cloudfront\.net:443.*accepts X25519MLKEM768/
        );
        expect(text).toMatch(/2 of 2 endpoints accept/);
    });

    it('exits 1 and explains when an endpoint refuses the group', async () => {
        const { lines, exitCode } = await run(
            ['https://abc.execute-api.us-east-1.amazonaws.com/prod'],
            {},
            {
                'abc.execute-api.us-east-1.amazonaws.com': {
                    result: 'refused',
                    detail: 'The server refused X25519MLKEM768 over TLS 1.3, so clients get classical key exchange only.',
                },
            }
        );

        expect(exitCode).toBe(1);
        const text = lines.join('\n');
        expect(text).toMatch(/classical key exchange only/);
        expect(text).toMatch(/0 of 1 endpoints accept/);
    });

    it('shows a certificate warning but still counts the endpoint as accepted', async () => {
        const { lines, exitCode } = await run(
            ['internal.example.com'],
            {},
            {
                'internal.example.com': {
                    result: 'accepted',
                    tlsVersion: 'TLSv1.3',
                    certificateError:
                        'DEPTH_ZERO_SELF_SIGNED_CERT: self-signed certificate',
                },
            }
        );

        expect(exitCode).toBeUndefined();
        expect(lines.join('\n')).toMatch(/certificate.*self-signed/i);
    });

    it('exits 2 when this Node.js cannot offer the group', async () => {
        const { lines, exitCode } = await run(
            ['example.com'],
            {},
            {
                'example.com': {
                    result: 'unsupported-client',
                    detail: 'This Node.js cannot offer X25519MLKEM768.',
                },
            }
        );

        expect(exitCode).toBe(2);
        expect(lines.join('\n')).toMatch(/cannot offer/);
    });

    it('prints JSON with --json', async () => {
        const { lines, report } = await run(
            ['example.com'],
            { json: true },
            {
                'example.com': { result: 'accepted', tlsVersion: 'TLSv1.3' },
            }
        );

        const parsed = JSON.parse(lines.join('\n'));
        expect(parsed).toEqual(report);
        expect(parsed).toEqual({
            group: 'X25519MLKEM768',
            results: [
                {
                    host: 'example.com',
                    port: 443,
                    result: 'accepted',
                    tlsVersion: 'TLSv1.3',
                },
            ],
        });
    });

    it('passes --timeout to the check', async () => {
        const { check } = await run(
            ['example.com'],
            { timeout: '2500' },
            {
                'example.com': { result: 'accepted' },
            }
        );

        expect(check).toHaveBeenCalledWith(
            expect.objectContaining({ timeoutMs: 2500 })
        );
    });

    it.each(['-5', '0', 'abc', '1.5'])(
        'refuses the timeout %s with a clear message and exits 1',
        async (timeout) => {
            const { lines, check, exitCode } = await run(
                ['example.com'],
                { timeout },
                {}
            );

            expect(check).not.toHaveBeenCalled();
            expect(exitCode).toBe(1);
            expect(lines.join('\n')).toMatch(
                /--timeout must be a whole number of milliseconds/
            );
        }
    );

    it('reports a bad endpoint value without a stack trace and exits 1', async () => {
        const { lines, check, exitCode } = await run(
            ['http://plain.example.com'],
            {},
            {}
        );

        expect(check).not.toHaveBeenCalled();
        expect(exitCode).toBe(1);
        expect(lines.join('\n')).toMatch(/does not use TLS/);
    });

    it('asks for at least one endpoint', async () => {
        const { lines, exitCode } = await run([], {}, {});

        expect(exitCode).toBe(1);
        expect(lines.join('\n')).toMatch(/Give at least one endpoint/);
    });
});
