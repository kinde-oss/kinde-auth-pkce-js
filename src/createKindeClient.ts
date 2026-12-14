import {SESSION_PREFIX, storageMap} from './constants/index';

import {
  getClaim,
  getClaimValue,
  getUserOrganizations,
  getIntegerFlag,
  getStringFlag,
  getBooleanFlag,
  getFlag,
  isJWTActive,
  JWT,
  isTokenValid
} from './utils/index';
import {store} from './state/store';
import {
  createTabSync,
  isSuccessResult,
  tokensFromRefreshResult
} from './state/tabSync';
import type {
  AuthOptions,
  KindeClient,
  KindeClientOptions,
  KindeOrganization,
  KindePermission,
  KindePermissions,
  KindeUser,
  OrgOptions,
  RedirectOptions,
  KindeStepUpOptions,
  ErrorProps,
  LogoutOptions,
  GetTokenOptions,
  KindeStateTokenBundle
} from './types';
import {
  generateAuthUrl,
  generatePortalUrl,
  GeneratePortalUrlParams,
  IssuerRouteTypes,
  PromptTypes,
  Scopes,
  setActiveStorage,
  StorageKeys,
  getUserProfile as getUserProfileFromJsUtils,
  LocalStorage,
  checkAuth,
  refreshToken,
  RefreshType,
  setInsecureStorage,
  storageSettings,
  LoginMethodParams,
  base64UrlEncode,
  navigateToKinde,
  exchangeAuthCode,
  LoginOptions,
  UserProfile,
  RefreshTokenResult,
  isCustomDomain,
  base64UrlDecode,
  stepUp as buildStepUpUrl,
  readCallbackAuthenticationError,
  getAuthenticationContext as readSessionAuthenticationContext,
  hasAuthenticationContext as sessionHasAuthenticationContext,
  isStepUpSupported as domainSupportsStepUp,
  type AuthenticationContextRequirement
} from './kindeUtils';
import {getRedirectUrl} from './utils/getRedirectUrl';
import {hasCookie} from './utils/hasCookie/hasCookie';
import {version} from './utils/version';
import {jwtDecode} from 'jwt-decode';

enum AuthEvent {
  login = 'login',
  logout = 'logout',
  register = 'register',
  tokenRefreshed = 'tokenRefreshed'
}

type StateWithKinde = StringProperties & {
  kinde: KindeState;
};
type KindeState = {event: AuthEvent};

type StringProperties = {
  [P in string as P extends 'kinde' ? never : P]: string;
};

type EventTypes = {
  (
    event: AuthEvent.tokenRefreshed,
    state: RefreshTokenResult,
    context: KindeClient
  ): void;
  (
    event: AuthEvent,
    state: Record<string, unknown>,
    context: KindeClient
  ): void;
};

export type KindeCallbacks = {
  onSuccess?: (
    user: UserProfile,
    state: Record<string, unknown>,
    context: KindeClient
  ) => void;
  onError?: (
    props: ErrorProps,
    state: Record<string, string>,
    context: KindeClient
  ) => void;
  onEvent?: EventTypes;
};

const isSameOriginOpener = (): boolean => {
  try {
    const opener = window.opener;
    if (!opener || opener.closed) return false;
    return opener.location.origin === window.location.origin;
  } catch {
    return false;
  }
};

const postAuthResultToOpener = (): void => {
  if (!isSameOriginOpener()) return;
  const searchParams = new URLSearchParams(window.location.search);
  window.opener.postMessage(
    {
      type: 'KINDE_AUTH_RESULT',
      result: Object.fromEntries(searchParams.entries())
    },
    window.location.origin
  );
  window.close();
};

let activeClientTeardown: (() => void) | null = null;

