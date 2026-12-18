const { checkIntegrations } = require('../checks/integrations');

class FakeApi {
    static requesterType = 'oauth2';
}

const moduleDefinition = () => ({
    moduleName: 'acme',
    API: FakeApi,
    requiredAuthMethods: {
        getToken: async () => {},
        getEntityDetails: async () => {},
        getCredentialDetails: async () => {},
        testAuthRequest: async () => {},
        apiPropertiesToPersist: { credential: [], entity: [] },
    },
});

function integrationClass(definition) {
    return class Integration {
        static Definition = definition;
    };
}

const goodIntegration = () =>
    integrationClass({
        name: 'acme',
        version: '1.0.0',
        modules: { acme: { definition: moduleDefinition() } },
    });

const codes = (issues) =>
    issues.map((i) => `${i.severity}:${i.code}:${i.pointer}`);

describe('checkIntegrations', () => {
    it('accepts a well-formed integration class', () => {
        expect(
            checkIntegrations({ integrations: [goodIntegration()] })
        ).toEqual([]);
    });

    it('warns when the app lists no integrations', () => {
        expect(codes(checkIntegrations({ integrations: [] }))).toEqual([
            'warning:no-integrations:/integrations',
        ]);
    });

    it('rejects an entry that is not a class', () => {
        expect(
            codes(
                checkIntegrations({
                    integrations: [{ Definition: { name: 'x' } }],
                })
            )
        ).toEqual(['error:integration-not-a-class:/integrations/0']);
    });

    it('rejects a class without a static Definition', () => {
        class Bare {}
        expect(codes(checkIntegrations({ integrations: [Bare] }))).toEqual([
            'error:integration-definition-missing:/integrations/0/Definition',
        ]);
    });

    it('requires a valid name and modules, and warns on a missing version', () => {
        const Cls = integrationClass({ name: '1 bad name' });
        expect(codes(checkIntegrations({ integrations: [Cls] }))).toEqual([
            'error:integration-name-invalid:/integrations/0/Definition/name',
            'warning:integration-version-missing:/integrations/0/Definition/version',
            'error:integration-modules-missing:/integrations/0/Definition/modules',
        ]);
    });

    it('reports duplicate integration names', () => {
        expect(
            codes(
                checkIntegrations({
                    integrations: [goodIntegration(), goodIntegration()],
                })
            )
        ).toEqual([
            'error:integration-name-duplicate:/integrations/1/Definition/name',
        ]);
    });

    const named = (name, extra = {}) =>
        integrationClass({
            name,
            version: '1.0.0',
            modules: { acme: { definition: moduleDefinition() } },
            ...extra,
        });

    it('accepts a hyphenated name', () => {
        expect(
            checkIntegrations({ integrations: [named('meta-leads')] })
        ).toEqual([]);
    });

    it.each(['meta-', 'a--b', 'a-_b'])('rejects the name %s', (name) => {
        expect(
            codes(checkIntegrations({ integrations: [named(name)] }))
        ).toEqual([
            'error:integration-name-invalid:/integrations/0/Definition/name',
        ]);
    });

    it('reports names that derive the same queue logical id', () => {
        const issues = checkIntegrations({
            integrations: [named('meta-leads'), named('metaLeads')],
        });
        expect(codes(issues)).toEqual([
            'error:integration-name-collision:/integrations/1/Definition/name',
        ]);
        expect(issues[0].message).toContain('MetaLeadsQueue');
    });

    it('reports a name that takes a Frigg queue', () => {
        const issues = checkIntegrations({
            integrations: [named('admin-script')],
        });
        // Both the queue logical id and the queue URL env key are Frigg's.
        expect(codes(issues)).toEqual([
            'error:integration-name-collision:/integrations/0/Definition/name',
            'error:integration-name-collision:/integrations/0/Definition/name',
        ]);
        expect(issues[1].message).toContain('ADMIN_SCRIPT_QUEUE_URL');
        expect(issues[0].message).toContain('AdminScriptQueue');
    });

    it('reports an integration named auth, which would replace the auth router', () => {
        const issues = checkIntegrations({ integrations: [named('auth')] });
        expect(codes(issues)).toEqual([
            'error:integration-name-collision:/integrations/0/Definition/name',
        ]);
        expect(issues[0].message).toContain('a Frigg function');
    });

    it('reports a name that makes a Lambda handler too long', () => {
        expect(
            codes(
                checkIntegrations({
                    integrations: [named('a'.repeat(26), { webhooks: true })],
                })
            )
        ).toEqual([
            'error:integration-name-too-long:/integrations/0/Definition/name',
        ]);
    });

    it('checks module definitions the way Module.validateDefinition does', () => {
        const definition = moduleDefinition();
        delete definition.requiredAuthMethods.getToken;
        delete definition.moduleName;
        const Cls = integrationClass({
            name: 'acme',
            version: '1',
            modules: { acme: { definition }, other: {} },
        });

        expect(codes(checkIntegrations({ integrations: [Cls] }))).toEqual([
            'error:module-name-missing:/integrations/0/Definition/modules/acme/definition/moduleName',
            'error:module-auth-method-missing:/integrations/0/Definition/modules/acme/definition/requiredAuthMethods/getToken',
            'error:module-definition-missing:/integrations/0/Definition/modules/other/definition',
        ]);
    });

    it('does not require getToken for non-OAuth2 modules', () => {
        const definition = moduleDefinition();
        definition.API = class {
            static requesterType = 'apiKey';
        };
        delete definition.requiredAuthMethods.getToken;
        const Cls = integrationClass({
            name: 'acme',
            version: '1',
            modules: { acme: { definition } },
        });

        expect(checkIntegrations({ integrations: [Cls] })).toEqual([]);
    });

    it('warns that a module rateLimit is not applied', () => {
        const definition = {
            ...moduleDefinition(),
            rateLimit: { requests: 10, period: 'second' },
        };
        const Cls = integrationClass({
            name: 'acme',
            version: '1',
            modules: { acme: { definition } },
        });

        expect(codes(checkIntegrations({ integrations: [Cls] }))).toEqual([
            'warning:module-rate-limit-ignored:/integrations/0/Definition/modules/acme/definition/rateLimit',
        ]);
    });
});
