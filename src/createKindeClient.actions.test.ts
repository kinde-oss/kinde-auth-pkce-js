jest.mock('./kindeUtils', () => {
  const actual =
    jest.requireActual<typeof import('./kindeUtils')>('./kindeUtils');
  return {
    ...actual,
    checkAuth: jest.fn(),
    exchangeAuthCode: jest.fn(),
    generatePortalUrl: jest.fn(),
    getUserProfile: jest.fn(),
    refreshToken: jest.fn(),
    navigateToKinde: jest.fn()
  };
});

import createKindeClient from './createKindeClient';
import {SESSION_PREFIX, storageMap} from './constants';
import {
  base64UrlDecode,
  checkAuth,
  generatePortalUrl,
  getUserProfile,
  navigateToKinde,
  refreshToken,
  storageSettings,
  StorageKeys
} from './kindeUtils';
import {store} from './state/store';
import {getAccessTokenStub} from './testData/accessTokenStub';
import {
  activeJwt,
  createDeferred,
  dispatchTabSyncMessage,
  expiredJwt,
  grantingLocks,
  LOCAL_REFRESH_TOKEN_KEY,
  makeJwt,
  nextTimerTick,
  setupBrowserEnv
} from './testData/browserEnv';
import type {KindeClient, KindeClientOptions} from './types';

const mockCheckAuth = checkAuth as jest.Mock;
const mockGeneratePortalUrl = generatePortalUrl as jest.Mock;
const mockGetUserProfile = getUserProfile as jest.Mock;
const mockNavigateToKinde = navigateToKinde as jest.Mock;
const mockRefreshToken = refreshToken as jest.Mock;

const domain = 'https://example.kinde.com';
const redirect_uri = 'http://localhost:3000/';

const clients: KindeClient[] = [];

const createClient = async (options: Partial<KindeClientOptions> = {}) => {
  const client = await createKindeClient({domain, redirect_uri, ...options});
  clients.push(client);
  return client;
};

const navigatedUrl = () =>
  new URL(mockNavigateToKinde.mock.calls[0][0].url as string);

/** The `kinde` object the SDK packs into the OAuth state parameter. */
const kindeState = () =>
  JSON.parse(base64UrlDecode(navigatedUrl().searchParams.get('state')!)).kinde;

beforeEach(() => {
  store.reset();
  mockCheckAuth.mockReset().mockResolvedValue({success: false});
  mockGeneratePortalUrl.mockReset();
  mockGetUserProfile.mockReset().mockResolvedValue(undefined);
  mockRefreshToken.mockReset().mockResolvedValue({success: false});
  mockNavigateToKinde.mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  (console.error as jest.Mock).mockClear();
});

afterEach(() => {
  clients.splice(0).forEach((client) => client.destroy());
  storageSettings.onRefreshHandler = undefined;
  jest.restoreAllMocks();
});

