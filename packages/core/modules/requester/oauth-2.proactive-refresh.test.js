const { OAuth2Requester } = require('./oauth-2');

/**
 * Proactive refresh. A module can opt in with `refreshBeforeExpiryMs`. The
 * requester then refreshes the access token before a request when the token
 * expires within that window, and does not wait for a 401. The option is
 * off by default: a provider with single-use refresh tokens must not spend
 * one on a token that still works.
 */

const API_URL = 'https://api.example.com/things';
const TOKEN_URL = 'https://auth.example.com/token';
const MINUTE = 60_000;

function makeDelegate() {
    return {
        invalidAuthCalls: 0,
        tokenUpdates: 0,
        async receiveNotification(_notifier, delegateString) {
            if (delegateString === 'INVALID_AUTH') this.invalidAuthCalls++;
            if (delegateString === 'TOKEN_UPDATE') this.tokenUpdates++;
            return null;
        },
    };
}

/**
 * A fetch double for the API and the token endpoint. The API accepts only
 * the token that `upstream.validAccessToken` names.
 */
function makeFetch({ tokenResponse } = {}) {
    const upstream = {
        validAccessToken: 'access-old',
        tokenCalls: 0,
        apiCalls: [],
    };
    const fetch = jest.fn(async (url, options) => {
        if (url.startsWith(TOKEN_URL)) {
            upstream.tokenCalls++;
            if (tokenResponse) return tokenResponse(upstream);
            upstream.validAccessToken = `access-new-${upstream.tokenCalls}`;
            return jsonResponse(200, {
                access_token: upstream.validAccessToken,
                refresh_token: 'refresh-1',
                expires_in: 1800,
            });
        }
        const presented = String(options.headers?.Authorization || '');
        upstream.apiCalls.push(presented);
        if (presented !== `Bearer ${upstream.validAccessToken}`) {
            return jsonResponse(401, { category: 'EXPIRED_AUTHENTICATION' });
        }
        return jsonResponse(200, { ok: true });
    });
    return { fetch, upstream };
}

function jsonResponse(status, body) {
    const text = JSON.stringify(body);
    return {
        status,
        ok: status < 400,
        headers: new Map([['Content-Type', 'application/json']]),
        json: async () => body,
        text: async () => text,
    };
}

function makeRequester({
    RequesterClass = OAuth2Requester,
    fetch,
    accessTokenExpire,
    ...params
}) {
    const delegate = makeDelegate();
    const requester = new RequesterClass({
        delegate,
        fetch,
        grant_type: 'authorization_code',
        client_id: 'id',
        client_secret: 'secret',
        tokenUri: TOKEN_URL,
        access_token: 'access-old',
        refresh_token: 'refresh-0',
        accessTokenExpire,
        requestTimeoutMs: 0,
        backOff: [0],
        credentialReloadBackoffMs: [],
        ...params,
    });
    return { requester, delegate };
}

class OptedInRequester extends OAuth2Requester {
    static refreshBeforeExpiryMs = 5 * MINUTE;
}

const inMinutes = (minutes) => new Date(Date.now() + minutes * MINUTE);

