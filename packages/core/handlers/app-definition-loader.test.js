const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

jest.mock('@friggframework/core/utils', () => ({
    findNearestBackendPackageJson: jest.fn(),
}));

const { findNearestBackendPackageJson } = require('@friggframework/core/utils');
const { loadAppDefinition } = require('./app-definition-loader');
const { isDeniedKey } = require('../logs/redact');
const { createMemorySink } = require('../logs');

function writeBackend(definition) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frigg-app-def-'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"backend"}');
    fs.writeFileSync(
        path.join(dir, 'index.js'),
        `module.exports = { Definition: ${JSON.stringify(definition)} };`
    );
    findNearestBackendPackageJson.mockReturnValue(path.join(dir, 'package.json'));
    return dir;
}

describe('loadAppDefinition', () => {
    const dirs = [];

    afterEach(() => {
        for (const dir of dirs.splice(0)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    describe('adopter JWT startup validation (ADR-056 §2)', () => {
        it('throws at load when adopterJwt is enabled without jwksUri or secret', () => {
            dirs.push(
                writeBackend({
                    integrations: [],
                    user: { authModes: { adopterJwt: true }, jwtConfig: { issuer: 'x' } },
                })
            );

            expect(() => loadAppDefinition()).toThrow(/neither jwksUri nor secret/);
        });

        it('throws at load when adopterJwt is enabled with no jwtConfig at all', () => {
            dirs.push(
                writeBackend({ integrations: [], user: { authModes: { adopterJwt: true } } })
            );

            expect(() => loadAppDefinition()).toThrow(/neither jwksUri nor secret/);
        });

        it('loads when adopterJwt is enabled with a jwksUri', () => {
            const user = {
                authModes: { adopterJwt: true },
                jwtConfig: {
                    jwksUri: 'https://login.example.com/jwks.json',
                    audience: 'frigg-api',
                },
            };
            dirs.push(writeBackend({ integrations: [], user }));

            expect(loadAppDefinition().userConfig).toMatchObject(user);
        });

        it('loads an app that never enabled adopterJwt, even with a stray empty jwtConfig', () => {
            dirs.push(writeBackend({ integrations: [], user: { jwtConfig: {} } }));

            expect(() => loadAppDefinition()).not.toThrow();
        });
    });

    it('returns managementApi from the app definition (ADR-053)', () => {
        const managementApi = { v1: false, proxy: { enable: true } };
        dirs.push(writeBackend({ integrations: [], managementApi }));

        expect(loadAppDefinition().managementApi).toMatchObject(managementApi);
    });

    it('defaults managementApi to an empty object', () => {
        dirs.push(writeBackend({ integrations: [] }));

        expect(loadAppDefinition().managementApi).toEqual({});
    });

    it('returns logging from the app definition', () => {
        const logging = { level: 'DEBUG', logGroup: { retentionInDays: 30 } };
        dirs.push(writeBackend({ integrations: [], logging }));

        expect(loadAppDefinition().logging).toEqual(logging);
    });

    it('defaults logging to null', () => {
        dirs.push(writeBackend({ integrations: [] }));

        expect(loadAppDefinition().logging).toBeNull();
    });

    it('registers module credential fields and custom schema leaves as denied log keys', () => {
        expect(isDeniedKey('acmePinCode')).toBe(false);
        expect(isDeniedKey('ledgerPin')).toBe(false);
        dirs.push(
            writeBackend({
                integrations: [
                    {
                        Definition: {
                            modules: {
                                acme: {
                                    definition: {
                                        encryption: { credentialFields: ['acme_pin_code'] },
                                    },
                                },
                            },
                        },
                    },
                ],
                encryption: { schema: { Ledger: { fields: ['data.ledger_pin'] } } },
            })
        );

        loadAppDefinition();

        expect(isDeniedKey('acmePinCode')).toBe(true);
        expect(isDeniedKey('ledgerPin')).toBe(true);
    });

    it('applies the schema user defaults so POST /user/login works (ADR-051)', () => {
        dirs.push(writeBackend({ integrations: [], user: { usePassword: true } }));

        expect(loadAppDefinition().userConfig).toEqual({
            usePassword: true,
            primary: 'individual',
            individualUserRequired: true,
            organizationUserRequired: false,
            strictUserValidation: false,
        });
    });

    it('gives an app without a user block the default user config instead of null', () => {
        dirs.push(writeBackend({ integrations: [] }));

        expect(loadAppDefinition().userConfig).toEqual(
            expect.objectContaining({
                individualUserRequired: true,
                usePassword: false,
            })
        );
    });

    it('keeps user values the app sets', () => {
        dirs.push(
            writeBackend({
                integrations: [],
                user: { individualUserRequired: false, organizationUserRequired: true },
            })
        );

        expect(loadAppDefinition().userConfig).toEqual(
            expect.objectContaining({
                individualUserRequired: false,
                organizationUserRequired: true,
            })
        );
    });

    it('still loads when an integration has an unexpected shape', () => {
        dirs.push(writeBackend({ integrations: [{}], encryption: { schema: 'x' } }));

        expect(loadAppDefinition().integrations).toEqual([{}]);
    });

    it('keeps record-contract keys and warns once per ignored key', () => {
        const sink = createMemorySink();
        const definition = {
            integrations: [
                {
                    Definition: {
                        modules: {
                            acme: {
                                definition: {
                                    encryption: {
                                        credentialFields: ['user_id', 'domain', 'account_id'],
                                    },
                                },
                            },
                        },
                    },
                },
            ],
        };
        dirs.push(writeBackend(definition));
        loadAppDefinition();
        dirs.push(writeBackend(definition));
        loadAppDefinition();

        expect(isDeniedKey('userId')).toBe(false);
        expect(isDeniedKey('accountId')).toBe(true);
        const warnings = sink.records.filter(
            (r) => r.eventName === 'frigg.logger.denied_key_ignored'
        );
        expect(warnings).toEqual([
            expect.objectContaining({ level: 'WARN', key: 'user_id' }),
        ]);
    });
});
