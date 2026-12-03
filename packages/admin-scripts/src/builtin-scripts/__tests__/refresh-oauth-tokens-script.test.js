const { RefreshOAuthTokensScript } = require('../refresh-oauth-tokens-script');

const integration = (id, type = 'crm') => ({
    id,
    status: 'ENABLED',
    config: { type },
});

/** A module whose API opted in to the proactive refresh (refreshBeforeExpiryMs > 0). */
function optedIn(credentialId, refreshAuth = jest.fn(async () => true)) {
    return {
        credential: credentialId ? { id: credentialId } : undefined,
        api: { refreshBeforeExpiryMs: 300_000, refreshAuth },
    };
}

/** A module with single-use refresh tokens: it never opted in. */
function notOptedIn() {
    return {
        api: {
            refreshBeforeExpiryMs: 0,
            refreshAuth: jest.fn(async () => true),
        },
    };
}

describe('RefreshOAuthTokensScript', () => {
    let instances;
    let context;
    let script;

    beforeEach(() => {
        instances = {
            i1: { modules: { crm: optedIn('c1'), books: notOptedIn() } },
            i2: { modules: { crm: optedIn('c2'), books: notOptedIn() } },
        };
        context = {
            log: jest.fn(),
            commands: {
                integrations: {
                    listIntegrations: jest.fn(async () => [
                        integration('i1'),
                        integration('i2'),
                    ]),
                },
            },
            instantiate: jest.fn(async (id) => instances[id] ?? null),
        };
        script = new RefreshOAuthTokensScript({ context });
    });

    it('is the built-in refresh-oauth-tokens script and hydrates integrations', () => {
        expect(RefreshOAuthTokensScript.Definition.name).toBe(
            'refresh-oauth-tokens'
        );
        expect(RefreshOAuthTokensScript.Definition.source).toBe('BUILTIN');
        expect(
            RefreshOAuthTokensScript.Definition.config
                .requireIntegrationInstance
        ).toBe(true);
    });

    it('refreshes the opted-in modules of every enabled integration', async () => {
        const report = await script.execute({});

        expect(
            context.commands.integrations.listIntegrations
        ).toHaveBeenCalledWith({ status: 'ENABLED' });
        expect(instances.i1.modules.crm.api.refreshAuth).toHaveBeenCalledTimes(
            1
        );
        expect(instances.i2.modules.crm.api.refreshAuth).toHaveBeenCalledTimes(
            1
        );
        expect(report).toMatchObject({
            dryRun: false,
            integrations: 2,
            credentials: 2,
            refreshed: 2,
            dead: 0,
            skipped: 0,
            failed: {},
        });
    });

    it('never refreshes a module that did not opt in, such as one with single-use refresh tokens', async () => {
        await script.execute({});

        expect(
            instances.i1.modules.books.api.refreshAuth
        ).not.toHaveBeenCalled();
        expect(
            instances.i2.modules.books.api.refreshAuth
        ).not.toHaveBeenCalled();
    });

    it('refreshes a credential that several integrations share only once', async () => {
        instances.i2.modules.crm = optedIn('c1');

        const report = await script.execute({});

        const calls =
            instances.i1.modules.crm.api.refreshAuth.mock.calls.length +
            instances.i2.modules.crm.api.refreshAuth.mock.calls.length;
        expect(calls).toBe(1);
        expect(report).toMatchObject({ credentials: 1, refreshed: 1 });
    });

    it('limits the run to one integration type when type is given', async () => {
        context.commands.integrations.listIntegrations = jest.fn(async () => [
            integration('i1', 'crm'),
            integration('i2', 'other'),
        ]);

        const report = await script.execute({ type: 'crm' });

        expect(context.instantiate).toHaveBeenCalledTimes(1);
        expect(context.instantiate).toHaveBeenCalledWith('i1');
        expect(report).toMatchObject({ integrations: 1, refreshed: 1 });
    });

    it('limits the run to one module when moduleKey is given', async () => {
        instances.i1.modules.other = optedIn('c9');

        const report = await script.execute({ moduleKey: 'crm' });

        expect(
            instances.i1.modules.other.api.refreshAuth
        ).not.toHaveBeenCalled();
        expect(report).toMatchObject({ credentials: 2, refreshed: 2 });
    });

    it('counts a rejected refresh as dead', async () => {
        instances.i2.modules.crm.api.refreshAuth = jest.fn(async () => false);

        const report = await script.execute({});

        expect(report).toMatchObject({ refreshed: 1, dead: 1 });
    });

    it('counts a transport failure by status and goes on', async () => {
        instances.i1.modules.crm.api.refreshAuth = jest.fn(async () => {
            const error = new Error(
                '[Frigg] Token refresh transport failure (status 503)'
            );
            error.statusCode = 503;
            throw error;
        });

        const report = await script.execute({});

        expect(report).toMatchObject({ refreshed: 1, failed: { 503: 1 } });
    });

    it('counts an integration that is gone or has no opted-in module as skipped', async () => {
        context.commands.integrations.listIntegrations = jest.fn(async () => [
            integration('i1'),
            integration('gone'),
            integration('i3'),
        ]);
        instances.i3 = { modules: { books: notOptedIn() } };

        const report = await script.execute({});

        expect(report).toMatchObject({
            integrations: 3,
            credentials: 1,
            refreshed: 1,
            skipped: 2,
        });
    });

    it('counts a failure to load an integration and goes on', async () => {
        context.instantiate = jest.fn(async (id) => {
            if (id === 'i1') throw new Error('db blip');
            return instances[id];
        });

        const report = await script.execute({});

        expect(report).toMatchObject({ refreshed: 1, failed: { load: 1 } });
    });

    it('refreshes nothing on a dry run', async () => {
        const report = await script.execute({ dryRun: true });

        expect(instances.i1.modules.crm.api.refreshAuth).not.toHaveBeenCalled();
        expect(report).toMatchObject({
            dryRun: true,
            credentials: 2,
            refreshed: 0,
        });
    });

    it('fails when the integrations cannot be listed', async () => {
        context.commands.integrations.listIntegrations = jest.fn(async () => ({
            error: 500,
            reason: 'db down',
        }));

        await expect(script.execute({})).rejects.toThrow('db down');
    });
});
