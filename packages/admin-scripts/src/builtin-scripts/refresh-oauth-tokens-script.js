const { AdminScriptBase } = require('../application/admin-script-base');

const NAME = 'refresh-oauth-tokens';
const REFRESHES_IN_FLIGHT = 5;

/**
 * Refreshes the OAuth access tokens of ENABLED integrations ahead of expiry,
 * once per credential. It only touches modules whose API opted in to the
 * proactive refresh (`refreshBeforeExpiryMs > 0`, see OAuth2Requester): a
 * provider with single-use refresh tokens never opts in, so its tokens are
 * never refreshed here. Turned on with `admin.includeBuiltinScripts`.
 */
class RefreshOAuthTokensScript extends AdminScriptBase {
    static Definition = {
        name: NAME,
        version: '1.0.0',
        description:
            'Refreshes the OAuth access token of every ENABLED integration module that opted in to the proactive refresh (refreshBeforeExpiryMs), once per credential, and stores the new token. Modules that did not opt in (for example single-use refresh tokens) are never refreshed. A refresh the provider rejects marks the credential invalid, as a 401 would. type / moduleKey narrow the run; dryRun lists the work and refreshes nothing.',
        source: 'BUILTIN',
        inputSchema: {
            type: 'object',
            properties: {
                dryRun: { type: 'boolean', default: false },
                type: { type: 'string' },
                moduleKey: { type: 'string' },
            },
        },
        config: { timeout: 900000, requireIntegrationInstance: true },
        display: { category: 'maintenance' },
    };

    async execute({ dryRun = false, type, moduleKey } = {}) {
        const enabled =
            await this.context.commands.integrations.listIntegrations({
                status: 'ENABLED',
            });
        if (enabled?.error) {
            throw new Error(
                `Could not list the integrations: ${enabled.reason}`
            );
        }
        const integrations = type
            ? enabled.filter(({ config }) => config?.type === type)
            : enabled;

        const report = {
            dryRun,
            integrations: integrations.length,
            credentials: 0,
            refreshed: 0,
            dead: 0,
            skipped: 0,
            failed: {},
        };
        const apis = await this._apisByCredential(
            integrations,
            moduleKey,
            report
        );
        report.credentials = apis.length;

        if (!dryRun) {
            for (
                let start = 0;
                start < apis.length;
                start += REFRESHES_IN_FLIGHT
            ) {
                await Promise.all(
                    apis
                        .slice(start, start + REFRESHES_IN_FLIGHT)
                        .map((api) => this._refresh(api, report))
                );
            }
        }

        this.context.log('info', `${NAME} done`, report);
        return report;
    }

    // One API client per credential: integrations that share an account
    // share its credential.
    async _apisByCredential(integrations, moduleKey, report) {
        const apis = new Map();
        for (const { id } of integrations) {
            let instance;
            try {
                instance = await this.context.instantiate(id);
            } catch (error) {
                this.context.log(
                    'warn',
                    `${NAME}: could not load integration ${id}`,
                    { integrationId: id, reason: error?.message }
                );
                count(report.failed, 'load');
                continue;
            }
            const eligible = Object.entries(instance?.modules ?? {}).filter(
                ([key, module]) =>
                    (!moduleKey || key === moduleKey) && optedIn(module)
            );
            if (eligible.length === 0) {
                report.skipped += 1;
                continue;
            }
            for (const [key, module] of eligible) {
                const credentialKey = module.credential?.id
                    ? `credential:${module.credential.id}`
                    : `integration:${id}:${key}`;
                if (!apis.has(credentialKey))
                    apis.set(credentialKey, module.api);
            }
        }
        return [...apis.values()];
    }

    // refreshAuthNow() is the shared refresh of the 401 retry: one refresh
    // per instance at a time, and the refresh's own requests never start a
    // proactive refresh.
    async _refresh(api, report) {
        try {
            if (await api.refreshAuthNow()) report.refreshed += 1;
            else report.dead += 1;
        } catch (error) {
            count(report.failed, String(error?.statusCode ?? 'error'));
        }
    }
}

// Opted in (refreshBeforeExpiryMs), holds a refresh token, and not the
// client_credentials grant: see OAuth2Requester.isProactiveRefreshEnabled().
// A refresh outside these would mark a working credential invalid.
function optedIn(module) {
    const api = module?.api;
    return (
        typeof api?.isProactiveRefreshEnabled === 'function' &&
        typeof api.refreshAuthNow === 'function' &&
        api.isProactiveRefreshEnabled() === true
    );
}

function count(counts, key) {
    counts[key] = (counts[key] || 0) + 1;
}

module.exports = { RefreshOAuthTokensScript };
