declare module "@friggframework/module-plugin" {
  import { Delegate, IFriggDelegate } from "@friggframework/core";
  import type { RateLimitHint } from "@friggframework/errors";

  export interface Credential {
    id?: string;
    userId?: string;
    authIsValid?: boolean;
    externalId?: string;
    data?: any;
  }

  export interface Entity {
    id?: string;
    credentialId?: string;
    userId?: string;
    name?: string;
    moduleName?: string;
    externalId?: string;
    data?: any;
  }

  export type MappedEntity = Entity & { id: string; type: any };


  export type RateLimitScope =
    | "credential"
    | "entity"
    | "app"
    | ((requester: Requester) => string | number | null | undefined);

  export type RateLimitSignal = {
    status?: number;
    headers?: { get(name: string): string | null } | object;
    body?: unknown;
  };

  export type RateLimitWindow = {
    name: string;
    limit?: number;
    perMs?: number;
    /**
     * Calls that may go at once in the shared call slots (GCRA tolerance,
     * default 1: strict spacing of perMs / limit).
     */
    burst?: number;
    rollingMs?: number;
    resets?: { at: string; tz: string };
  };

  export type RateLimitHeaderNames = {
    remaining?: string | string[];
    reset?: string | string[];
    resetAfter?: string | string[];
    /** The length of the window, a delta (unit: resetDeltaUnit). */
    window?: string | string[];
  };

  export type RateLimitPolicy = {
    scope?: RateLimitScope;
    windows?: RateLimitWindow[];
    maxConcurrency?: number;
    minRetryAfterMs?: number;
    parsers?: Array<"retryAfter" | "resetHeaders" | "ietf">;
    /** The provider's own names for the headers that resetHeaders reads. */
    headerNames?: RateLimitHeaderNames;
    resetDeltaUnit?: "s" | "ms";
    classify?(
      signal: RateLimitSignal
    ): Partial<Omit<RateLimitHint, "source">> & {
      source?: "header" | "body" | "static";
    } | null | undefined;
    /** Pace calls on the scope key before they are sent (default true). */
    pacing?: boolean;
    /**
     * Keep the block, the retry slots and the call slots of the scope key in
     * the RateLimitState table, so that every worker that calls with the same
     * scope key shares them, for any entity (default false).
     */
    shared?: boolean;
    /**
     * With shared: true, every call takes a shared call slot of the key, so
     * all workers together keep the rate. Default: on when the shortest
     * window is at most 60 s. false turns it off; true uses it also for a
     * longer window.
     */
    sharedCalls?: boolean;
    /** Keyed by reason. Client-safe text and links for the RATE_LIMITED message. */
    userHints?: Record<
      string,
      { message?: string; links?: Array<{ label: string; url: string }> }
    >;
  };

  export class Requester implements IFriggRequester {
    static rateLimit?: RateLimitPolicy;
    static requestTimeoutMs?: number;

    DLGT_INVALID_AUTH: string;
    requestTimeoutMs: number;
    backOff: number[];
    fetch: any;
    isRefreshable: boolean;
    refreshCount: number;

    _delete(options: RequestOptions): Promise<any>;
    _get(options: RequestOptions): Promise<any>;
    _patch(options: RequestOptions): Promise<any>;
    _post(options: RequestOptions, stringify?: boolean): Promise<any>;
    _put(options: RequestOptions): Promise<any>;
    _request(
      url: string,
      options: Omit<RequestOptions, "url">,
      i?: number
    ): Promise<any>;
    parseBody(response: any): Promise<any>;
    refreshAuth(): Promise<any>;
    _adoptNewerCredential(): Promise<boolean>;

    delegate: any;
    delegateTypes: any[];

    notify(delegateString: string, object?: any): Promise<any>;
    receiveNotification(
      notifier: any,
      delegateString: string,
      object?: any
    ): Promise<any>;
  }

  interface IFriggRequester extends IFriggDelegate {
    backOff: number[];
    isRefreshable: boolean;
    refreshCount: number;
    DLGT_INVALID_AUTH: string;
    fetch: any;

    parseBody(response: any): Promise<any>;
    _request(
      url: string,
      options: Omit<RequestOptions, "url">,
      i?: number
    ): Promise<any>;
    _get(options: RequestOptions): Promise<any>;
    _post(options: RequestOptions, stringify?: boolean): Promise<any>;
    _patch(options: RequestOptions): Promise<any>;
    _put(options: RequestOptions): Promise<any>;
    _delete(options: RequestOptions): Promise<any>;
    refreshAuth(): Promise<any>;
    /** Refreshes now through the shared refresh that the 401 retry uses. */
    refreshAuthNow(): Promise<boolean>;
    /** True when a scheduled refresher may refresh ahead of expiry. False by default. */
    isProactiveRefreshEnabled(): boolean;
    _adoptNewerCredential(): Promise<boolean>;
  }

  type RequestOptions = {
    url: string;
    headers?: object;
    query?: object;
    returnFullRes?: boolean;
    body?: any;
  };

  type RequesterConstructor = {
    backOff?: number[];
    fetch?: any;
    random?: () => number;
  };