describe('login, register and createOrg', () => {
  it('login sends the user to the authorization endpoint with a login state', async () => {
    setupBrowserEnv();
    const client = await createClient();

    await client.login();

    const url = navigatedUrl();
    expect(`${url.origin}${url.pathname}`).toBe(`${domain}/oauth2/auth`);
    // js-utils drops the trailing slash.
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:3000');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBeTruthy();
    expect(url.searchParams.has('prompt')).toBe(false);
    expect(kindeState()).toEqual({event: 'login', state: ''});
  });

  it('register asks Kinde for the sign-up screen and records a register event', async () => {
    setupBrowserEnv();
    const client = await createClient();

    await client.register();

    expect(navigatedUrl().searchParams.get('prompt')).toBe('create');
    expect(kindeState().event).toBe('register');
  });

  it('createOrg asks Kinde to create an organization with the given name', async () => {
    setupBrowserEnv();
    const client = await createClient();

    await client.createOrg({org_name: 'Acme'});

    const params = navigatedUrl().searchParams;
    expect(params.get('is_create_org')).toBe('true');
    expect(params.get('org_name')).toBe('Acme');
    expect(params.get('prompt')).toBe('create');
  });

  it('carries a state parameter from the current URL into the Kinde state', async () => {
    setupBrowserEnv({search: '?state=from-current-url'});
    const client = await createClient();

    await client.login();

    expect(kindeState()).toEqual({event: 'login', state: 'from-current-url'});
  });

  it('adds extra authUrlParams as strings but never lets them override OAuth parameters', async () => {
    setupBrowserEnv();
    const client = await createClient({client_id: 'my-client'});

    await client.login({
      authUrlParams: {
        connection_id: 'conn_123',
        page_size: 25,
        is_beta: true,
        client_id: 'someone-else',
        redirect_uri: 'https://attacker.example.com/',
        response_type: 'token',
        scope: 'everything',
        state: 'forged',
        code_challenge: 'forged',
        code_challenge_method: 'plain'
      }
    });

    const params = navigatedUrl().searchParams;
    expect(params.get('connection_id')).toBe('conn_123');
    expect(params.get('page_size')).toBe('25');
    expect(params.get('is_beta')).toBe('true');
    expect(params.get('client_id')).toBe('my-client');
    expect(params.get('redirect_uri')).toBe('http://localhost:3000');
    expect(params.get('response_type')).toBe('code');
    expect(params.get('scope')).toBe('openid profile email offline');
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('code_challenge')).not.toBe('forged');
    expect(kindeState().event).toBe('login');
  });

  describe('app_state', () => {
    const storedAppState = (env: ReturnType<typeof setupBrowserEnv>) => {
      const oauthState = navigatedUrl().searchParams.get('state')!;
      return JSON.parse(
        env.sessionStorage.data[`${SESSION_PREFIX}-app-state-${oauthState}`]
      );
    };

    it('is saved for the callback, with the current URL minus invitation parameters', async () => {
      const env = setupBrowserEnv({search: '?tab=billing'});
      const client = await createClient();
      env.location.href =
        'http://localhost:3000/?tab=billing&invitation_code=inv_1&is_invitation=true';

      await client.login({app_state: {returnTo: '/settings'}});

      expect(storedAppState(env)).toEqual({
        returnTo: '/settings',
        kindeOriginUrl: 'http://localhost:3000/?tab=billing'
      });
    });

    it('keeps a kindeOriginUrl supplied by the app', async () => {
      const env = setupBrowserEnv();
      const client = await createClient();

      await client.login({app_state: {kindeOriginUrl: '/custom-origin'}});

      expect(storedAppState(env)).toEqual({kindeOriginUrl: '/custom-origin'});
    });

    it('still redirects when sessionStorage rejects the write', async () => {
      const env = setupBrowserEnv();
      const client = await createClient();
      env.sessionStorage.setItem.mockImplementation((key: string) => {
        if (key.includes('-app-state-')) {
          throw new Error('QuotaExceededError');
        }
      });

      await client.login({app_state: {returnTo: '/settings'}});

      expect(mockNavigateToKinde).toHaveBeenCalledTimes(1);
    });
  });

  describe('when navigation fails', () => {
    it('reports it through the error callback', async () => {
      setupBrowserEnv();
      const on_error_callback = jest.fn();
      const client = await createClient({on_error_callback});
      mockNavigateToKinde.mockImplementation(() => {
        throw new Error('Popup blocked');
      });

      await client.login();

      expect(on_error_callback).toHaveBeenCalledWith({
        error: 'Error with navigate to Kinde',
        errorDescription: 'Popup blocked',
        state: expect.any(String),
        appState: {kindeOriginUrl: 'http://localhost:3000/'}
      });
    });
  });
});