describe('OAuth2Requester proactive refresh', () => {
    it('is off by default: a token that expires soon is sent as it is', async () => {
        const { fetch, upstream } = makeFetch();
        const { requester } = makeRequester({
            fetch,
            accessTokenExpire: inMinutes(1),
        });

        await requester._get({ url: API_URL });

        expect(upstream.tokenCalls).toBe(0);
        expect(upstream.apiCalls).toEqual(['Bearer access-old']);
    });

    it('refreshes before the request when the token expires inside the window', async () => {
        const { fetch, upstream } = makeFetch();
        const { requester } = makeRequester({
            RequesterClass: OptedInRequester,
            fetch,
            accessTokenExpire: inMinutes(1),
        });
        // The provider already treats the old token as expired.
        upstream.validAccessToken = 'not-yet-minted';

        const result = await requester._get({ url: API_URL });

        expect(result).toEqual({ ok: true });
        expect(upstream.tokenCalls).toBe(1);
        // One API call, with the new token. No 401 reached the provider.
        expect(upstream.apiCalls).toEqual(['Bearer access-new-1']);
    });

    it('refreshes a token that expired already', async () => {
        const { fetch, upstream } = makeFetch();
        upstream.validAccessToken = 'not-yet-minted';
        const { requester } = makeRequester({
            RequesterClass: OptedInRequester,
            fetch,
            accessTokenExpire: inMinutes(-30),
        });

        await requester._get({ url: API_URL });

        expect(upstream.apiCalls).toEqual(['Bearer access-new-1']);
    });

    it('reads an expiry that the credential store returns as an ISO string', async () => {
        const { fetch, upstream } = makeFetch();
        upstream.validAccessToken = 'not-yet-minted';
        const { requester } = makeRequester({
            RequesterClass: OptedInRequester,
            fetch,
            accessTokenExpire: inMinutes(2).toISOString(),
        });

        await requester._get({ url: API_URL });

        expect(upstream.tokenCalls).toBe(1);
        expect(upstream.apiCalls).toEqual(['Bearer access-new-1']);
    });

    it('does not refresh a token that expires after the window', async () => {
        const { fetch, upstream } = makeFetch();
        const { requester } = makeRequester({
            RequesterClass: OptedInRequester,
            fetch,
            accessTokenExpire: inMinutes(20),
        });

        await requester._get({ url: API_URL });

        expect(upstream.tokenCalls).toBe(0);
        expect(upstream.apiCalls).toEqual(['Bearer access-old']);
    });

    it('does not refresh when the expiry is unknown', async () => {
        const { fetch, upstream } = makeFetch();
        const { requester } = makeRequester({
            RequesterClass: OptedInRequester,
            fetch,
            accessTokenExpire: null,
        });

        await requester._get({ url: API_URL });

        expect(upstream.tokenCalls).toBe(0);
    });

    it('does not refresh when the expiry cannot be parsed', async () => {
        const { fetch, upstream } = makeFetch();
        const { requester } = makeRequester({
            RequesterClass: OptedInRequester,
            fetch,
            accessTokenExpire: 'not a date',
        });

        await requester._get({ url: API_URL });

        expect(upstream.tokenCalls).toBe(0);
    });

    it('takes the window from the constructor params', async () => {
        const { fetch, upstream } = makeFetch();
        upstream.validAccessToken = 'not-yet-minted';
        const { requester } = makeRequester({
            fetch,
            accessTokenExpire: inMinutes(1),
            refreshBeforeExpiryMs: 5 * MINUTE,
        });

        await requester._get({ url: API_URL });

        expect(upstream.tokenCalls).toBe(1);
        expect(upstream.apiCalls).toEqual(['Bearer access-new-1']);
    });

    it('lets a constructor param of 0 turn off the window of the class', async () => {
        const { fetch, upstream } = makeFetch();
        const { requester } = makeRequester({
            RequesterClass: OptedInRequester,
            fetch,
            accessTokenExpire: inMinutes(1),
            refreshBeforeExpiryMs: 0,
        });

        await requester._get({ url: API_URL });

        expect(upstream.tokenCalls).toBe(0);
    });

    it('shares one refresh between concurrent requests', async () => {
        const { fetch, upstream } = makeFetch();
        upstream.validAccessToken = 'not-yet-minted';
        const { requester } = makeRequester({
            RequesterClass: OptedInRequester,
            fetch,
            accessTokenExpire: inMinutes(1),
        });

        await Promise.all([
            requester._get({ url: API_URL }),
            requester._get({ url: API_URL }),
            requester._get({ url: API_URL }),
        ]);

        expect(upstream.tokenCalls).toBe(1);
        expect(upstream.apiCalls).toEqual([
            'Bearer access-new-1',
            'Bearer access-new-1',
            'Bearer access-new-1',
        ]);
    });

    it('refreshes once and then uses the new expiry for later requests', async () => {
        const { fetch, upstream } = makeFetch();
        const { requester, delegate } = makeRequester({
            RequesterClass: OptedInRequester,
            fetch,
            accessTokenExpire: inMinutes(1),
        });

        await requester._get({ url: API_URL });
        await requester._get({ url: API_URL });

        expect(upstream.tokenCalls).toBe(1);
        expect(delegate.tokenUpdates).toBe(1);
        expect(requester.accessTokenExpire.getTime()).toBeGreaterThan(
            Date.now() + 25 * MINUTE
        );
    });

    it('does not refresh before every request when the token response has no expires_in', async () => {
        const { fetch, upstream } = makeFetch({
            tokenResponse: (up) => {
                up.validAccessToken = `access-new-${up.tokenCalls}`;
                return jsonResponse(200, {
                    access_token: up.validAccessToken,
                });
            },
        });
        const { requester } = makeRequester({
            RequesterClass: OptedInRequester,
            fetch,
            accessTokenExpire: inMinutes(1),
        });

        for (let i = 0; i < 5; i++) await requester._get({ url: API_URL });

        expect(upstream.tokenCalls).toBe(1);
        expect(upstream.apiCalls).toHaveLength(5);
    });

    it('turns itself off for the instance when the refreshed token has no expires_in', async () => {
        const { fetch, upstream } = makeFetch({
            tokenResponse: (up) => {
                up.validAccessToken = `access-new-${up.tokenCalls}`;
                return jsonResponse(200, { access_token: up.validAccessToken });
            },
        });
        const { requester } = makeRequester({
            RequesterClass: OptedInRequester,
            fetch,
            accessTokenExpire: inMinutes(1),
        });
        const realNow = Date.now;
        let now = realNow();
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        try {
            for (let i = 0; i < 5; i++) {
                await requester._get({ url: API_URL });
                now += 10 * MINUTE;
            }
        } finally {
            Date.now.mockRestore();
        }

        // One proactive refresh, then none: the 401 path stays the fallback.
        expect(upstream.tokenCalls).toBe(1);
    });

    it('does not refresh before every request when the new token also expires inside the window', async () => {
        const { fetch, upstream } = makeFetch({
            tokenResponse: (up) => {
                up.validAccessToken = `access-new-${up.tokenCalls}`;
                return jsonResponse(200, {
                    access_token: up.validAccessToken,
                    expires_in: 120,
                });
            },
        });
        const { requester } = makeRequester({
            RequesterClass: OptedInRequester,
            fetch,
            accessTokenExpire: inMinutes(1),
        });

        for (let i = 0; i < 5; i++) await requester._get({ url: API_URL });

        expect(upstream.tokenCalls).toBe(1);
    });

    it('is off for the client_credentials grant', async () => {
        const { fetch, upstream } = makeFetch();
        const { requester } = makeRequester({
            RequesterClass: OptedInRequester,
            fetch,
            grant_type: 'client_credentials',
            refresh_token: null,
            accessTokenExpire: inMinutes(1),
        });

        await requester._get({ url: API_URL });

        expect(upstream.tokenCalls).toBe(0);
        expect(upstream.apiCalls).toEqual(['Bearer access-old']);
    });

    it('does not refresh before a call to the token endpoint itself', async () => {
        const { fetch, upstream } = makeFetch();
        const { requester } = makeRequester({
            RequesterClass: OptedInRequester,
            fetch,
            accessTokenExpire: inMinutes(1),
            redirect_uri: 'https://app.example.com/callback',
        });

        await requester.getTokenFromCode('the-code');

        // Only the code exchange. No refresh of the old token before it.
        expect(upstream.tokenCalls).toBe(1);
        const body = String(fetch.mock.calls[0][1].body);
        expect(body).toContain('grant_type=authorization_code');
    });

    describe('when the refresh fails', () => {
        const failingTokenEndpoint = (status) => () =>
            jsonResponse(status, { error: 'unavailable' });

        it('sends the request with the current token after a transport failure', async () => {
            const { fetch, upstream } = makeFetch({
                tokenResponse: failingTokenEndpoint(503),
            });
            const { requester, delegate } = makeRequester({
                RequesterClass: OptedInRequester,
                fetch,
                accessTokenExpire: inMinutes(2),
                backOff: [],
            });

            const result = await requester._get({ url: API_URL });

            expect(result).toEqual({ ok: true });
            expect(upstream.apiCalls).toEqual(['Bearer access-old']);
            expect(delegate.invalidAuthCalls).toBe(0);
        });

        it('does not try again on each request while the refresh keeps failing', async () => {
            const { fetch, upstream } = makeFetch({
                tokenResponse: failingTokenEndpoint(503),
            });
            const { requester } = makeRequester({
                RequesterClass: OptedInRequester,
                fetch,
                accessTokenExpire: inMinutes(2),
                backOff: [],
            });

            await requester._get({ url: API_URL });
            await requester._get({ url: API_URL });
            await requester._get({ url: API_URL });

            expect(upstream.tokenCalls).toBe(1);
            expect(upstream.apiCalls).toHaveLength(3);
        });

        it('marks the credential invalid and fails the request when the provider rejects the grant', async () => {
            const { fetch, upstream } = makeFetch({
                tokenResponse: failingTokenEndpoint(400),
            });
            upstream.validAccessToken = 'never';
            const { requester, delegate } = makeRequester({
                RequesterClass: OptedInRequester,
                fetch,
                accessTokenExpire: inMinutes(1),
                backOff: [],
            });

            await expect(requester._get({ url: API_URL })).rejects.toThrow();

            expect(delegate.invalidAuthCalls).toBeGreaterThan(0);
        });
    });

    describe('scheduled refresh API', () => {
        it('isProactiveRefreshEnabled is true only for an opted-in refresh_token grant', () => {
            const { fetch } = makeFetch();
            expect(
                makeRequester({ fetch }).requester.isProactiveRefreshEnabled()
            ).toBe(false);
            expect(
                makeRequester({
                    RequesterClass: OptedInRequester,
                    fetch,
                }).requester.isProactiveRefreshEnabled()
            ).toBe(true);
            expect(
                makeRequester({
                    RequesterClass: OptedInRequester,
                    fetch,
                    refresh_token: null,
                }).requester.isProactiveRefreshEnabled()
            ).toBe(false);
            expect(
                makeRequester({
                    RequesterClass: OptedInRequester,
                    fetch,
                    grant_type: 'client_credentials',
                }).requester.isProactiveRefreshEnabled()
            ).toBe(false);
        });

        it('refreshAuthNow shares the refresh with a concurrent request and advances the auth generation', async () => {
            const { fetch, upstream } = makeFetch();
            const { requester, delegate } = makeRequester({
                RequesterClass: OptedInRequester,
                fetch,
                accessTokenExpire: inMinutes(1),
            });
            const generation = requester._authGeneration;

            const [refreshed] = await Promise.all([
                requester.refreshAuthNow(),
                requester._get({ url: API_URL }),
            ]);

            expect(refreshed).toBe(true);
            expect(upstream.tokenCalls).toBe(1);
            expect(delegate.tokenUpdates).toBe(1);
            expect(requester._authGeneration).toBe(generation + 1);
        });

        it('refreshAuthNow does not start a nested proactive refresh', async () => {
            class OwnRefreshUrl extends OptedInRequester {
                async refreshAccessToken() {
                    // A module that refreshes through its own URL, not tokenUri.
                    await this._get({ url: API_URL });
                    return this.setTokens({
                        access_token: 'access-own',
                        expires_in: 1800,
                    });
                }
            }
            const { fetch, upstream } = makeFetch();
            const { requester } = makeRequester({
                RequesterClass: OwnRefreshUrl,
                fetch,
                accessTokenExpire: inMinutes(1),
            });

            await expect(requester.refreshAuthNow()).resolves.toBe(true);

            expect(upstream.tokenCalls).toBe(0);
            expect(requester.access_token).toBe('access-own');
        });
    });
});