  export class ApiKeyRequester
    extends Requester
    implements IFriggApiKeyRequester {
    API_KEY_NAME: string;
    API_KEY_VALUE: any;

    constructor(params: RequesterConstructor);
    addAuthHeaders(headers: object): Promise<object>;
    isAuthenticated(): boolean;
    setApiKey(api_key: any): void;
  }

  interface IFriggApiKeyRequester extends IFriggRequester {
    API_KEY_NAME: string;
    API_KEY_VALUE: string;

    addAuthHeaders(headers: object): Promise<object>;
    isAuthenticated(): boolean;
    setApiKey(api_key: string): void;
  }

  export class BasicAuthRequester
    extends Requester
    implements IFriggBasicAuthRequester {
    password: string;
    username: string;

    constructor(params: BasicAuthRequesterConstructor);
    addAuthHeaders(headers: object): Promise<object>;
    isAuthenticated(): boolean;
    setPassword(password: string): void;
    setUsername(username: string): void;
  }

  interface IFriggBasicAuthRequester extends IFriggRequester {
    username: string;
    password: string;

    addAuthHeaders(headers: object): Promise<object>;
    isAuthenticated(): boolean;
    setUsername(username: string): void;
    setPassword(password: string): void;
  }

  type BasicAuthRequesterConstructor = RequesterConstructor & {
    username?: string;
    password?: string;
  };

  export class OAuth2Requester
    extends Requester
    implements IFriggOAuth2Requester {
    DLGT_TOKEN_DEAUTHORIZED: string;
    DLGT_TOKEN_UPDATE: string;
    accessTokenExpire: any;
    access_token: string;
    audience: any;
    authorizationUri: any;
    baseURL: string;
    client_id: string;
    client_secret: string;
    grant_type: string;
    password: string;
    redirect_uri: string;
    refreshTokenExpire: any;
    refresh_token: string;
    scope: string;
    state: any;
    username: string;
    /** Refresh before a request when the token expires within this many ms. 0 is off. */
    refreshBeforeExpiryMs: number;
    static refreshBeforeExpiryMs?: number;

    constructor(params: OAuth2RequesterConstructor);

    /** True when opted in, a refresh token is held, and the grant is not client_credentials. */
    isProactiveRefreshEnabled(): boolean;
    /** Refreshes now through the shared refresh that the 401 retry uses. */
    refreshAuthNow(): Promise<boolean>;

    addAuthHeaders(headers: object): Promise<object>;
    getAuthorizationUri(): string;
    getTokenFromClientCredentials(): Promise<Token>;
    getTokenFromCode(
      code: string,
      exchange?: { codeVerifier?: string }
    ): Promise<Token>;
    getTokenFromCodeBasicAuthHeader(code: string): Promise<Token>;
    getTokenFromUsernamePassword(): Promise<Token>;
    isAuthenticated(): boolean;
    refreshAccessToken(refreshTokenObject: {
      refresh_token: string;
    }): Promise<Token>;
    setTokens(params: Token): Promise<void>;
  }
  interface IFriggOAuth2Requester extends IFriggRequester {
    DLGT_TOKEN_UPDATE: string;
    DLGT_TOKEN_DEAUTHORIZED: string;

    grant_type?: string;
    client_id?: string;
    client_secret?: string;
    redirect_uri?: string;
    scope?: string;
    authorizationUri?: any;
    baseURL?: string;
    access_token?: string;
    refresh_token?: string;
    accessTokenExpire?: any;
    refreshTokenExpire?: any;
    audience?: any;
    username?: string;
    password?: string;
    state?: any;

    setTokens(params: Token): Promise<void>;
    getAuthorizationUri(): string;
    getTokenFromCode(
      code: string,
      exchange?: { codeVerifier?: string }
    ): Promise<Token>;
    getTokenFromCodeBasicAuthHeader(code: string): Promise<Token>;
    refreshAccessToken(refreshTokenObject: {
      refresh_token: string;
    }): Promise<Token>;
    addAuthHeaders(headers: object): Promise<object>;
    isAuthenticated(): boolean;
    refreshAuth(): Promise<void>;
    _adoptNewerCredential(): Promise<boolean>;
    getTokenFromUsernamePassword(): Promise<Token>;
    getTokenFromClientCredentials(): Promise<Token>;
  }

  type Token = {
    access_token?: string;
    refresh_token?: string;
    expires_in: any;
    x_refresh_token_expires_in: any;
  };

  type OAuth2RequesterConstructor = {
    grant_type?: string;
    client_id?: string;
    client_secret?: string;
    redirect_uri?: string;
    scope?: string;
    authorizationUri?: any;
    baseURL?: string;
    access_token?: string;
    refresh_token?: string;
    accessTokenExpire?: any;
    refreshTokenExpire?: any;
    audience?: any;
    username?: string;
    password?: string;
    state?: any;
    refreshBeforeExpiryMs?: number;
  };

  export const ModuleConstants: {
    authType: {
      oauth2: "oauth2";
      oauth1: "oauth1";
      basic: "basic";
      apiKey: "apiKey";
    };
  };
}