describe('logout', () => {
  const logoutUrl = () => {
    const url = new URL(mockNavigateToKinde.mock.calls[0][0].url as string);
    return {
      endpoint: `${url.origin}${url.pathname}`,
      params: Object.fromEntries(url.searchParams)
    };
  };

  const seedSession = (env: ReturnType<typeof setupBrowserEnv>) => {
    env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
    store.setSessionItem(StorageKeys.accessToken, activeJwt());
    store.setSessionItem(
      StorageKeys.idToken,
      activeJwt({sub: 'kp:user-1', email: 'ada@example.com'})
    );
  };

  it('clears the local session and redirects back to redirect_uri by default', async () => {
    const env = setupBrowserEnv();
    seedSession(env);
    const client = await createClient();
    expect(client.getUser()).toEqual(
      expect.objectContaining({id: 'kp:user-1'})
    );

    await client.logout();

    expect(logoutUrl()).toEqual({
      endpoint: `${domain}/logout`,
      params: {redirect: redirect_uri}
    });
    expect(client.getUser()).toBeNull();
    await expect(client.getIdToken()).resolves.toBeFalsy();
    expect(store.getSessionItem(StorageKeys.accessToken)).toBeNull();
    expect(env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY]).toBeUndefined();
  });

  it('redirects to logout_uri when one is configured', async () => {
    setupBrowserEnv();
    const client = await createClient({
      logout_uri: 'http://localhost:3000/bye'
    });

    await client.logout();

    expect(logoutUrl().params).toEqual({redirect: 'http://localhost:3000/bye'});
  });

  it('accepts the redirect URL as a string', async () => {
    setupBrowserEnv();
    const client = await createClient();

    await client.logout('http://localhost:3000/signed-out');

    expect(logoutUrl().params).toEqual({
      redirect: 'http://localhost:3000/signed-out'
    });
  });

  it('accepts redirectUrl and allSessions as an object', async () => {
    setupBrowserEnv();
    const client = await createClient();

    await client.logout({
      redirectUrl: 'http://localhost:3000/signed-out',
      allSessions: true
    });

    expect(logoutUrl().params).toEqual({
      redirect: 'http://localhost:3000/signed-out',
      all_sessions: 'true'
    });
  });

  it('falls back to logout_uri for an options object without redirectUrl', async () => {
    setupBrowserEnv();
    const client = await createClient();

    await client.logout({});

    expect(logoutUrl().params).toEqual({redirect: redirect_uri});
  });

  it('refuses to refresh once logout has started', async () => {
    const env = setupBrowserEnv();
    const client = await createClient();
    await client.logout();
    // Even if a credential and an expired token reappear.
    env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
    store.setSessionItem(StorageKeys.accessToken, expiredJwt());

    await expect(client.getAccessToken()).resolves.toBeUndefined();
    expect(mockRefreshToken).not.toHaveBeenCalled();
  });

  it('still logs out when an in-flight refresh fails', async () => {
    const env = setupBrowserEnv();
    env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
    store.setSessionItem(StorageKeys.accessToken, expiredJwt());
    const pendingRefresh = createDeferred<unknown>();
    mockRefreshToken.mockReturnValue(pendingRefresh.promise);
    const client = await createClient();

    const pendingToken = client.getAccessToken();
    await nextTimerTick();
    const loggingOut = client.logout();
    await nextTimerTick();
    expect(mockNavigateToKinde).not.toHaveBeenCalled();
    pendingRefresh.reject(new Error('network down'));

    await loggingOut;
    await expect(pendingToken).resolves.toBeUndefined();
    expect(mockNavigateToKinde).toHaveBeenCalledTimes(1);
  });

  describe('when navigation fails', () => {
    it('reports ERR_POPUP and lets the client refresh again', async () => {
      const env = setupBrowserEnv();
      const on_error_callback = jest.fn();
      const client = await createClient({on_error_callback});
      mockNavigateToKinde.mockRejectedValue(new Error('Popup blocked'));

      await client.logout();

      expect(on_error_callback).toHaveBeenCalledWith({
        error: 'ERR_POPUP',
        errorDescription: 'Popup blocked',
        state: '',
        appState: {}
      });

      env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
      store.setSessionItem(StorageKeys.accessToken, expiredJwt());
      const fresh = activeJwt();
      mockRefreshToken.mockResolvedValue({
        success: true,
        [StorageKeys.accessToken]: fresh
      });
      await expect(client.getAccessToken()).resolves.toBe(fresh);
    });
  });

  describe('when clearing local state fails', () => {
    it('reports ERR_LOGOUT and does not navigate', async () => {
      setupBrowserEnv();
      const on_error_callback = jest.fn();
      const client = await createClient({on_error_callback});
      jest
        .spyOn(store, 'removeItems')
        .mockRejectedValueOnce(new Error('storage unavailable'));

      await client.logout();

      expect(on_error_callback).toHaveBeenCalledWith({
        error: 'ERR_LOGOUT',
        errorDescription: 'Error: storage unavailable',
        state: '',
        appState: {}
      });
      expect(mockNavigateToKinde).not.toHaveBeenCalled();
    });
  });
});

describe('messages from other tabs', () => {
  const setupTab = async () => {
    const env = setupBrowserEnv({withDom: true, locks: grantingLocks});
    const client = await createClient();
    return {client, env};
  };

  it('adopts tokens another tab obtained and updates the user', async () => {
    const {client, env} = await setupTab();
    const peerAccess = activeJwt();

    dispatchTabSyncMessage(env, {
      type: 'tokens_updated',
      tokens: {
        accessToken: peerAccess,
        idToken: activeJwt({sub: 'kp:user-1', given_name: 'Ada'})
      }
    });
    await nextTimerTick();

    await expect(client.getAccessToken()).resolves.toBe(peerAccess);
    expect(client.getUser()).toEqual(
      expect.objectContaining({id: 'kp:user-1', given_name: 'Ada'})
    );
  });

  it('signs out when another tab signs out', async () => {
    const {client, env} = await setupTab();
    store.setSessionItem(StorageKeys.accessToken, activeJwt());
    store.setItem(storageMap.user, {id: 'kp:user-1'});

    dispatchTabSyncMessage(env, {type: 'session_cleared'});

    await expect(client.isAuthenticated()).resolves.toBe(false);
    expect(client.getUser()).toBeNull();
  });

  it('discards tokens that arrive from another tab after logout has started', async () => {
    const {client, env} = await setupTab();
    await client.logout();

    dispatchTabSyncMessage(env, {
      type: 'tokens_updated',
      tokens: {
        accessToken: activeJwt(),
        idToken: activeJwt({sub: 'kp:user-1'})
      }
    });
    await nextTimerTick();
    await nextTimerTick();

    expect(store.getSessionItem(StorageKeys.accessToken)).toBeNull();
    expect(store.getSessionItem(StorageKeys.idToken)).toBeNull();
    expect(client.getUser()).toBeNull();
  });
});

