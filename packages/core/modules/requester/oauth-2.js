const { Requester } = require('./requester');
const { get } = require('../../assertions');
const { ModuleConstants } = require('../ModuleConstants');

// The rate-limit fields a transport failure copies from the error that
// carried the limit, so the queue worker defers it like the original.
const RATE_LIMIT_FIELDS = [
    'retryAt',
    'waitMs',
    'reason',
    'module',
    'scopeKey',
    'declaredPolicy',
    'minRetryAfterMs',
];
const MAX_CAUSE_DEPTH = 5;

// The error and its causes, at most MAX_CAUSE_DEPTH deep. A cycle ends it.
function causeChain(error) {
    const chain = [];
    let current = error;
    while (
        current &&
        typeof current === 'object' &&
        chain.length < MAX_CAUSE_DEPTH &&
        !chain.includes(current)
    ) {
        chain.push(current);
        current = current.cause;
    }
    return chain;
}

/**
 * OAuth 2.0 Requester - Base class for API modules using OAuth 2.0 authentication.
 *
 * Supports multiple OAuth 2.0 grant types:
 * - `authorization_code` (default): Standard OAuth flow with user consent
 * - `client_credentials`: Server-to-server authentication without user
 * - `password`: Resource Owner Password Credentials grant
 *
 * @extends Requester
 *
 * @example
 * // Authorization Code flow (default)
 * const api = new MyApi({ grant_type: 'authorization_code' });
 * const authUrl = api.getAuthorizationUri();
 * // After user authorizes...
 * await api.getTokenFromCode(code);
 *
 * @example
 * // Client Credentials flow
 * const api = new MyApi({
 *     grant_type: 'client_credentials',
 *     client_id: process.env.CLIENT_ID,
 *     client_secret: process.env.CLIENT_SECRET,
 *     audience: 'https://api.example.com',
 * });
 * await api.getTokenFromClientCredentials();
 */
class OAuth2Requester extends Requester {
    static requesterType = ModuleConstants.authType.oauth2;

