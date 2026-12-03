jest.mock('../database/config', () => ({
    DB_TYPE: 'mongodb',
    getDatabaseType: jest.fn(() => 'mongodb'),
    PRISMA_LOG_LEVEL: 'error,warn',
}));

const { Module } = require('./module');
const { ApiKeyRequester } = require('./requester/api-key');
const { RateLimitError } = require('../errors');
const {
    RateLimitPacer,
    hashRateLimitScope,
    setRateLimitPacer,
} = require('./requester/rate-limit/pacer');
const { computeScopeKey } = require('./requester/rate-limit/policy');
const {
    RateLimitStateRepositoryMemory,
} = require('./requester/rate-limit/state/rate-limit-state-repository-memory');
const { runWithInvocationDeadline } = require('../core/invocation-deadline');

// A module built the way the framework builds it: the API gets the Module as
// its delegate, and the Module holds the credential row of the entity.

function response(status, headers = {}) {
    return {
        status,
        bodyUsed: false,
        headers: new Map(
            Object.entries({ 'content-type': 'application/json', ...headers })
        ),
        json: async () => ({ ok: status < 400 }),
        text: async () => '{}',
    };
}

const exhausted = {
    ratelimit: '"per-second"; r=0; t=30',
    'ratelimit-policy': '"per-second"; q=10; w=1',
};

function definitionFor(API, fetch) {
    return {
        moduleName: 'acme',
        modelName: 'Acme',
        API,
        requiredAuthMethods: {
            getToken: async () => {},
            getEntityDetails: async () => {},
            getCredentialDetails: async () => {},
            apiPropertiesToPersist: { credential: ['api_key'], entity: [] },
            testAuthRequest: async () => true,
        },
        env: { fetch, requestTimeoutMs: 0, random: () => 0 },
    };
}

function moduleFor(API, fetch, { entityId, credentialId, apiKey }) {
    return new Module({
        definition: definitionFor(API, fetch),
        userId: 'user-1',
        entity: {
            id: entityId,
            moduleName: 'acme',
            credential: { id: credentialId, data: { api_key: apiKey } },
        },
    });
}

// The queue worker gives a hinted-wait budget of 0: a block defers.
const get = (module) =>
    runWithInvocationDeadline(
        { deadlineAt: Date.now() + 600_000, maxInProcessWaitMs: 0 },
        () => module.api._get({ url: 'https://api.example.com/contacts' })
    );

class CredentialScopedApi extends ApiKeyRequester {
    static rateLimit = { scope: 'credential' };
}

class KeyScopedApi extends ApiKeyRequester {
    static rateLimit = {
        scope: (api) => hashRateLimitScope(api.api_key),
    };
}

describe('Module rate-limit scope key', () => {
    beforeEach(() => {
        setRateLimitPacer(new RateLimitPacer({ random: () => 0 }));
        process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS = '0';
    });

    afterEach(() => {
        setRateLimitPacer(undefined);
        delete process.env.FRIGG_RATE_LIMIT_MAX_PACING_WAIT_MS;
    });

    it("resolves scope 'credential' to the id of the entity's credential row", () => {
        const module = moduleFor(CredentialScopedApi, jest.fn(), {
            entityId: 'entity-1',
            credentialId: 'cred-1',
            apiKey: 'secret-key',
        });

        expect(module.api.delegate).toBe(module);
        expect(computeScopeKey(module.api._rateLimitPolicy, module.api)).toBe(
            'acme:credential:cred-1'
        );
    });

    it('paces a second module on the same credential row', async () => {
        const fetch = jest.fn().mockResolvedValue(response(200, exhausted));
        const ids = { credentialId: 'cred-1', apiKey: 'secret-key' };

        await get(
            moduleFor(CredentialScopedApi, fetch, {
                ...ids,
                entityId: 'entity-1',
            })
        );
        const error = await get(
            moduleFor(CredentialScopedApi, fetch, {
                ...ids,
                entityId: 'entity-2',
            })
        ).catch((e) => e);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(error).toBeInstanceOf(RateLimitError);
        expect(error).toMatchObject({
            preempted: true,
            scopeKey: 'acme:credential:cred-1',
        });
    });

    it('with a hashed API-key scope, paces two credential rows that hold the same key', async () => {
        const fetch = jest.fn().mockResolvedValue(response(200, exhausted));

        const first = moduleFor(KeyScopedApi, fetch, {
            entityId: 'entity-1',
            credentialId: 'cred-1',
            apiKey: 'secret-key',
        });
        await get(first);
        const error = await get(
            moduleFor(KeyScopedApi, fetch, {
                entityId: 'entity-2',
                credentialId: 'cred-2',
                apiKey: 'secret-key',
            })
        ).catch((e) => e);

        const key = computeScopeKey(first.api._rateLimitPolicy, first.api);
        expect(key).toBe(`acme:custom:${hashRateLimitScope('secret-key')}`);
        expect(key).not.toContain('secret-key');
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(error).toMatchObject({ preempted: true, scopeKey: key });
    });

    it('with a hashed API-key scope, does not pace a different key', async () => {
        const fetch = jest.fn().mockResolvedValue(response(200, exhausted));

        await get(
            moduleFor(KeyScopedApi, fetch, {
                entityId: 'entity-1',
                credentialId: 'cred-1',
                apiKey: 'key-a',
            })
        );
        await get(
            moduleFor(KeyScopedApi, fetch, {
                entityId: 'entity-2',
                credentialId: 'cred-2',
                apiKey: 'key-b',
            })
        );

        expect(fetch).toHaveBeenCalledTimes(2);
    });
    it('writes shared state for the entity of the module', async () => {
        class SharedApi extends ApiKeyRequester {
            static rateLimit = { scope: 'credential', shared: true };
        }
        const store = new RateLimitStateRepositoryMemory();
        const block = jest.spyOn(store, 'block');
        setRateLimitPacer(
            new RateLimitPacer({ random: () => 0, sharedStore: store })
        );
        const fetch = jest.fn().mockResolvedValue(response(200, exhausted));

        await get(
            moduleFor(SharedApi, fetch, {
                entityId: 'entity-1',
                credentialId: 'cred-1',
                apiKey: 'secret-key',
            })
        );

        expect(block).toHaveBeenCalledWith(
            { entityId: 'entity-1', scopeKey: 'acme:credential:cred-1' },
            expect.any(Date)
        );
    });
});