describe('OAuth2Requester authorization code exchange', () => {
    it('sends a verifier once for the selected exchange only', async () => {
        const { fetch } = makeFetch();
        const { requester } = makeRequester({ fetch, scope: 'calendar' });
        const codeVerifier = 'x'.repeat(43) + '-._~';
        await requester.getTokenFromCode('first', { codeVerifier });
        await requester.getTokenFromCode('second');
        await requester.refreshAccessToken({ refresh_token: 'refresh' });

        const [first, second, refresh] = fetch.mock.calls.map(
            ([, init]) => new URLSearchParams(init.body)
        );
        expect(first.getAll('code_verifier')).toEqual([codeVerifier]);
        expect(first.get('code')).toBe('first');
        expect(second.has('code_verifier')).toBe(false);
        expect(second.get('code')).toBe('second');
        expect(refresh.has('code_verifier')).toBe(false);
    });

    it.each([42, 129])(
        'rejects a %i-character verifier before transport',
        async (length) => {
            const { fetch } = makeFetch();
            const { requester } = makeRequester({ fetch });
            await expect(
                requester.getTokenFromCode('code', {
                    codeVerifier: 'x'.repeat(length),
                })
            ).rejects.toThrow('Invalid PKCE verifier');
            expect(fetch).not.toHaveBeenCalled();
        }
    );
});