const createKindeClient = async (
  options: KindeClientOptions
): Promise<KindeClient> => {
  if (!options) {
    throw Error('Please provide your Kinde credentials');
  }

  if (options !== Object(options)) {
    throw Error('The Kinde SDK must be initiated with an object');
  }

  const params = new URLSearchParams(window.location.search);
  const hasInvitationCode = params.has('invitation_code');
  const invitationCode = hasInvitationCode
    ? params.get('invitation_code')
    : null;

  const {
    audience,
    client_id: clientId,
    domain,
    is_dangerously_use_local_storage = false,
    redirect_uri,
    logout_uri = redirect_uri,
    on_redirect_callback,
    on_session_restore_callback,
    on_error_callback,
    scope = 'openid profile email offline',
    proxy_redirect_uri,
    _framework,
    _frameworkVersion
  } = options;

  if (audience && typeof audience !== 'string') {
    throw Error('Please supply a valid audience for your api');
  }

  if (scope && typeof scope !== 'string') {
    throw Error('Please supply a valid scope');
  }

  if (!redirect_uri || typeof options.redirect_uri !== 'string') {
    throw Error(
      'Please supply a valid redirect_uri for your users to be redirected after successful authentication'
    );
  }

  if (!domain || typeof domain !== 'string') {
    throw Error(
      'Please supply a valid Kinde domain so we can connect to your account'
    );
  }

  if (typeof is_dangerously_use_local_storage !== 'boolean') {
    throw TypeError(
      'Please supply a boolean value for is_dangerously_use_local_storage'
    );
  }

  const client_id = clientId || 'spa@live';

  activeClientTeardown?.();
  activeClientTeardown = null;

  setActiveStorage(store);

  // If code is running on localhost, it's a development environment
  const isDevelopment =
    location.hostname === 'localhost' || location.hostname === '127.0.0.1';

  // // Indicates using a custom domain on a production environment
  const isUseCookie =
    !isDevelopment &&
    !is_dangerously_use_local_storage &&
    isCustomDomain(domain);

  const isUseLocalStorage = isDevelopment || is_dangerously_use_local_storage;

  // Use LocalStorage from @kinde/js-utils for persistent storage
  const localStorageAdapter = new LocalStorage();
  setInsecureStorage(localStorageAdapter);
  // Without this, checkAuth falls back to the _kbrte cookie path for custom domains,
  // which is inaccessible from localhost, causing a forced re-login on every page load.
  storageSettings.useInsecureForRefreshToken = isUseLocalStorage;

  const tabSync = createTabSync({
    store,
    insecureStorage: localStorageAdapter,
    useInsecureForRefreshToken: isUseLocalStorage
  });

  let inFlightTabCoordination: Promise<RefreshTokenResult> | null = null;
  // Blocks new refresh/checkAuth work once logout starts. In-flight work is
  // awaited in logout() so any cookie Set-Cookie lands before /logout clears it.
  let logoutInProgress = false;
  let destroyed = false;
  let sessionEpoch = 0;

  const runJsUtilsRefresh = async (
    refreshType: RefreshType = RefreshType.refreshToken
  ): Promise<RefreshTokenResult> => {
    const savedHandler = storageSettings.onRefreshHandler;
    storageSettings.onRefreshHandler = undefined;
    try {
      return await refreshToken({
        domain,
        clientId: client_id,
        refreshType
      });
    } finally {
      if (!destroyed && storageSettings.onRefreshHandler === undefined) {
        storageSettings.onRefreshHandler = savedHandler;
      }
    }
  };

  const isSessionCurrent = (epochAtStart: number): boolean =>
    !destroyed && !logoutInProgress && epochAtStart === sessionEpoch;

  const runTabSyncCoordination = async (
    operation: () => Promise<RefreshTokenResult>,
    inProgressErrorMessage: string,
    epochAtStart: number
  ): Promise<RefreshTokenResult> => {
    if (!isSessionCurrent(epochAtStart)) {
      return {
        success: false,
        error: 'Logout in progress'
      };
    }

    const lock = await tabSync.tryWithRefreshLock(operation);

    // Logout may have started while the refresh/checkAuth fetch was in flight.
    // Do not re-apply tokens into memory; logout awaits this promise then clears
    // storage and navigates to /logout (which clears _kbrte after any Set-Cookie).
    if (!isSessionCurrent(epochAtStart)) {
      return {
        success: false,
        error: 'Logout in progress'
      };
    }

    if (lock.ran && isSuccessResult(lock.value)) {
      await tabSync.applyTokensFromResult(lock.value);
      await hydrateUserFromIdToken();
      const tokens = tokensFromRefreshResult(lock.value);
      if (tokens) {
        tabSync.broadcastTokens(tokens);
      }
      return lock.value;
    }

    const waitForPeerTokens =
      !lock.ran || (lock.ran && lock.usedAmbiguousFallback);

    if (waitForPeerTokens) {
      // Another tab holds the lock, or LS lock outcome was ambiguous and refresh failed
      const tokens = await tabSync.waitForTokenBroadcast();
      if (!isSessionCurrent(epochAtStart)) {
        return {
          success: false,
          error: 'Logout in progress'
        };
      }
      if (tokens) {
        await tabSync.applyTokens(tokens);
        return {
          success: true,
          [StorageKeys.accessToken]: tokens.accessToken,
          [StorageKeys.idToken]: tokens.idToken,
          ...(tokens.refreshToken
            ? {[StorageKeys.refreshToken]: tokens.refreshToken}
            : {})
        };
      }
    }

    if (lock.ran) {
      return lock.value;
    }

    return {
      success: false,
      error: inProgressErrorMessage
    };
  };

  const withTabSyncCoordination = (
    operation: () => Promise<RefreshTokenResult>,
    inProgressErrorMessage: string
  ): Promise<RefreshTokenResult> => {
    if (destroyed || logoutInProgress) {
      return Promise.resolve({
        success: false,
        error: 'Logout in progress'
      });
    }

    if (inFlightTabCoordination) {
      return inFlightTabCoordination;
    }

    const epochAtStart = sessionEpoch;
    const coordination = runTabSyncCoordination(
      operation,
      inProgressErrorMessage,
      epochAtStart
    ).finally(() => {
      if (inFlightTabCoordination === coordination) {
        inFlightTabCoordination = null;
      }
    });

    inFlightTabCoordination = coordination;
    return coordination;
  };

  const runRefreshWithTabSync = (
    refreshType: RefreshType = RefreshType.refreshToken
  ) =>
    withTabSyncCoordination(
      () => runJsUtilsRefresh(refreshType),
      'Token refresh in progress in another tab'
    );

  const refreshHandler = (refreshType: RefreshType) =>
    runRefreshWithTabSync(refreshType);
  storageSettings.onRefreshHandler = refreshHandler;

  const runCheckAuthWithTabSync = () =>
    withTabSyncCoordination(async () => {
      const savedHandler = storageSettings.onRefreshHandler;
      storageSettings.onRefreshHandler = undefined;
      try {
        return await checkAuth({domain, clientId: client_id});
      } finally {
        if (!destroyed && storageSettings.onRefreshHandler === undefined) {
          storageSettings.onRefreshHandler = savedHandler;
        }
      }
    }, 'Authentication check in progress in another tab');

  const config = {
    audience,
    client_id,
    redirect_uri,
    authorization_endpoint: `${domain}/oauth2/auth`,
    token_endpoint: `${domain}/oauth2/token`,
    requested_scopes: scope,
    domain,
    _framework,
    _frameworkVersion
  };

  /** @deprecated use `getAccessToken` instead */
  const getToken = async (options: GetTokenOptions = {}) => {
    console.warn(
      '[Kinde] `getToken()` is deprecated and will be removed in a future release. ' +
        'It may return undefined with the new auth flow. Please use `getAccessToken()` instead.'
    );
    return await getTokenType(storageMap.access_token, options);
  };

  /** @deprecated only used for old getToken method which is now deprecated */
  const getTokenType = async (
    tokenType: storageMap,
    options: GetTokenOptions
  ) => {
    const token = store.getItem(
      storageMap.token_bundle
    ) as KindeStateTokenBundle;

    if (!token || options.isForceRefresh) {
      return await useRefreshToken({tokenType});
    }

    const tokenToReturn = store.getItem(tokenType);
    const isTokenActive = isJWTActive(tokenToReturn as JWT);

    if (isTokenActive) {
      return tokenType === storageMap.access_token
        ? token.access_token
        : token.id_token;
    } else {
      return await useRefreshToken({tokenType});
    }
  };

  /* @deprecated only used for old getToken method which is now deprecated */
  const useRefreshToken = async (
    {tokenType} = {tokenType: storageMap.access_token}
  ) => {
    const localStorageRefreshToken = isUseLocalStorage
      ? (localStorageAdapter.getSessionItem(
          StorageKeys.refreshToken
        ) as string) ||
        (localStorage.getItem(storageMap.refresh_token) as string)
      : (store.getItem(storageMap.refresh_token) as string);

    const isCallTokenEndpoint =
      localStorageRefreshToken || (isUseCookie && hasCookie('_kbrte'));
    if (isCallTokenEndpoint) {
      try {
        const response = await fetch(config.token_endpoint, {
          method: 'POST',
          ...(isUseCookie && {credentials: 'include'}),
          headers: new Headers({
            'Content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'Kinde-SDK': `
            ${config._framework || 'JavaScript'}/${
              config._frameworkVersion || version
            }`
          }),
          body: new URLSearchParams({
            client_id: config.client_id,
            grant_type: 'refresh_token',
            ...(!isUseCookie &&
              localStorageRefreshToken && {
                refresh_token: localStorageRefreshToken
              })
          })
        });

        const data = await response.json();

        const stored = setStore(data);

        const tokens = tokensFromRefreshResult({
          success: true,
          [StorageKeys.accessToken]: data.access_token,
          [StorageKeys.idToken]: data.id_token,
          [StorageKeys.refreshToken]: data.refresh_token
        });
        if (stored && tokens) {
          void tabSync.applyTokens(tokens);
          tabSync.broadcastTokens(tokens);
        }

        if (tokenType === storageMap.id_token) {
          return data.id_token;
        }

        return data.access_token;
      } catch (err) {
        console.error(err);
      }
    }
  };

  /* @deprecated only used for old getToken method which is now deprecated */
  const setStore = (data: KindeStateTokenBundle & {error: string}) => {
    if (!data || data.error) return false;

    const idToken = jwtDecode(data.id_token)! as JWT & KindeUser;
    const idTokenHeader = jwtDecode(data.id_token, {header: true});
    const accessToken = jwtDecode(data.access_token);
    const accessTokenHeader = jwtDecode(data.access_token, {header: true});

    const validatorOptions = {
      iss: domain,
      azp: clientId,
      aud: audience
    };
    const isIDValid = isTokenValid(
      {
        payload: idToken,
        header: idTokenHeader
      },
      {...validatorOptions, aud: clientId}
    );
    const isAccessValid = isTokenValid(
      {
        payload: accessToken,
        header: accessTokenHeader
      },
      validatorOptions
    );

    if (isIDValid && isAccessValid) {
      store.setItem(storageMap.token_bundle, data);
      store.setItem(storageMap.access_token, accessToken);
      store.setItem(storageMap.id_token, idToken);
      if (idToken.sub) {
        store.setItem(storageMap.user, {
          id: idToken.sub,
          given_name: idToken.given_name,
          family_name: idToken.family_name,
          email: idToken.email,
          picture: idToken.picture
        });
      }

      if (isUseLocalStorage) {
        localStorage.setItem(storageMap.refresh_token, data.refresh_token);
      } else {
        store.setItem(storageMap.refresh_token, data.refresh_token);
      }
      return true;
    }
    return false;
  };

  const isAuthLockContention = (error?: string): boolean =>
    error === 'Authentication check in progress in another tab' ||
    error === 'Token refresh in progress in another tab';

  const getStoredAccessToken = async (): Promise<string | JWT | undefined> => {
    const sessionToken = (await store.getSessionItem(
      StorageKeys.accessToken
    )) as string | undefined;
    const legacyToken = readLegacyRawToken(storageMap.access_token);
    return sessionToken || legacyToken;
  };

  const isStoredAccessTokenActive = (
    token: string | JWT | undefined
  ): boolean => {
    if (!token) return false;
    if (typeof token === 'string') {
      try {
        return isJWTActive(jwtDecode<JWT>(token));
      } catch {
        return false;
      }
    }
    return isJWTActive(token);
  };

  const readLegacyRawToken = (
    key: storageMap.access_token | storageMap.id_token
  ): string | undefined => {
    const value = store.getItem(key);
    if (typeof value === 'string') return value;
    const bundle = store.getItem(storageMap.token_bundle) as
      KindeStateTokenBundle | undefined;
    return key === storageMap.access_token
      ? bundle?.access_token
      : bundle?.id_token;
  };

  const hydrateUserFromIdToken = async (): Promise<KindeUser | undefined> => {
    const idTokenRaw = await getIdToken();
    if (!idTokenRaw) return;

    try {
      const claims = jwtDecode<JWT & KindeUser>(idTokenRaw);
      if (!claims.sub) return;

      const mappedUser: KindeUser = {
        id: claims.sub,
        given_name: claims.given_name,
        family_name: claims.family_name,
        email: claims.email,
        picture: claims.picture
      };

      store.setItem(storageMap.user, mappedUser);
      return mappedUser;
    } catch {
      return;
    }
  };

  const getAccessToken = async () => {
    const tokenToReturn = await getStoredAccessToken();

    if (isStoredAccessTokenActive(tokenToReturn)) {
      return typeof tokenToReturn === 'string' ? tokenToReturn : undefined;
    }

    // Cookie refresh uses HttpOnly `_kbrte`, which JavaScript cannot inspect,
    // so cookie mode must attempt refresh and let the server validate it.
    // Other modes can skip refresh when no readable credential exists.
    const localStorageRefreshToken = isUseLocalStorage
      ? (localStorageAdapter.getSessionItem(
          StorageKeys.refreshToken
        ) as string) ||
        (localStorage.getItem(storageMap.refresh_token) as string)
      : (store.getItem(storageMap.refresh_token) as string);
    const hasRefreshCredential =
      isUseCookie || Boolean(localStorageRefreshToken);
    if (!hasRefreshCredential) {
      return undefined;
    }

    let result: RefreshTokenResult;
    try {
      result = await runRefreshWithTabSync(
        isUseCookie ? RefreshType.cookie : RefreshType.refreshToken
      );
    } catch {
      // Refresh failed — return undefined without clearing session storage.
      return undefined;
    }

    if (isSuccessResult(result)) {
      return result[StorageKeys.accessToken];
    }

    if (isAuthLockContention(result.error)) {
      const token = await getStoredAccessToken();
      if (isStoredAccessTokenActive(token) && typeof token === 'string') {
        return token;
      }
      return undefined;
    }

    // Refresh failed — return undefined without clearing session storage.
    return undefined;
  };

  const getIdToken = async () => {
    // js-utils stores under StorageKeys.idToken
    const sessionToken = await store.getSessionItem(StorageKeys.idToken);
    const legacyToken = readLegacyRawToken(storageMap.id_token);
    return (sessionToken || legacyToken) as string | undefined;
  };

  const isAuthenticated = async () => {
    // Use the same cookie-vs-storage refresh path as getAccessToken.
    // js-utils isAuthenticated always defaults refreshType to refreshToken,
    // which fails on custom domains where the refresh token lives in _kbrte.
    return Boolean(await getAccessToken());
  };

  const getPermissions = (): KindePermissions => {
    const orgCode = getClaimValue('org_code') as string;
    const permissions = (getClaimValue('permissions') ?? []) as string[];
    return {
      permissions,
      orgCode
    };
  };

  const getPermission = (key: string): KindePermission => {
    const orgCode = getClaimValue('org_code') as string;
    const permissions = (getClaimValue('permissions') ?? []) as string[];
    return {
      isGranted: permissions.some((p) => p === key),
      orgCode
    };
  };

  const getOrganization = (): KindeOrganization => {
    const orgCode = getClaimValue('org_code') as string;
    return {
      orgCode
    };
  };

  const getKindeOriginUrl = () => {
    const url = new URL(window.location.toString());
    url.searchParams.delete('invitation_code');
    url.searchParams.delete('is_invitation');
    return url.toString();
  };

  const isUnsetAuthUrlValue = (value: unknown): boolean =>
    value === undefined ||
    value === null ||
    value === '' ||
    (typeof value === 'number' && Number.isNaN(value));

  const normalizeAuthUrlParams = (
    authUrlParams: NonNullable<AuthOptions['authUrlParams']>
  ) => {
    return Object.fromEntries(
      Object.entries(authUrlParams)
        .filter(([, value]) => !isUnsetAuthUrlValue(value))
        .map(([key, value]) => [key, String(value)])
    );
  };

  const appStateSessionKey = (oauthState: string) =>
    `${SESSION_PREFIX}-app-state-${oauthState}`;

  const readStoredAppState = (oauthState: string): Record<string, unknown> => {
    if (!oauthState) return {};
    try {
      const raw = sessionStorage.getItem(appStateSessionKey(oauthState));
      if (!raw) return {};
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  };

  const redirectToKinde = async (options: RedirectOptions) => {
    const {
      app_state = {},
      prompt,
      is_create_org,
      org_name = '',
      org_code,
      invitation_code,
      authUrlParams = {},
      ...restRedirectOptions
    } = options;

    const params = new URLSearchParams(window.location.search);

    if (!app_state.kindeOriginUrl) {
      app_state.kindeOriginUrl = getKindeOriginUrl();
    }

    const routeType =
      is_create_org || prompt === 'create'
        ? IssuerRouteTypes.register
        : IssuerRouteTypes.login;

    const eventType =
      options.prompt === PromptTypes.create
        ? AuthEvent.register
        : AuthEvent.login;

    const optionsState = params.get('state') || ('' as string);
    const promptType = PromptTypes[options.prompt as keyof typeof PromptTypes];

    const authProps: LoginOptions & AuthOptions = {
      audience,
      clientId: client_id,
      scope: config.requested_scopes.split(' ') as Scopes[],
      supportsReauth: true,
      ...restRedirectOptions,
      prompt: promptType,
      state: base64UrlEncode(
        JSON.stringify({
          kinde: {event: eventType, state: optionsState}
        })
      ),
      redirectURL: getRedirectUrl(redirect_uri)
    };

    if (invitation_code) {
      authProps.invitationCode = invitation_code;
      authProps.isInvitation = true;
    }

    if (org_code) {
      authProps.orgCode = org_code;
    }

    if (is_create_org) {
      authProps.isCreateOrg = is_create_org;
      authProps.orgName = org_name;
    }

    const authUrl = await generateAuthUrl(config.domain, routeType, authProps);

    // Extra query params only. generateAuthUrl already maps redirectURL → redirect_uri,
    // clientId → client_id, acrValues → acr_values, and maxAge → max_age.
    mergeAuthUrlParams(authUrl, authUrlParams);

    rememberAppStateAndNavigate(authUrl, app_state, authProps.state ?? '');
  };

  const rememberAppStateAndNavigate = async (
    authUrl: {url: URL; state: string},
    appState: Record<string, unknown>,
    fallbackState: string
  ) => {
    const oauthState =
      authUrl.url.searchParams.get('state') || authUrl.state || '';
    if (oauthState) {
      try {
        sessionStorage.setItem(
          appStateSessionKey(oauthState),
          JSON.stringify(appState)
        );
      } catch {
        // quota / private mode — callback will not receive app_state
      }
    }

    try {
      return await navigateToKinde({
        url: authUrl.url.toString(),
        handleResult: processAuthResult
      });
    } catch (error) {
      if (on_error_callback) {
        on_error_callback({
          error: 'Error with navigate to Kinde',
          errorDescription: (error as Error).message,
          state: fallbackState,
          appState: {
            kindeOriginUrl: window.location.href
          }
        } as ErrorProps);
      }
    }
  };

  const mergeAuthUrlParams = (
    authUrl: {url: URL},
    authUrlParams: NonNullable<AuthOptions['authUrlParams']>,
    extraReserved: string[] = []
  ) => {
    const reservedParams = new Set([
      'state',
      'client_id',
      'redirect_uri',
      'response_type',
      'scope',
      'code_challenge',
      'code_challenge_method',
      ...extraReserved
    ]);
    for (const [k, v] of Object.entries(
      normalizeAuthUrlParams(authUrlParams)
    )) {
      if (reservedParams.has(k)) continue;
      authUrl.url.searchParams.set(k, v);
    }
  };

  const reportCallbackAuthenticationError = async (
    searchParams: URLSearchParams,
    resolvedAppState?: Record<string, unknown>
  ): Promise<boolean> => {
    const callbackError = await readCallbackAuthenticationError(searchParams);
    if (callbackError.outcome === 'error') {
      const oauthError = callbackError.error;
      on_error_callback?.({
        error: oauthError.error,
        errorDescription: oauthError.errorDescription,
        state: oauthError.state,
        appState: resolvedAppState ?? readStoredAppState(oauthError.state),
        oauthError
      });
      return true;
    }
    if (callbackError.outcome === 'reject') {
      on_error_callback?.({
        error: 'ERR_STATE',
        errorDescription: callbackError.message,
        state: searchParams.get('state') || '',
        appState: resolvedAppState ?? {}
      });
      return true;
    }
    if (searchParams.has('error')) {
      on_error_callback?.({
        error: 'ERR_CHECK_AUTH',
        errorDescription: String(searchParams.get('error')),
        state: '',
        appState: resolvedAppState ?? {}
      });
      return true;
    }
    return false;
  };

  const processAuthResult = async (searchParams: URLSearchParams) => {
    const oauthStateParam = searchParams.get('state') || '';
    let storedAppState: Record<string, unknown> = {};
    if (oauthStateParam) {
      const key = appStateSessionKey(oauthStateParam);
      try {
        const raw = sessionStorage.getItem(key);
        if (raw) {
          storedAppState = JSON.parse(raw) as Record<string, unknown>;
        }
      } catch {
        storedAppState = {};
      }
      sessionStorage.removeItem(key);
    }

    if (await reportCallbackAuthenticationError(searchParams, storedAppState)) {
      return;
    }

    const decoded = base64UrlDecode(oauthStateParam);
    try {
      JSON.parse(decoded) as StateWithKinde;
    } catch (error) {
      console.error('Error parsing state:', error);
      on_error_callback?.({
        error: 'ERR_STATE_PARSE',
        errorDescription: String(error),
        state: oauthStateParam,
        appState: storedAppState
      });
      return;
    }

    try {
      const codeResponse = await exchangeAuthCode({
        urlParams: searchParams,
        domain,
        clientId: client_id,
        redirectURL: getRedirectUrl(options.redirect_uri || redirect_uri),
        autoRefresh: true
      });

      if (codeResponse.success) {
        await tabSync.applyTokensFromResult(codeResponse);
        const syncedTokens = tokensFromRefreshResult(codeResponse);
        if (syncedTokens) {
          tabSync.broadcastTokens(syncedTokens);
        }

        const user =
          (await getUserProfile()) ?? (await hydrateUserFromIdToken());
        if (user) {
          on_redirect_callback?.(user, storedAppState);
        }
      } else {
        on_error_callback?.({
          error: 'ERR_CODE_EXCHANGE',
          errorDescription: codeResponse.error,
          state: oauthStateParam,
          appState: storedAppState
        });
      }
    } catch (error) {
      on_error_callback?.({
        error: 'ERR_POPUP_AUTH',
        errorDescription: String(error),
        state: oauthStateParam,
        appState: storedAppState
      } as ErrorProps);
    }
  };

  const register = async (
    options?: (AuthOptions | LoginMethodParams) & {
      state?: Record<string, string>;
    }
  ) => {
    await redirectToKinde({
      ...options,
      prompt: PromptTypes.create
    });
  };

  const login = async (
    options?: (AuthOptions | LoginMethodParams) & {
      state?: Record<string, string>;
    }
  ) => {
    await redirectToKinde({
      ...options
    });
  };

  const stepUp = async (options: KindeStepUpOptions = {}) => {
    const {
      app_state = {},
      prompt,
      is_create_org,
      org_name = '',
      org_code,
      invitation_code,
      authUrlParams = {},
      acr,
      ...restRedirectOptions
    } = options;

    const promptFromParams = authUrlParams.prompt;
    if (
      prompt === PromptTypes.none ||
      prompt === 'none' ||
      promptFromParams === PromptTypes.none ||
      promptFromParams === 'none'
    ) {
      throw new Error(
        'stepUp cannot send prompt=none. Kinde cannot collect a factor without a screen.'
      );
    }

    if (!app_state.kindeOriginUrl) {
      app_state.kindeOriginUrl = getKindeOriginUrl();
    }

    const params = new URLSearchParams(window.location.search);
    const optionsState = params.get('state') || '';
    const promptType = PromptTypes[prompt as keyof typeof PromptTypes];

    const authUrl = await buildStepUpUrl(domain, {
      audience,
      clientId: client_id,
      scope: config.requested_scopes.split(' ') as Scopes[],
      supportsReauth: true,
      ...restRedirectOptions,
      ...(promptType ? {prompt: promptType} : {}),
      acr,
      state: base64UrlEncode(
        JSON.stringify({
          kinde: {event: AuthEvent.login, state: optionsState}
        })
      ),
      redirectURL: getRedirectUrl(redirect_uri),
      parameters: authUrlParams,
      ...(invitation_code ? {invitationCode: invitation_code} : {}),
      ...(org_code ? {orgCode: org_code} : {}),
      ...(is_create_org ? {isCreateOrg: true, orgName: org_name} : {})
    });

    // prompt, acr_values, and max_age are owned by stepUp, including when an
    // unsupported domain drops acr_values and max_age and sends prompt=login.
    mergeAuthUrlParams(authUrl, authUrlParams, [
      'prompt',
      'acr_values',
      'max_age'
    ]);
    await rememberAppStateAndNavigate(authUrl, app_state, authUrl.state);
  };

  const getAuthenticationContext = () =>
    readSessionAuthenticationContext(domain);

  const hasAuthenticationContext = (
    requirement: AuthenticationContextRequirement
  ) => sessionHasAuthenticationContext(requirement, domain);

  const isStepUpSupported = () => domainSupportsStepUp(domain);

  const createOrg = async (
    options?: (OrgOptions | LoginMethodParams) & {
      state?: Record<string, string>;
    }
  ) => {
    await redirectToKinde({
      ...options,
      prompt: PromptTypes.create,
      is_create_org: true
    });
  };

  const getUser = (): KindeUser => {
    return store.getItem(storageMap.user) as KindeUser;
  };

  const getUserProfile = async () => {
    try {
      const user = await getUserProfileFromJsUtils();

      if (!user) return;

      const mappedUser: KindeUser = {
        id: user.id,
        given_name: user.givenName,
        family_name: user.familyName,
        email: user.email,
        picture: user.picture
      };

      store.setItem(storageMap.user, mappedUser);
      return mappedUser;
    } catch (err) {
      console.error(err);
    }
  };

  const clearLocalAuthState = async (): Promise<void> => {
    await Promise.all([
      store.removeSessionItem(StorageKeys.idToken),
      store.removeSessionItem(StorageKeys.accessToken),
      store.removeSessionItem(StorageKeys.refreshToken),
      localStorageAdapter.removeSessionItem(StorageKeys.refreshToken),
      store.removeItems(
        storageMap.refresh_token,
        storageMap.access_token,
        storageMap.id_token,
        storageMap.user,
        storageMap.token_bundle
      )
    ]);
  };

  const logout = async (options?: string | LogoutOptions) => {
    try {
      const params = new URLSearchParams();

      if (options) {
        if (options && typeof options === 'string') {
          params.append('redirect', options);
        } else if (typeof options === 'object') {
          if (options.redirectUrl || logout_uri) {
            params.append('redirect', options.redirectUrl || logout_uri || '');
          }
          if (options.allSessions) {
            params.append('all_sessions', String(options.allSessions));
          }
        }
      } else {
        params.append('redirect', logout_uri || '');
      }

      // Stop new refreshes/checkAuth. Await any in-flight cookie refresh so its
      // Set-Cookie cannot land after Kinde /logout has already cleared _kbrte.
      logoutInProgress = true;
      sessionEpoch += 1;
      if (inFlightTabCoordination) {
        try {
          await inFlightTabCoordination;
        } catch {
          // Ignore refresh/checkAuth failures during logout.
        }
      }

      await clearLocalAuthState();
      tabSync.broadcastSessionCleared();

      try {
        await navigateToKinde({
          url: `${domain}/logout?${params.toString()}`
        });
        // Keep logoutInProgress true until the document unloads on redirect.
      } catch (error) {
        // Navigation failed (e.g. popup blocked); allow refresh/checkAuth again.
        logoutInProgress = false;
        on_error_callback?.({
          error: 'ERR_POPUP',
          errorDescription: (error as Error).message,
          state: '',
          appState: {}
        });
      }
    } catch (error) {
      on_error_callback?.({
        error: 'ERR_LOGOUT',
        errorDescription: String(error),
        state: '',
        appState: {}
      });
    }
  };

  const portal = async (
    options: Partial<Omit<GeneratePortalUrlParams, 'domain'>> = {}
  ) => {
    try {
      const isAuth = await isAuthenticated();
      if (!isAuth) {
        throw new Error('User must be authenticated to access portal');
      }

      const returnUrl = options.returnUrl || window.location.href;
      const tokens = await getAccessToken();

      if (!tokens) {
        throw new Error('No valid access token found');
      }

      const portalUrl = await generatePortalUrl({
        ...options,
        domain: config.domain,
        returnUrl
      });

      window.location.href = portalUrl.url.toString();
    } catch (err) {
      console.error(err);
    }
  };

  const migrateLegacyRefreshTokenKey = () => {
    if (!isUseLocalStorage) return;
    const oldToken = localStorage.getItem(storageMap.refresh_token);
    if (!oldToken) return;

    const newToken = localStorageAdapter.getSessionItem(
      StorageKeys.refreshToken
    );

    if (!newToken) {
      localStorageAdapter.setSessionItem(StorageKeys.refreshToken, oldToken);
    }

    localStorage.removeItem(storageMap.refresh_token);
  };
  const init = async () => {
    try {
      let checkAuthResult: RefreshTokenResult = {success: false};
      try {
        migrateLegacyRefreshTokenKey();
        // Restores session and refreshes near-expiry tokens via js-utils checkAuth.
        // On custom domains, refresh uses the httpOnly _kbrte cookie (credentials: include);
        // the refresh_token field is intentionally omitted from the POST body.
        // Do not follow this with isAuthenticated()/getAccessToken() — those refresh again.
        checkAuthResult = await runCheckAuthWithTabSync();
      } catch (err) {
        console.warn('checkAuth failed:', err);
        on_error_callback?.({
          error: 'ERR_CHECK_AUTH',
          errorDescription: String(err),
          state: '',
          appState: {}
        });
      }
      const params = new URLSearchParams(window.location.search);

      if (params.has('error')) {
        const errorCode = params.get('error');
        if (errorCode?.toLowerCase() === 'login_link_expired') {
          const reauthState = params.get('reauth_state');
          if (reauthState) {
            login({reauthState: reauthState});
          }
          return;
        }

        // The opener holds the OAuth state and the app callback. Validate there.
        if (isSameOriginOpener() && isKindeRedirect(params)) {
          postAuthResultToOpener();
          return;
        }

        await reportCallbackAuthenticationError(params);
        return;
      }

      const isKindeRedirectUri = isKindeRedirect(params);

      const kindeShouldHandle = isKindeRedirectUri && params.has('code');

      if (hasInvitationCode && invitationCode) {
        await login({invitation_code: invitationCode});
        return;
      }
      if (kindeShouldHandle) {
        if (isSameOriginOpener()) {
          postAuthResultToOpener();
          return;
        }
        await processAuthResult(new URLSearchParams(window.location.search));

        return;
      }

      try {
        const storedAccess = await getStoredAccessToken();
        const hasActiveSession =
          isSuccessResult(checkAuthResult) ||
          isStoredAccessTokenActive(storedAccess);
        if (hasActiveSession) {
          await hydrateUserFromIdToken();
          const user = (await getUserProfile()) ?? getUser();
          if (user && on_session_restore_callback) {
            on_session_restore_callback(user, {
              kindeOriginUrl: window.location.href,
              kinde: {event: 'session_restore'}
            });
          }
        } else {
          store.removeItem(storageMap.user);
        }
      } catch (error) {
        console.warn('Error restoring user session', error);
        on_error_callback?.({
          error: 'ERR_GET_USER_PROFILE',
          errorDescription: String(error),
          state: '',
          appState: {}
        });
      }

      return;
    } catch (error) {
      console.warn('Error in init', error);
      if (on_error_callback) {
        on_error_callback({
          error: 'ERR_INIT',
          errorDescription: String(error),
          state: '',
          appState: {}
        });
      }
    }
  };

  const isKindeRedirect = (searchParams: URLSearchParams) => {
    // Check if the search params hve the code parameter
    const hasOauthCode = searchParams.has('code');
    const hasError = searchParams.has('error');
    if (!hasOauthCode && !hasError) return false;
    // Also check if redirect_uri matches current url
    const {protocol, host, pathname} = window.location;

    const currentRedirectUri = `${protocol}//${host}${pathname}`;
    const expectedRedirectUri = proxy_redirect_uri || redirect_uri;
    return (
      currentRedirectUri === expectedRedirectUri ||
      currentRedirectUri === `${expectedRedirectUri}/`
    );
  };

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    sessionEpoch += 1;
    tabSync.dispose();
    if (storageSettings.onRefreshHandler === refreshHandler) {
      storageSettings.onRefreshHandler = undefined;
    }
    if (activeClientTeardown === destroy) {
      activeClientTeardown = null;
    }
  };

  tabSync.setupListeners({
    onTokensUpdated: () => {
      if (destroyed || logoutInProgress) {
        void clearLocalAuthState();
        return;
      }
      void hydrateUserFromIdToken();
    }
  });
  tabSync.setupVisibilitySync(() => {
    if (destroyed || logoutInProgress) return;
    if (inFlightTabCoordination) return;
    void runCheckAuthWithTabSync()
      .then(async (result) => {
        if (destroyed || logoutInProgress) return;
        if (isSuccessResult(result)) {
          await hydrateUserFromIdToken();
        } else {
          store.removeItem(storageMap.user);
        }
      })
      .catch((error) => {
        console.warn('checkAuth failed:', error);
        on_error_callback?.({
          error: 'ERR_CHECK_AUTH',
          errorDescription: String(error),
          state: '',
          appState: {}
        });
      });
  });

  activeClientTeardown = destroy;

  await init();

  return {
    createOrg,
    getToken,
    getAccessToken,
    getBooleanFlag,
    getClaim,
    getFlag,
    getIdToken,
    getIntegerFlag,
    getOrganization,
    getPermissions,
    getPermission,
    getStringFlag,
    getUser,
    getUserOrganizations,
    getUserProfile,
    isAuthenticated,
    login,
    stepUp,
    getAuthenticationContext,
    hasAuthenticationContext,
    isStepUpSupported,
    logout,
    portal,
    register,
    destroy
  };
};

export default createKindeClient;