    /**
     * Creates an OAuth2Requester instance.
     *
     * @param {Object} params - Configuration parameters
     * @param {string} [params.grant_type='authorization_code'] - OAuth grant type:
     *   'authorization_code', 'client_credentials', or 'password'
     * @param {string} [params.client_id] - OAuth client ID
     * @param {string} [params.client_secret] - OAuth client secret
     * @param {string} [params.redirect_uri] - OAuth redirect URI for authorization code flow
     * @param {string} [params.scope] - OAuth scopes (space-separated)
     * @param {string} [params.authorizationUri] - Authorization endpoint URL
     * @param {string} [params.tokenUri] - Token endpoint URL for exchanging codes/credentials
     * @param {string} [params.baseURL] - Base URL for API requests
     * @param {string} [params.access_token] - Existing access token
     * @param {string} [params.refresh_token] - Existing refresh token
     * @param {Date} [params.accessTokenExpire] - Access token expiration date
     * @param {Date} [params.refreshTokenExpire] - Refresh token expiration date
     * @param {string} [params.audience] - Token audience (for client_credentials)
     * @param {string} [params.username] - Username (for password grant)
     * @param {string} [params.password] - Password (for password grant)
     * @param {string} [params.state] - OAuth state parameter for CSRF protection
     */
    constructor(params) {
        super(params);
        /** @type {string} Delegate type for token update notifications */
        this.DLGT_TOKEN_UPDATE = 'TOKEN_UPDATE';
        /** @type {string} Delegate type for token deauthorization notifications */
        this.DLGT_TOKEN_DEAUTHORIZED = 'TOKEN_DEAUTHORIZED';
        /**
         * @type {string} Delegate type that asks the Module for the stored
         * credential. The requester can then adopt a concurrent invocation's
         * refresh and does not race it. See _adoptNewerCredential.
         */
        this.DLGT_CREDENTIAL_RELOAD = 'CREDENTIAL_RELOAD';

        this.delegateTypes.push(this.DLGT_TOKEN_UPDATE);
        this.delegateTypes.push(this.DLGT_TOKEN_DEAUTHORIZED);
        this.delegateTypes.push(this.DLGT_CREDENTIAL_RELOAD);

        /**
         * Re-read delays after an invalid_grant, in ms. The winner's write
         * can arrive after the loser's rejection (716 ms measured in
         * production). Wait between re-reads before you decide that the
         * credential is dead. Tests can inject other values.
         */
        this.credentialReloadBackoffMs = params?.credentialReloadBackoffMs ?? [
            500, 1000, 1500,
        ];

        /** @type {string} OAuth grant type */
        this.grant_type = get(params, 'grant_type', 'authorization_code');
        /** @type {string|null} OAuth client ID */
        this.client_id = get(params, 'client_id', null);
        /** @type {string|null} OAuth client secret */
        this.client_secret = get(params, 'client_secret', null);
        /** @type {string|null} OAuth redirect URI */
        this.redirect_uri = get(params, 'redirect_uri', null);
        /** @type {string|null} OAuth scopes */
        this.scope = get(params, 'scope', null);
        /** @type {string|null} Authorization endpoint URL */
        this.authorizationUri = get(params, 'authorizationUri', null);
        /** @type {string|null} Token endpoint URL */
        this.tokenUri = get(params, 'tokenUri', null);
        /** @type {string|null} Base URL for API requests */
        this.baseURL = get(params, 'baseURL', null);
        /** @type {string|null} Current access token */
        this.access_token = get(params, 'access_token', null);
        /** @type {string|null} Current refresh token */
        this.refresh_token = get(params, 'refresh_token', null);
        /** @type {Date|null} Access token expiration */
        this.accessTokenExpire = get(params, 'accessTokenExpire', null);
        /** @type {Date|null} Refresh token expiration */
        this.refreshTokenExpire = get(params, 'refreshTokenExpire', null);
        /** @type {string|null} Token audience */
        this.audience = get(params, 'audience', null);
        /** @type {string|null} Username for password grant */
        this.username = get(params, 'username', null);
        /** @type {string|null} Password for password grant */
        this.password = get(params, 'password', null);
        /** @type {string|null} OAuth state for CSRF protection */
        this.state = get(params, 'state', null);

        /** @type {boolean} Whether this requester supports token refresh */
        this.isRefreshable = true;

        /**
         * @type {number} Refresh the access token before a request when it
         * expires within this many ms. 0 turns it off (the default). A
         * module opts in with `static refreshBeforeExpiryMs`; the
         * constructor param overrides the class value. Opt in only when the
         * provider's refresh token survives a refresh, and persist
         * `accessTokenExpire` in `apiPropertiesToPersist.credential` so a
         * new invocation knows the expiry.
         */
        const refreshBeforeExpiryMs =
            params?.refreshBeforeExpiryMs ??
            this.constructor.refreshBeforeExpiryMs ??
            0;
        this.refreshBeforeExpiryMs =
            Number.isFinite(refreshBeforeExpiryMs) && refreshBeforeExpiryMs > 0
                ? refreshBeforeExpiryMs
                : 0;
    }

    /**
     * True when the module opted in (`refreshBeforeExpiryMs` > 0) and a
     * refresh token is held. Off for the `client_credentials` grant:
     * getTokenFromClientCredentials() reports any failure, a 503 too, as
     * invalid auth, which would disable a working credential. Without a
     * refresh token, the provider rejects the refresh, which would also mark
     * the credential invalid.
     *
     * @returns {boolean}
     */
    isProactiveRefreshEnabled() {
        if (!this.refreshBeforeExpiryMs) return false;
        if (this.grant_type === 'client_credentials') return false;
        return Boolean(this.refresh_token);
    }