describe('portal', () => {
  // The implementation defaults every option, but the public KindeClient type
  // still requires returnUrl, so the no-argument form needs a cast.
  const openPortal = (client: KindeClient, options?: {returnUrl?: string}) =>
    (client.portal as (options?: {returnUrl?: string}) => Promise<void>)(
      options
    );

  it('logs an error and stays put when the user is not signed in', async () => {
    const env = setupBrowserEnv();
    const client = await createClient();

    await openPortal(client, {});

    expect(console.error).toHaveBeenCalledWith(
      new Error('User must be authenticated to access portal')
    );
    expect(mockGeneratePortalUrl).not.toHaveBeenCalled();
    expect(env.location.href).toBe('http://localhost:3000/');
  });

  it('opens the portal and returns to the current page by default', async () => {
    const env = setupBrowserEnv();
    store.setSessionItem(StorageKeys.accessToken, activeJwt());
    mockGeneratePortalUrl.mockResolvedValue({
      url: new URL('https://example.kinde.com/portal/session')
    });
    const client = await createClient();

    await openPortal(client);

    expect(mockGeneratePortalUrl).toHaveBeenCalledWith({
      domain,
      returnUrl: 'http://localhost:3000/'
    });
    expect(env.location.href).toBe('https://example.kinde.com/portal/session');
  });

  it('passes returnUrl and subNav through', async () => {
    setupBrowserEnv();
    store.setSessionItem(StorageKeys.accessToken, activeJwt());
    mockGeneratePortalUrl.mockResolvedValue({
      url: new URL('https://example.kinde.com/portal/session')
    });
    const client = await createClient();

    await client.portal({
      returnUrl: 'http://localhost:3000/account',
      subNav: 'profile' as never
    });

    expect(mockGeneratePortalUrl).toHaveBeenCalledWith({
      domain,
      returnUrl: 'http://localhost:3000/account',
      subNav: 'profile'
    });
  });

  it('logs an error and stays put when the portal URL cannot be generated', async () => {
    const env = setupBrowserEnv();
    store.setSessionItem(StorageKeys.accessToken, activeJwt());
    mockGeneratePortalUrl.mockRejectedValue(new Error('portal unavailable'));
    const client = await createClient();

    await openPortal(client, {});

    expect(console.error).toHaveBeenCalledWith(new Error('portal unavailable'));
    expect(env.location.href).toBe('http://localhost:3000/');
  });
});

describe('permissions and organization', () => {
  it('reads permissions and the organization from the access token', async () => {
    setupBrowserEnv();
    store.setSessionItem(
      StorageKeys.accessToken,
      makeJwt(getAccessTokenStub())
    );
    const client = await createClient();

    expect(client.getPermissions()).toEqual({
      orgCode: 'org_1234567890',
      permissions: [
        'create:competitions',
        'delete:competitions',
        'view:stats',
        'invite:users'
      ]
    });
    expect(client.getPermission('view:stats')).toEqual({
      orgCode: 'org_1234567890',
      isGranted: true
    });
    expect(client.getPermission('delete:everything')).toEqual({
      orgCode: 'org_1234567890',
      isGranted: false
    });
    expect(client.getOrganization()).toEqual({orgCode: 'org_1234567890'});
    expect(client.getClaim('org_code')).toEqual({
      name: 'org_code',
      value: 'org_1234567890'
    });
    expect(client.getStringFlag('theme', 'blue')).toBe('pink');
  });

  it('returns empty permissions when the token has no permissions claim', async () => {
    setupBrowserEnv();
    store.setSessionItem(StorageKeys.accessToken, activeJwt({sub: 'kp:1'}));
    const client = await createClient();

    expect(client.getPermissions()).toEqual({orgCode: null, permissions: []});
    expect(client.getPermission('view:stats')).toEqual({
      orgCode: null,
      isGranted: false
    });
    expect(client.getOrganization()).toEqual({orgCode: null});
    expect(client.getUserOrganizations()).toEqual({orgCodes: []});
  });
});
