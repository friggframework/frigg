const { OAuth2Requester } = require('./oauth-2');
const { RateLimitError } = require('../../errors');

describe('OAuth2Requester', () => {
    describe('constructor', () => {
        it('should set grant_type to authorization_code by default', () => {
            const requester = new OAuth2Requester({});
            expect(requester.grant_type).toBe('authorization_code');
        });

        it('should set grant_type from params', () => {
            const requester = new OAuth2Requester({
                grant_type: 'client_credentials',
            });
            expect(requester.grant_type).toBe('client_credentials');
        });

        it('should set isRefreshable to true', () => {
            const requester = new OAuth2Requester({});
            expect(requester.isRefreshable).toBe(true);
        });
    });

    describe('DLGT_INVALID_AUTH payload', () => {
        it('forwards the status from getTokenFromUsernamePassword', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'password',
                username: 'someone',
                password: 'hunter2',
            });
            requester._post = jest
                .fn()
                .mockRejectedValue(
                    Object.assign(
                        new Error(
                            '{"init":{"body":"{\\"password\\":\\"hunter2\\"}"}}'
                        ),
                        { statusCode: 401 }
                    )
                );
            requester.notify = jest.fn();

            await requester.getTokenFromUsernamePassword();

            expect(requester.notify).toHaveBeenCalledWith(
                requester.DLGT_INVALID_AUTH,
                { statusCode: 401 }
            );
            expect(JSON.stringify(requester.notify.mock.calls)).not.toContain(
                'hunter2'
            );
        });

        it('forwards the status from getTokenFromClientCredentials', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'client_credentials',
                client_secret: 'sk-live-secret',
            });
            requester._post = jest
                .fn()
                .mockRejectedValue(
                    Object.assign(
                        new Error(
                            '{"init":{"body":"{\\"client_secret\\":\\"sk-live-secret\\"}"}}'
                        ),
                        { statusCode: 401 }
                    )
                );
            requester.notify = jest.fn();

            await requester.getTokenFromClientCredentials();

            expect(requester.notify).toHaveBeenCalledWith(
                requester.DLGT_INVALID_AUTH,
                { statusCode: 401 }
            );
            expect(JSON.stringify(requester.notify.mock.calls)).not.toContain(
                'sk-live-secret'
            );
        });
    });

    describe('refreshAuth', () => {
        it('should call refreshAccessToken for authorization_code grant type', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'authorization_code',
                refresh_token: 'test-refresh-token',
            });
            requester.refreshAccessToken = jest.fn().mockResolvedValue({
                access_token: 'new-token',
            });

            const result = await requester.refreshAuth();

            expect(result).toBe(true);
            expect(requester.refreshAccessToken).toHaveBeenCalledWith({
                refresh_token: 'test-refresh-token',
            });
        });

        it('should call refreshAccessToken for password grant type', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'password',
                refresh_token: 'test-refresh-token',
            });
            requester.refreshAccessToken = jest.fn().mockResolvedValue({
                access_token: 'new-token',
            });

            const result = await requester.refreshAuth();

            expect(result).toBe(true);
            expect(requester.refreshAccessToken).toHaveBeenCalledWith({
                refresh_token: 'test-refresh-token',
            });
        });

        it('should call getTokenFromClientCredentials for client_credentials grant type', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'client_credentials',
            });
            requester.getTokenFromClientCredentials = jest
                .fn()
                .mockResolvedValue({
                    access_token: 'new-token',
                });
            requester.refreshAccessToken = jest.fn();

            const result = await requester.refreshAuth();

            expect(result).toBe(true);
            expect(requester.getTokenFromClientCredentials).toHaveBeenCalled();
            expect(requester.refreshAccessToken).not.toHaveBeenCalled();
        });

        it('should return false and notify DLGT_INVALID_AUTH on a definitive rejection', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'authorization_code',
                refresh_token: 'test-refresh-token',
                credentialReloadBackoffMs: [],
            });
            requester.refreshAccessToken = jest.fn().mockRejectedValue(
                Object.assign(new Error('invalid_grant'), {
                    statusCode: 400,
                })
            );
            requester.notify = jest.fn();

            const result = await requester.refreshAuth();

            expect(result).toBe(false);
            expect(requester.notify).toHaveBeenCalledWith(
                requester.DLGT_INVALID_AUTH,
                { statusCode: 400 }
            );
        });

        it('rethrows a non-definitive refresh error without invalidating', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'authorization_code',
                refresh_token: 'test-refresh-token',
                credentialReloadBackoffMs: [],
            });
            const transportError = new Error('socket hang up');
            requester.refreshAccessToken = jest
                .fn()
                .mockRejectedValue(transportError);
            requester.notify = jest.fn();

            await expect(requester.refreshAuth()).rejects.toThrow(
                /transport failure/i
            );
            expect(requester.notify).not.toHaveBeenCalledWith(
                requester.DLGT_INVALID_AUTH,
                expect.anything()
            );
        });

        it('keeps the rate-limit fields on the failure of a throttled token endpoint', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'authorization_code',
                refresh_token: 'test-refresh-token',
                credentialReloadBackoffMs: [],
            });
            const retryAt = new Date(Date.now() + 3_600_000);
            requester.refreshAccessToken = jest.fn().mockRejectedValue(
                new RateLimitError({
                    resource: 'https://auth.example.com/token',
                    response: { status: 429, bodyUsed: true },
                    hint: { retryAt, reason: 'burst', source: 'header' },
                    scopeKey: 'crm:entity:7',
                })
            );
            requester.notify = jest.fn();

            const error = await requester.refreshAuth().catch((e) => e);

            expect(error).toMatchObject({
                isRateLimited: true,
                statusCode: 429,
                reason: 'burst',
                scopeKey: 'crm:entity:7',
            });
            expect(error.retryAt).toEqual(retryAt);
            expect(error.waitMs).toBeGreaterThan(0);
            expect(error.message).not.toContain('auth.example.com');
            expect(requester.notify).not.toHaveBeenCalledWith(
                requester.DLGT_INVALID_AUTH,
                expect.anything()
            );
        });

        it('keeps the module name on the failure of a throttled token endpoint', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'authorization_code',
                refresh_token: 'test-refresh-token',
                credentialReloadBackoffMs: [],
            });
            requester.refreshAccessToken = jest.fn().mockRejectedValue(
                new RateLimitError({
                    resource: 'https://auth.example.com/token',
                    response: { status: 429, bodyUsed: true },
                    waitMs: 3_600_000,
                    module: 'crm',
                })
            );

            const error = await requester.refreshAuth().catch((e) => e);

            expect(error).toMatchObject({ isRateLimited: true, module: 'crm' });
        });

        it('does not flag an ordinary transport failure as rate limited', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'authorization_code',
                refresh_token: 'test-refresh-token',
                credentialReloadBackoffMs: [],
            });
            requester.refreshAccessToken = jest
                .fn()
                .mockRejectedValue(new Error('socket hang up'));
            requester.notify = jest.fn();

            const error = await requester.refreshAuth().catch((e) => e);

            expect(error.isRateLimited).toBeUndefined();
            expect(error.retryAt).toBeUndefined();
        });

        it('flags a token refresh 429 as rate limited when nothing else did', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'authorization_code',
                refresh_token: 'test-refresh-token',
                credentialReloadBackoffMs: [],
            });
            const original = Object.assign(new Error('POST /token 429'), {
                statusCode: 429,
            });
            requester.refreshAccessToken = jest
                .fn()
                .mockRejectedValue(original);
            requester.notify = jest.fn();

            const error = await requester.refreshAuth().catch((e) => e);

            expect(error).toMatchObject({
                isTokenRefreshTransportFailure: true,
                isRateLimited: true,
                statusCode: 429,
                reason: 'unknown',
            });
            expect(error.retryAt).toBeUndefined();
            expect(error.cause).toBe(original);
            expect(requester.notify).not.toHaveBeenCalledWith(
                requester.DLGT_INVALID_AUTH,
                expect.anything()
            );
        });

        it('reads the rate limit from the cause of a wrapped error', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'authorization_code',
                refresh_token: 'test-refresh-token',
                credentialReloadBackoffMs: [],
            });
            const retryAt = new Date(Date.now() + 3_600_000);
            const rateLimited = new RateLimitError({
                resource: 'https://api.example.com/users/me',
                response: { status: 429, bodyUsed: true },
                waitMs: 3_600_000,
                module: 'crm',
            });
            rateLimited.retryAt = retryAt;
            const wrapper = new Error('Failed to get credential details', {
                cause: rateLimited,
            });
            requester.refreshAccessToken = jest.fn().mockRejectedValue(wrapper);
            requester.notify = jest.fn();

            const error = await requester.refreshAuth().catch((e) => e);

            expect(error).toMatchObject({
                isRateLimited: true,
                module: 'crm',
                retryAt,
            });
            expect(error.cause).toBe(wrapper);
        });

        it('reads the rate limit from deeper in the cause chain', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'authorization_code',
                refresh_token: 'test-refresh-token',
                credentialReloadBackoffMs: [],
            });
            const rateLimited = new RateLimitError({
                resource: 'https://api.example.com/users/me',
                response: { status: 429, bodyUsed: true },
                module: 'crm',
            });
            rateLimited.declaredPolicy = true;
            rateLimited.minRetryAfterMs = 120_000;
            const inner = new Error('request failed', { cause: rateLimited });
            const outer = new Error('details failed', { cause: inner });
            requester.refreshAccessToken = jest.fn().mockRejectedValue(outer);

            const error = await requester.refreshAuth().catch((e) => e);

            expect(error).toMatchObject({
                isRateLimited: true,
                module: 'crm',
                declaredPolicy: true,
                minRetryAfterMs: 120_000,
            });
        });

        it('flags a 429 in the cause chain when nothing flagged it', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'authorization_code',
                refresh_token: 'test-refresh-token',
                credentialReloadBackoffMs: [],
            });
            const wrapper = new Error('details failed', {
                cause: Object.assign(new Error('429'), { statusCode: 429 }),
            });
            requester.refreshAccessToken = jest.fn().mockRejectedValue(wrapper);

            const error = await requester.refreshAuth().catch((e) => e);

            expect(error).toMatchObject({
                isRateLimited: true,
                reason: 'unknown',
            });
        });

        it('stops the cause walk after five errors, and at a cycle', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'authorization_code',
                refresh_token: 'test-refresh-token',
                credentialReloadBackoffMs: [],
            });
            let deep = Object.assign(new Error('limited'), {
                isRateLimited: true,
            });
            for (let i = 0; i < 5; i++)
                deep = new Error(`wrap ${i}`, { cause: deep });
            const cyclic = new Error('a');
            cyclic.cause = new Error('b', { cause: cyclic });

            requester.refreshAccessToken = jest.fn().mockRejectedValue(deep);
            const tooDeep = await requester.refreshAuth().catch((e) => e);
            requester.refreshAccessToken = jest.fn().mockRejectedValue(cyclic);
            const looped = await requester.refreshAuth().catch((e) => e);

            expect(tooDeep.isRateLimited).toBeUndefined();
            expect(tooDeep.isTokenRefreshTransportFailure).toBe(true);
            expect(looped.isRateLimited).toBeUndefined();
            expect(looped.isTokenRefreshTransportFailure).toBe(true);
        });

        describe('a client-credentials refresh', () => {
            const clientCredentials = () => {
                const requester = new OAuth2Requester({
                    grant_type: 'client_credentials',
                    client_id: 'id',
                    client_secret: 'sk-live-secret',
                    credentialReloadBackoffMs: [],
                });
                requester.notify = jest.fn();
                return requester;
            };

            it.each([
                ['a 429', 429],
                ['a 503', 503],
            ])(
                'throws a transport failure for %s and keeps the credential valid',
                async (_label, statusCode) => {
                    const requester = clientCredentials();
                    requester._post = jest.fn().mockRejectedValue(
                        Object.assign(new Error('token call failed'), {
                            statusCode,
                        })
                    );

                    const error = await requester.refreshAuth().catch((e) => e);

                    expect(error).toMatchObject({
                        isTokenRefreshTransportFailure: true,
                        statusCode,
                    });
                    expect(error.isRateLimited).toBe(
                        statusCode === 429 ? true : undefined
                    );
                    expect(requester.notify).not.toHaveBeenCalledWith(
                        requester.DLGT_INVALID_AUTH,
                        expect.anything()
                    );
                    expect(requester._refreshingAuth).toBe(false);
                }
            );

            it('still invalidates the credential when the grant is rejected', async () => {
                const requester = clientCredentials();
                requester._post = jest.fn().mockRejectedValue(
                    Object.assign(new Error('invalid_client'), {
                        statusCode: 401,
                    })
                );

                const result = await requester.refreshAuth();

                expect(result).toBe(false);
                expect(requester.notify).toHaveBeenCalledWith(
                    requester.DLGT_INVALID_AUTH,
                    { statusCode: 401 }
                );
            });

            it('keeps the old result outside a refresh: a 429 is reported, not thrown', async () => {
                const requester = clientCredentials();
                requester._post = jest.fn().mockRejectedValue(
                    Object.assign(new Error('token call failed'), {
                        statusCode: 429,
                    })
                );

                await expect(
                    requester.getTokenFromClientCredentials()
                ).resolves.toBeUndefined();
                expect(requester.notify).toHaveBeenCalledWith(
                    requester.DLGT_INVALID_AUTH,
                    { statusCode: 429 }
                );
            });
        });

        it('keeps the original error as the cause of a transport failure', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'authorization_code',
                refresh_token: 'test-refresh-token',
                credentialReloadBackoffMs: [],
            });
            const original = new Error('socket hang up');
            requester.refreshAccessToken = jest
                .fn()
                .mockRejectedValue(original);
            requester.notify = jest.fn();

            const error = await requester.refreshAuth().catch((e) => e);

            expect(error.message).toBe(
                '[Frigg] Token refresh transport failure for unknown module'
            );
            expect(error.cause).toBe(original);
        });

        it('tells the delegate that the tokens of a refresh renew its credential', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'authorization_code',
                refresh_token: 'test-refresh-token',
                credentialReloadBackoffMs: [],
            });
            requester._post = jest.fn().mockResolvedValue({
                access_token: 'new-access-token',
                expires_in: 3600,
            });
            requester.notify = jest.fn();

            await expect(requester.refreshAuth()).resolves.toBe(true);

            expect(requester.notify).toHaveBeenCalledWith(
                requester.DLGT_TOKEN_UPDATE,
                { refresh: true }
            );
            // The flag ends with the refresh.
            await requester.setTokens({ access_token: 'code-exchange-token' });
            expect(requester.notify).toHaveBeenLastCalledWith(
                requester.DLGT_TOKEN_UPDATE,
                { refresh: false }
            );
        });

        it('should return false and notify DLGT_INVALID_AUTH on error during client_credentials refresh', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'client_credentials',
                credentialReloadBackoffMs: [],
            });
            requester.getTokenFromClientCredentials = jest
                .fn()
                .mockRejectedValue(
                    Object.assign(new Error('invalid_client'), {
                        statusCode: 401,
                    })
                );
            requester.notify = jest.fn();

            const result = await requester.refreshAuth();

            expect(result).toBe(false);
            expect(requester.notify).toHaveBeenCalledWith(
                requester.DLGT_INVALID_AUTH,
                { statusCode: 401 }
            );
        });

        it('returns false when getTokenFromClientCredentials reports a failure and resolves to undefined', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'client_credentials',
                credentialReloadBackoffMs: [],
            });
            requester.getTokenFromClientCredentials = jest
                .fn()
                .mockResolvedValue(undefined);
            requester.notify = jest.fn();

            const result = await requester.refreshAuth();

            expect(result).toBe(false);
        });

        it('does not leak the refresh request body to the delegate', async () => {
            const requester = new OAuth2Requester({
                grant_type: 'authorization_code',
                refresh_token: 'test-refresh-token',
                client_secret: 'sk-live-secret',
                credentialReloadBackoffMs: [],
            });
            requester.refreshAccessToken = jest
                .fn()
                .mockRejectedValue(
                    new Error(
                        '{"error":"invalid_grant","init":{"body":"client_secret=sk-live-secret"}}'
                    )
                );
            requester.notify = jest.fn();

            await requester.refreshAuth();

            expect(JSON.stringify(requester.notify.mock.calls)).not.toContain(
                'sk-live-secret'
            );
        });
    });

    describe('setTokens', () => {
        it('should set access_token and refresh_token', async () => {
            const requester = new OAuth2Requester({});
            requester.notify = jest.fn();

            await requester.setTokens({
                access_token: 'test-access-token',
                refresh_token: 'test-refresh-token',
                expires_in: 3600,
            });

            expect(requester.access_token).toBe('test-access-token');
            expect(requester.refresh_token).toBe('test-refresh-token');
            expect(requester.notify).toHaveBeenCalledWith(
                requester.DLGT_TOKEN_UPDATE,
                { refresh: false }
            );
        });
    });

    describe('addAuthHeaders', () => {
        it('should add Authorization header when access_token is set', async () => {
            const requester = new OAuth2Requester({
                access_token: 'test-token',
            });
            const headers = {};

            await requester.addAuthHeaders(headers);

            expect(headers.Authorization).toBe('Bearer test-token');
        });

        it('should not add Authorization header when access_token is not set', async () => {
            const requester = new OAuth2Requester({});
            const headers = {};

            await requester.addAuthHeaders(headers);

            expect(headers.Authorization).toBeUndefined();
        });

        it('should clear existing Authorization header when access_token is not set', async () => {
            const requester = new OAuth2Requester({});
            const headers = { Authorization: 'Bearer old-stale-token' };

            await requester.addAuthHeaders(headers);

            expect(headers.Authorization).toBeUndefined();
        });

        it('should replace existing Authorization header with new token', async () => {
            const requester = new OAuth2Requester({
                access_token: 'new-token',
            });
            const headers = { Authorization: 'Bearer old-stale-token' };

            await requester.addAuthHeaders(headers);

            expect(headers.Authorization).toBe('Bearer new-token');
        });
    });

    describe('getAuthorizationRequirements', () => {
        it('should return authorization requirements with url and type', () => {
            const requester = new OAuth2Requester({
                authorizationUri: 'https://example.com/oauth/authorize',
            });

            const requirements = requester.getAuthorizationRequirements();

            expect(requirements).toEqual({
                url: 'https://example.com/oauth/authorize',
                type: 'oauth2',
            });
        });
    });

    describe('isAuthenticated', () => {
        it('should return true when all required properties are set', () => {
            const requester = new OAuth2Requester({
                access_token: 'test-access-token',
                refresh_token: 'test-refresh-token',
                accessTokenExpire: new Date(Date.now() + 3600000),
                refreshTokenExpire: new Date(Date.now() + 86400000),
            });

            expect(requester.isAuthenticated()).toBe(true);
        });

        it('should return false when access_token is null', () => {
            const requester = new OAuth2Requester({
                refresh_token: 'test-refresh-token',
                accessTokenExpire: new Date(Date.now() + 3600000),
                refreshTokenExpire: new Date(Date.now() + 86400000),
            });

            expect(requester.isAuthenticated()).toBe(false);
        });

        it('should return false when refresh_token is null', () => {
            const requester = new OAuth2Requester({
                access_token: 'test-access-token',
                accessTokenExpire: new Date(Date.now() + 3600000),
                refreshTokenExpire: new Date(Date.now() + 86400000),
            });

            expect(requester.isAuthenticated()).toBe(false);
        });

        it('should return false when accessTokenExpire is not set', () => {
            const requester = new OAuth2Requester({
                access_token: 'test-access-token',
                refresh_token: 'test-refresh-token',
                refreshTokenExpire: new Date(Date.now() + 86400000),
            });

            expect(requester.isAuthenticated()).toBe(false);
        });

        it('should return false when refreshTokenExpire is not set', () => {
            const requester = new OAuth2Requester({
                access_token: 'test-access-token',
                refresh_token: 'test-refresh-token',
                accessTokenExpire: new Date(Date.now() + 3600000),
            });

            expect(requester.isAuthenticated()).toBe(false);
        });
    });

    describe('tokenUri initialization', () => {
        it('should initialize tokenUri from params', () => {
            const requester = new OAuth2Requester({
                tokenUri: 'https://example.com/oauth/token',
            });

            expect(requester.tokenUri).toBe('https://example.com/oauth/token');
        });

        it('should default tokenUri to null', () => {
            const requester = new OAuth2Requester({});

            expect(requester.tokenUri).toBeNull();
        });

        it('knows the token endpoint in the encoded URL of a request', () => {
            const tokenUri = 'https://example.com/v1%2Foauth/token';
            const requester = new OAuth2Requester({ tokenUri });

            expect(requester._isTokenRequest(tokenUri)).toBe(true);
            expect(requester._isTokenRequest(encodeURI(tokenUri))).toBe(true);
            expect(
                requester._isTokenRequest(`${encodeURI(tokenUri)}?grant=1`)
            ).toBe(true);
            expect(
                requester._isTokenRequest('https://example.com/v1/contacts')
            ).toBe(false);
        });
    });

    describe('401 retry flow integration', () => {
        it('should retry with NEW token after successful refresh (not cached old token)', async () => {
            const capturedHeaders = [];
            const mockFetch = jest
                .fn()
                .mockImplementationOnce(async (url, options) => {
                    capturedHeaders.push({ ...options.headers });
                    return {
                        status: 401,
                        headers: { get: () => 'application/json' },
                        json: async () => ({ error: 'Unauthorized' }),
                    };
                })
                .mockImplementationOnce(async (url, options) => {
                    capturedHeaders.push({ ...options.headers });
                    return {
                        status: 200,
                        headers: { get: () => 'application/json' },
                        json: async () => ({ success: true }),
                    };
                });

            const requester = new OAuth2Requester({
                access_token: 'old-expired-token',
                refresh_token: 'valid-refresh-token',
                grant_type: 'authorization_code',
                fetch: mockFetch,
            });

            requester.refreshAccessToken = jest
                .fn()
                .mockImplementation(async () => {
                    requester.access_token = 'brand-new-token';
                    return { access_token: 'brand-new-token' };
                });

            const result = await requester._get({
                url: 'https://api.example.com/data',
            });

            expect(result).toEqual({ success: true });
            expect(mockFetch).toHaveBeenCalledTimes(2);
            expect(capturedHeaders[0].Authorization).toBe(
                'Bearer old-expired-token'
            );
            expect(capturedHeaders[1].Authorization).toBe(
                'Bearer brand-new-token'
            );
        });

        it('should NOT retry when refresh fails', async () => {
            const mockFetch = jest.fn().mockResolvedValue({
                status: 401,
                headers: { get: () => 'application/json' },
                json: async () => ({ error: 'Unauthorized' }),
            });

            const requester = new OAuth2Requester({
                access_token: 'old-expired-token',
                refresh_token: 'invalid-refresh-token',
                grant_type: 'authorization_code',
                fetch: mockFetch,
                credentialReloadBackoffMs: [],
            });

            requester.refreshAccessToken = jest
                .fn()
                .mockRejectedValue(
                    new Error('invalid_grant: refresh token expired')
                );
            requester.notify = jest.fn();

            await expect(
                requester._get({ url: 'https://api.example.com/data' })
            ).rejects.toThrow();

            expect(mockFetch).toHaveBeenCalledTimes(1);
            expect(requester.notify).toHaveBeenCalledWith(
                requester.DLGT_INVALID_AUTH,
                expect.anything()
            );
        });

        it('should not retry when refresh throws and access_token becomes undefined', async () => {
            const capturedHeaders = [];
            const mockFetch = jest
                .fn()
                .mockImplementation(async (url, options) => {
                    capturedHeaders.push({ ...options.headers });
                    return {
                        status: 401,
                        headers: { get: () => 'application/json' },
                        json: async () => ({ error: 'Unauthorized' }),
                    };
                });

            const requester = new OAuth2Requester({
                access_token: 'old-expired-token',
                refresh_token: 'invalid-refresh-token',
                grant_type: 'authorization_code',
                fetch: mockFetch,
            });

            requester.refreshAccessToken = jest
                .fn()
                .mockImplementation(async () => {
                    requester.access_token = undefined;
                    throw new Error('Refresh failed');
                });
            requester.notify = jest.fn();

            await expect(
                requester._get({ url: 'https://api.example.com/data' })
            ).rejects.toThrow();

            expect(capturedHeaders[0].Authorization).toBe(
                'Bearer old-expired-token'
            );
            expect(mockFetch).toHaveBeenCalledTimes(1);
        });

        it('should not include Authorization header when access_token is undefined', async () => {
            const mockFetch = jest.fn().mockResolvedValue({
                status: 200,
                headers: { get: () => 'application/json' },
                json: async () => ({ success: true }),
            });

            const requester = new OAuth2Requester({
                access_token: undefined,
                fetch: mockFetch,
            });

            await requester._get({ url: 'https://api.example.com/data' });

            expect(mockFetch).toHaveBeenCalledTimes(1);
            expect(
                mockFetch.mock.calls[0][1].headers.Authorization
            ).toBeUndefined();
        });

        it('retries consecutive 401s up to 3 times, then notifies INVALID_AUTH once the budget is exhausted', async () => {
            const mockFetch = jest.fn().mockResolvedValue({
                status: 401,
                headers: new Map([['Content-Type', 'application/json']]),
                json: async () => ({ error: 'Unauthorized' }),
                text: async () => JSON.stringify({ error: 'Unauthorized' }),
            });

            const requester = new OAuth2Requester({
                access_token: 'token',
                refresh_token: 'refresh',
                grant_type: 'authorization_code',
                fetch: mockFetch,
            });

            requester.refreshAccessToken = jest
                .fn()
                .mockImplementation(async () => {
                    requester.access_token = 'new-but-still-invalid-token';
                    return { access_token: 'new-but-still-invalid-token' };
                });
            requester.notify = jest.fn();

            await expect(
                requester._get({ url: 'https://api.example.com/data' })
            ).rejects.toThrow();

            expect(mockFetch).toHaveBeenCalledTimes(4);
            expect(requester.notify).toHaveBeenCalledWith(
                requester.DLGT_INVALID_AUTH,
                expect.objectContaining({ statusCode: 401 })
            );
        });

        it('should use getTokenFromClientCredentials for client_credentials grant type on 401', async () => {
            const capturedHeaders = [];
            const mockFetch = jest
                .fn()
                .mockImplementationOnce(async (url, options) => {
                    capturedHeaders.push({ ...options.headers });
                    return {
                        status: 401,
                        headers: { get: () => 'application/json' },
                        json: async () => ({ error: 'Unauthorized' }),
                    };
                })
                .mockImplementationOnce(async (url, options) => {
                    capturedHeaders.push({ ...options.headers });
                    return {
                        status: 200,
                        headers: { get: () => 'application/json' },
                        json: async () => ({ data: 'success' }),
                    };
                });

            const requester = new OAuth2Requester({
                access_token: 'old-cc-token',
                grant_type: 'client_credentials',
                fetch: mockFetch,
            });

            requester.getTokenFromClientCredentials = jest
                .fn()
                .mockImplementation(async () => {
                    requester.access_token = 'new-cc-token';
                    return { access_token: 'new-cc-token' };
                });
            requester.refreshAccessToken = jest.fn();

            const result = await requester._get({
                url: 'https://api.example.com/data',
            });

            expect(result).toEqual({ data: 'success' });
            expect(requester.getTokenFromClientCredentials).toHaveBeenCalled();
            expect(requester.refreshAccessToken).not.toHaveBeenCalled();
            expect(capturedHeaders[0].Authorization).toBe(
                'Bearer old-cc-token'
            );
            expect(capturedHeaders[1].Authorization).toBe(
                'Bearer new-cc-token'
            );
        });
    });
});