    /**
     * True when proactive refresh is on and the access token expires within
     * `refreshBeforeExpiryMs`. `accessTokenExpire` can be a Date, or an ISO
     * string from the credential store. An unknown or unreadable expiry
     * returns false: the 401 path handles that token.
     *
     * @returns {boolean}
     */
    _isTokenExpiringSoon() {
        if (!this.isProactiveRefreshEnabled()) return false;
        if (!this.accessTokenExpire) return false;
        const expiresAt = new Date(this.accessTokenExpire).getTime();
        if (Number.isNaN(expiresAt)) return false;
        return expiresAt - Date.now() <= this.refreshBeforeExpiryMs;
    }

    /** True when the URL, without its query, is `tokenUri`, raw or encoded. */
    _isTokenRequest(url) {
        if (!this.tokenUri || typeof url !== 'string') return false;
        const path = url.split('?')[0];
        const tokenPath = String(this.tokenUri).split('?')[0];
        if (path === tokenPath) return true;
        try {
            return path === encodeURI(tokenPath);
        } catch {
            return false;
        }
    }

    /**
     * Sets OAuth tokens and calculates expiration times.
     * Notifies delegates of token update via DLGT_TOKEN_UPDATE.
     *
     * @param {Object} params - Token response from OAuth server
     * @param {string} params.access_token - The access token
     * @param {string} [params.refresh_token] - The refresh token (if provided)
     * @param {number} [params.expires_in] - Access token lifetime in seconds
     * @param {number} [params.x_refresh_token_expires_in] - Refresh token lifetime in seconds
     * @returns {Promise<void>}
     */
    async setTokens(params) {
        this.access_token = get(params, 'access_token');
        const newRefreshToken = get(params, 'refresh_token', null);
        if (newRefreshToken !== null) {
            this.refresh_token = newRefreshToken;
        } else {
            if (this.refresh_token) {
                this.logger.debug('No refresh_token in response, preserving existing', {
                    eventName: `${this.logger.name}.refresh_token_preserved`,
                });
            } else {
                this.logger.debug('No refresh_token in response and none held', {
                    eventName: `${this.logger.name}.refresh_token_absent`,
                });
            }
        }
        const accessExpiresIn = get(params, 'expires_in', null);
        const refreshExpiresIn = get(
            params,
            'x_refresh_token_expires_in',
            null
        );

        this.accessTokenExpire = new Date(Date.now() + accessExpiresIn * 1000);
        if (refreshExpiresIn !== null) {
            this.refreshTokenExpire = new Date(
                Date.now() + refreshExpiresIn * 1000
            );
        }

        // `refresh` tells the module that these tokens renew the credential
        // it holds, so it can write them to that row without a lookup.
        await this.notify(this.DLGT_TOKEN_UPDATE, {
            refresh: this._refreshingAuth === true,
        });
    }

    /**
     * Gets the OAuth authorization URL for initiating the authorization code flow.
     *
     * @returns {string|null} The authorization URL
     */
    getAuthorizationUri() {
        return this.authorizationUri;
    }

    /**
     * Returns authorization requirements for this OAuth flow.
     *
     * @returns {{url: string|null, type: string}} Authorization requirements
     */
    getAuthorizationRequirements() {
        return {
            url: this.getAuthorizationUri(),
            type: 'oauth2',
        };
    }

    /**
     * Exchanges an authorization code for access and refresh tokens.
     * Requires client_id, client_secret, redirect_uri, and tokenUri to be set.
     *
     * @param {string} code - The authorization code from the OAuth callback
     * @returns {Promise<Object>} Token response containing access_token, refresh_token, etc.
     */
    async getTokenFromCode(code) {
        const params = new URLSearchParams();
        params.append('grant_type', 'authorization_code');
        params.append('client_id', this.client_id);
        params.append('client_secret', this.client_secret);
        params.append('redirect_uri', this.redirect_uri);
        params.append('scope', this.scope);
        params.append('code', code);
        const options = {
            body: params,
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            url: this.tokenUri,
        };
        const response = await this._post(options, false);
        await this.setTokens(response);
        return response;
    }

    /**
     * Exchanges an authorization code for tokens using Basic Auth header.
     * Alternative to getTokenFromCode() for OAuth servers requiring Basic Auth.
     * Override getTokenFromCode() in child class to use this instead.
     *
     * @param {string} code - The authorization code from the OAuth callback
     * @returns {Promise<Object>} Token response containing access_token, refresh_token, etc.
     */
    async getTokenFromCodeBasicAuthHeader(code) {
        const params = new URLSearchParams();
        params.append('grant_type', 'authorization_code');
        params.append('client_id', this.client_id);
        params.append('redirect_uri', this.redirect_uri);
        params.append('code', code);

        const options = {
            body: params,
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                Authorization: `Basic ${Buffer.from(
                    `${this.client_id}:${this.client_secret}`
                ).toString('base64')}`,
            },
            url: this.tokenUri,
        };

        const response = await this._post(options, false);
        await this.setTokens(response);
        return response;
    }

    /**
     * Refreshes the access token using the refresh token.
     * Used for authorization_code and password grant types.
     *
     * @param {Object} refreshTokenObject - Object containing refresh_token
     * @param {string} refreshTokenObject.refresh_token - The refresh token
     * @returns {Promise<Object>} New token response
     */
    async refreshAccessToken(refreshTokenObject) {
        this.access_token = undefined;
        const params = new URLSearchParams();
        params.append('grant_type', 'refresh_token');
        params.append('client_id', this.client_id);
        params.append('client_secret', this.client_secret);
        params.append('refresh_token', refreshTokenObject.refresh_token);
        params.append('redirect_uri', this.redirect_uri);

        const options = {
            body: params,
            url: this.tokenUri,
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
            },
        };
        this.logger.debug('Refreshing access token', {
            eventName: `${this.logger.name}.token_refresh_request`,
        });
        const response = await this._post(options, false);
        await this.setTokens(response);
        return response;
    }

    /**
     * Adds OAuth Bearer token to request headers.
     * Clears any existing Authorization header first to prevent stale tokens
     * from being reused after failed refresh attempts.
     *
     * @param {Object} headers - Headers object to modify
     * @returns {Promise<Object>} Headers with Authorization added
     */
    async addAuthHeaders(headers) {
        delete headers.Authorization;
        if (this.access_token) {
            headers.Authorization = `Bearer ${this.access_token}`;
        }

        return headers;
    }

    /**
     * Checks if the requester has valid authentication.
     *
     * @returns {boolean} True if authenticated with valid tokens
     */
    isAuthenticated() {
        return !!(
            this.access_token !== null &&
            this.refresh_token !== null &&
            this.accessTokenExpire &&
            this.refreshTokenExpire
        );
    }

    /**
     * Refreshes authentication based on the configured grant type.
     * - For authorization_code/password: Uses refreshAccessToken() with refresh_token
     * - For client_credentials: Uses getTokenFromClientCredentials() to get new token
     *
     * On failure, notifies delegates via DLGT_INVALID_AUTH.
     *
     * @returns {Promise<boolean>} True if refresh succeeded, false if failed
     */
    async refreshAuth() {
        // The wrapper runs this check before it calls refreshAuth(). Callers
        // that reach this method directly skip the wrapper, so the check runs
        // here for them. The guard keeps it at one read per refresh.
        if (
            !this._isInsideRefreshFlow() &&
            (await this._adoptNewerCredential())
        ) {
            return true;
        }

        this._refreshingAuth = true;
        try {
            // Field names avoid the denied suffixes (token, secret), which
            // would redact these booleans.
            this.logger.debug('Starting token refresh', {
                eventName: `${this.logger.name}.token_refresh_started`,
                grantType: this.grant_type,
                refreshTokenPresent: !!this.refresh_token,
                clientIdPresent: !!this.client_id,
                clientSecretPresent: !!this.client_secret,
                tokenUri: this.tokenUri,
            });

            if (this.grant_type !== 'client_credentials') {
                await this.refreshAccessToken({
                    refresh_token: this.refresh_token,
                });
            } else {
                // getTokenFromClientCredentials() reports a failed token
                // request itself and resolves to undefined. Without this
                // check, the refresh counts as a success with no new token.
                const tokenRes = await this.getTokenFromClientCredentials();
                if (!tokenRes) return false;
            }
            this.logger.info('Token refresh succeeded', {
                eventName: `${this.logger.name}.token_refreshed`,
            });
            return true;
        } catch (error) {
            const moduleName = this.delegate?.name ?? 'unknown module';
            this.logger.debug('Token refresh failed', {
                eventName: `${this.logger.name}.token_refresh_failed`,
                statusCode:
                    error?.statusCode ?? error?.status ?? error?.response?.status,
                reason: error?.message,
            });

            if (!this._isDefinitiveAuthRejection(error)) {
                throw this._transportFailureError(error, moduleName);
            }

            if (await this._adoptNewerCredentialWithBackoff()) return true;

            // The provider rejected the grant, and the store has nothing
            // newer. The credential is dead.
            this.telemetry?.count?.('frigg.auth.refresh_race_lost', 1, {
                module: this._telemetryModuleLabel(),
            });
            // Send the status only. The refresh body contains the
            // client_secret, and FetchError puts the body in its message
            // outside prod.
            await this.notify(this.DLGT_INVALID_AUTH, {
                statusCode: error?.statusCode,
            });
            return false;
        } finally {
            this._refreshingAuth = false;
        }
    }

    /**
     * A timeout, a 429, or a 5xx from the token endpoint says nothing about
     * the credential. The error must stay retryable: the caller fails loudly
     * (worker throw → SQS retry → DLQ) and does not flag a healthy
     * credential. The message is fixed text: the original message can
     * contain a module's request body, and the body carries the
     * client_secret. The original error is the `cause`, so the boundary log
     * (ADR-048) shows what failed. The log serializer redacts the cause like
     * any other error.
     */
    _transportFailureError(error, moduleName) {
        const status =
            error?.statusCode ?? error?.status ?? error?.response?.status;
        const transportError = new Error(
            `[Frigg] Token refresh transport failure for ${moduleName}` +
                (status != null ? ` (status ${status})` : ''),
            error instanceof Error ? { cause: error } : undefined
        );
        transportError.statusCode = status;
        transportError.isTokenRefreshTransportFailure = true;
        // A wrapper error can carry the rate limit in its cause chain.
        const chain = causeChain(error);
        const rateLimited = chain.find((candidate) => candidate.isRateLimited);
        if (rateLimited) {
            transportError.isRateLimited = true;
            for (const field of RATE_LIMIT_FIELDS) {
                if (rateLimited[field] !== undefined) {
                    transportError[field] = rateLimited[field];
                }
            }
        } else if (
            chain.some(
                (candidate) =>
                    Number(
                        candidate.statusCode ??
                            candidate.status ??
                            candidate.response?.status
                    ) === 429
            )
        ) {
            // A 429 is a rate limit even when nothing flagged it. The queue
            // worker defers it (probe interval, as retryAt is unknown)
            // instead of spending SQS receives on it.
            transportError.isRateLimited = true;
            transportError.reason = 'unknown';
            transportError.module = this._telemetryModuleLabel();
        }
        return transportError;
    }

    /**
     * A definitive rejection can mean that another invocation consumed this
     * refresh token first. That invocation's write can be unreadable for a
     * short time. Re-read with a bounded backoff before you decide that the
     * credential is dead.
     */
    async _adoptNewerCredentialWithBackoff() {
        for (const delayMs of this.credentialReloadBackoffMs) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            if (await this._adoptNewerCredential()) {
                this.logger.info(
                    'Adopted a newer credential after a refresh rejection',
                    { eventName: `${this.logger.name}.credential_adopted` }
                );
                this.telemetry?.count?.('frigg.auth.refresh_race_recovered', 1, {
                    module: this._telemetryModuleLabel(),
                });
                return true;
            }
        }
        return false;
    }

    /**
     * True when the token endpoint refused the grant. RFC 6749 §5.2 sets
     * the status: 400, or 401 for invalid_client. A 429 or a 5xx is never a
     * verdict on the credential. Body markers are only a fallback for SDK
     * errors that have no status code. Production FetchErrors have a
     * sanitized body, so a marker cannot be the primary signal.
     */
    _isDefinitiveAuthRejection(error) {
        const status =
            error?.statusCode ?? error?.status ?? error?.response?.status;
        if (status !== undefined && status !== null) {
            return status === 400 || status === 401;
        }
        const haystack = [
            error?.message,
            error?.body,
            typeof error?.error === 'string' ? error.error : null,
            error?.response?.data && JSON.stringify(error.response.data),
        ]
            .filter(Boolean)
            .join(' ');
        return /\b(invalid_grant|invalid_client)\b/i.test(haystack);
    }

    /**
     * Adopts the credential stored in the database if it is newer than the
     * credential from the instance. The refresh token decides "newer": a
     * provider can rotate it and return an identical access-token string.
     * The reload only reads. A reload failure is not fatal: a database blip
     * must not change the auth behavior.
     *
     * @returns {Promise<boolean>} True if the module adopted a newer
     *   credential.
     */
    async _adoptNewerCredential() {
        let stored = null;
        try {
            stored = await this.notify(this.DLGT_CREDENTIAL_RELOAD);
        } catch (_) {
            return false;
        }
        if (!stored?.refresh_token) return false;
        if (stored.refresh_token === this.refresh_token) return false;

        if (stored.access_token) {
            this.access_token = stored.access_token;
        }
        this.refresh_token = stored.refresh_token;
        if (stored.accessTokenExpire !== undefined) {
            this.accessTokenExpire = stored.accessTokenExpire;
        }
        if (stored.refreshTokenExpire !== undefined) {
            this.refreshTokenExpire = stored.refreshTokenExpire;
        }
        return true;
    }

    /**
     * Obtains tokens using the Resource Owner Password Credentials grant.
     * Requires username and password to be set.
     *
     * @returns {Promise<Object|undefined>} Token response or undefined on error
     */
    async getTokenFromUsernamePassword() {
        try {
            const url = this.tokenUri;

            const body = {
                username: this.username,
                password: this.password,
                grant_type: 'password',
            };
            const headers = {
                'Content-Type': 'application/json',
            };

            const tokenRes = await this._post({
                url,
                body,
                headers,
            });

            await this.setTokens(tokenRes);
            return tokenRes;
        } catch (error) {
            // Status only. This request's body holds the password or client
            // secret, and FetchError embeds the body in its message outside
            // prod, so forwarding the error itself would log the credential.
            await this.notify(this.DLGT_INVALID_AUTH, {
                statusCode: error?.statusCode,
            });
        }
    }

    /**
     * Obtains tokens using the Client Credentials grant.
     * Used for server-to-server authentication without a user context.
     * Requires client_id, client_secret, and optionally audience to be set.
     *
     * @returns {Promise<Object|undefined>} Token response or undefined on error
     */
    async getTokenFromClientCredentials() {
        try {
            const url = this.tokenUri;

            const body = {
                audience: this.audience,
                client_id: this.client_id,
                client_secret: this.client_secret,
                grant_type: 'client_credentials',
            };
            const headers = {
                'Content-Type': 'application/json',
            };

            const tokenRes = await this._post({
                url,
                body,
                headers,
            });

            await this.setTokens(tokenRes);
            return tokenRes;
        } catch (error) {
            // Inside refreshAuth(), a 429, a 5xx or a timeout says nothing
            // about the credential: refreshAuth() makes it a retryable
            // transport failure. Only a rejected grant invalidates it.
            if (
                this._refreshingAuth &&
                !this._isDefinitiveAuthRejection(error)
            ) {
                throw error;
            }
            // Status only. This request's body holds the password or client
            // secret, and FetchError embeds the body in its message outside
            // prod, so forwarding the error itself would log the credential.
            await this.notify(this.DLGT_INVALID_AUTH, {
                statusCode: error?.statusCode,
            });
        }
    }
}

module.exports = { OAuth2Requester };
