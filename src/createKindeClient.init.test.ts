jest.mock('./kindeUtils', () => {
  const actual =
    jest.requireActual<typeof import('./kindeUtils')>('./kindeUtils');
  return {
    ...actual,
    checkAuth: jest.fn(),
    exchangeAuthCode: jest.fn(),
    getUserProfile: jest.fn(),
    refreshToken: jest.fn(),
    navigateToKinde: jest.fn()
  };
});

import createKindeClient from './createKindeClient';
import {SESSION_PREFIX, storageMap} from './constants';
import {
  checkAuth,
  exchangeAuthCode,
  getUserProfile,
  navigateToKinde,
  storageSettings,
  StorageKeys
} from './kindeUtils';
import {store} from './state/store';
import {
  activeJwt,
  makeOauthState,
  setupBrowserEnv,
  waitFor
} from './testData/browserEnv';
import type {KindeClient, KindeClientOptions} from './types';

const mockCheckAuth = checkAuth as jest.Mock;
const mockExchangeAuthCode = exchangeAuthCode as jest.Mock;
const mockGetUserProfile = getUserProfile as jest.Mock;
const mockNavigateToKinde = navigateToKinde as jest.Mock;

const domain = 'https://example.kinde.com';
const redirect_uri = 'http://localhost:3000/';
const oauthState = makeOauthState();
const appStateKey = `${SESSION_PREFIX}-app-state-${oauthState}`;
const callbackSearch = `?code=auth-code&state=${oauthState}`;

const clients: KindeClient[] = [];

const createClient = async (options: Partial<KindeClientOptions> = {}) => {
  const client = await createKindeClient({domain, redirect_uri, ...options});
  clients.push(client);
  return client;
};

const navigatedUrl = () =>
  new URL(mockNavigateToKinde.mock.calls[0][0].url as string);

beforeEach(() => {
  store.reset();
  mockCheckAuth.mockReset().mockResolvedValue({success: false});
  mockExchangeAuthCode.mockReset().mockResolvedValue({success: true});
  mockGetUserProfile.mockReset().mockResolvedValue(undefined);
  mockNavigateToKinde.mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  (console.error as jest.Mock).mockClear();
});

afterEach(() => {
  clients.splice(0).forEach((client) => client.destroy());
  storageSettings.onRefreshHandler = undefined;
  jest.restoreAllMocks();
});

describe('createKindeClient option validation', () => {
  beforeEach(() => {
    setupBrowserEnv();
  });

  it.each([
    [undefined, 'Please provide your Kinde credentials'],
    ['not-an-object', 'The Kinde SDK must be initiated with an object'],
    [
      {domain, redirect_uri, audience: 123},
      'Please supply a valid audience for your api'
    ],
    [{domain, redirect_uri, scope: 123}, 'Please supply a valid scope'],
    [{domain}, 'Please supply a valid redirect_uri'],
    [{domain, redirect_uri: 42}, 'Please supply a valid redirect_uri'],
    [{redirect_uri}, 'Please supply a valid Kinde domain'],
    [{redirect_uri, domain: 42}, 'Please supply a valid Kinde domain'],
    [
      {domain, redirect_uri, is_dangerously_use_local_storage: 'yes'},
      'Please supply a boolean value for is_dangerously_use_local_storage'
    ]
  ])('rejects %j', async (options, message) => {
    await expect(
      createKindeClient(options as unknown as KindeClientOptions)
    ).rejects.toThrow(message);
    expect(mockCheckAuth).not.toHaveBeenCalled();
  });

  it('defaults client_id to spa@live and scope to openid profile email offline', async () => {
    const client = await createClient();

    await client.login();

    expect(navigatedUrl().searchParams.get('client_id')).toBe('spa@live');
    expect(navigatedUrl().searchParams.get('scope')).toBe(
      'openid profile email offline'
    );
  });

  it('uses the supplied client_id, scope and audience', async () => {
    const client = await createClient({
      client_id: 'my-client',
      scope: 'openid',
      audience: 'https://api.example.com'
    });

    await client.login();

    expect(navigatedUrl().searchParams.get('client_id')).toBe('my-client');
    expect(navigatedUrl().searchParams.get('scope')).toBe('openid');
    expect(navigatedUrl().searchParams.get('audience')).toBe(
      'https://api.example.com'
    );
  });
});

describe('createKindeClient startup auth check', () => {
  it('reports ERR_CHECK_AUTH when checkAuth throws, and still returns a client', async () => {
    setupBrowserEnv();
    mockCheckAuth.mockRejectedValue(new Error('network down'));
    const on_error_callback = jest.fn();

    const client = await createClient({on_error_callback});

    expect(on_error_callback).toHaveBeenCalledWith({
      error: 'ERR_CHECK_AUTH',
      errorDescription: 'Error: network down',
      state: '',
      appState: {}
    });
    await expect(client.isAuthenticated()).resolves.toBe(false);
  });
});

describe('createKindeClient error query parameter', () => {
  // Kinde sends reauth_state as base64 JSON; js-utils merges it into the auth request.
  const reauthState = btoa(JSON.stringify({login_hint: 'ada@example.com'}));

  it('restarts login with the reauth state when the login link expired', async () => {
    setupBrowserEnv({
      search: `?error=login_link_expired&reauth_state=${reauthState}`
    });
    const on_error_callback = jest.fn();

    await createClient({on_error_callback});
    // init() starts this login without awaiting it.
    await waitFor(() => mockNavigateToKinde.mock.calls.length > 0);

    expect(mockNavigateToKinde).toHaveBeenCalledTimes(1);
    expect(navigatedUrl().searchParams.get('login_hint')).toBe(
      'ada@example.com'
    );
    expect(on_error_callback).not.toHaveBeenCalled();
  });

  it('does nothing for an expired login link without a reauth state', async () => {
    setupBrowserEnv({search: '?error=login_link_expired'});
    const on_error_callback = jest.fn();

    await createClient({on_error_callback});

    expect(mockNavigateToKinde).not.toHaveBeenCalled();
    expect(on_error_callback).not.toHaveBeenCalled();
  });

  it('reports any other error code through the error callback', async () => {
    setupBrowserEnv({search: '?error=access_denied'});
    const on_error_callback = jest.fn();
    const on_session_restore_callback = jest.fn();

    await createClient({on_error_callback, on_session_restore_callback});

    expect(on_error_callback).toHaveBeenCalledWith({
      error: 'ERR_CHECK_AUTH',
      errorDescription: 'access_denied',
      state: '',
      appState: {}
    });
    expect(mockExchangeAuthCode).not.toHaveBeenCalled();
    expect(on_session_restore_callback).not.toHaveBeenCalled();
  });
});

describe('createKindeClient redirect callback handling', () => {
  const exchangeSuccess = (idTokenPayload?: Record<string, unknown>) => {
    const result = {
      success: true,
      [StorageKeys.accessToken]: activeJwt({sub: 'kp:user-1'}),
      ...(idTokenPayload
        ? {[StorageKeys.idToken]: activeJwt(idTokenPayload)}
        : {}),
      [StorageKeys.refreshToken]: 'refresh-from-exchange'
    };
    mockExchangeAuthCode.mockResolvedValue(result);
    return result;
  };

  it('stores exchanged tokens and builds the user from the ID token when the profile lookup returns nothing', async () => {
    const env = setupBrowserEnv({search: callbackSearch});
    env.sessionStorage.data[appStateKey] = JSON.stringify({returnTo: '/home'});
    const result = exchangeSuccess({
      sub: 'kp:user-1',
      given_name: 'Ada',
      family_name: 'Lovelace',
      email: 'ada@example.com',
      picture: 'https://example.com/ada.png'
    });
    const on_redirect_callback = jest.fn();

    const client = await createClient({on_redirect_callback});

    const expectedUser = {
      id: 'kp:user-1',
      given_name: 'Ada',
      family_name: 'Lovelace',
      email: 'ada@example.com',
      picture: 'https://example.com/ada.png'
    };
    expect(mockExchangeAuthCode).toHaveBeenCalledWith(
      expect.objectContaining({
        domain,
        clientId: 'spa@live',
        redirectURL: redirect_uri,
        autoRefresh: true
      })
    );
    expect(on_redirect_callback).toHaveBeenCalledWith(expectedUser, {
      returnTo: '/home'
    });
    expect(client.getUser()).toEqual(expectedUser);
    await expect(client.getAccessToken()).resolves.toBe(
      result[StorageKeys.accessToken]
    );
    // The stored app state is single-use.
    expect(env.sessionStorage.data[appStateKey]).toBeUndefined();
    // Development mode mirrors the refresh token to localStorage.
    expect(env.localStorage.data.kinde_refreshToken0).toBe(
      'refresh-from-exchange'
    );
  });

  it('prefers the user profile from js-utils over ID token claims', async () => {
    setupBrowserEnv({search: callbackSearch});
    exchangeSuccess({sub: 'kp:from-id-token'});
    mockGetUserProfile.mockResolvedValue({
      id: 'kp:from-profile',
      givenName: 'Grace',
      familyName: 'Hopper',
      email: 'grace@example.com',
      picture: null
    });
    const on_redirect_callback = jest.fn();

    await createClient({on_redirect_callback});

    expect(on_redirect_callback).toHaveBeenCalledWith(
      {
        id: 'kp:from-profile',
        given_name: 'Grace',
        family_name: 'Hopper',
        email: 'grace@example.com',
        picture: null
      },
      {}
    );
  });

  it('does not call the redirect callback when no user can be resolved', async () => {
    setupBrowserEnv({search: callbackSearch});
    // No ID token in the exchange result, and none stored.
    exchangeSuccess();
    const on_redirect_callback = jest.fn();
    const on_error_callback = jest.fn();

    await createClient({on_redirect_callback, on_error_callback});

    expect(on_redirect_callback).not.toHaveBeenCalled();
    expect(on_error_callback).not.toHaveBeenCalled();
  });

  it('does not build a user from an ID token without a subject', async () => {
    setupBrowserEnv({search: callbackSearch});
    exchangeSuccess({email: 'nobody@example.com'});
    const on_redirect_callback = jest.fn();

    const client = await createClient({on_redirect_callback});

    expect(on_redirect_callback).not.toHaveBeenCalled();
    expect(client.getUser()).toBeNull();
  });

  it('falls back to empty app state when the stored value is not JSON', async () => {
    const env = setupBrowserEnv({search: callbackSearch});
    env.sessionStorage.data[appStateKey] = '{broken';
    exchangeSuccess({sub: 'kp:user-1'});
    const on_redirect_callback = jest.fn();

    await createClient({on_redirect_callback});

    expect(on_redirect_callback).toHaveBeenCalledWith(expect.anything(), {});
    expect(env.sessionStorage.removeItem).toHaveBeenCalledWith(appStateKey);
  });

  it('reports ERR_STATE_PARSE when the state parameter is missing', async () => {
    setupBrowserEnv({search: '?code=auth-code'});
    const on_error_callback = jest.fn();

    await createClient({on_error_callback});

    expect(on_error_callback).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'ERR_STATE_PARSE',
        state: '',
        appState: {}
      })
    );
    expect(mockExchangeAuthCode).not.toHaveBeenCalled();
  });

  it('reports ERR_STATE_PARSE with the stored app state when the state is not valid JSON', async () => {
    const badState = 'bm90LWpzb24'; // base64url of "not-json"
    const env = setupBrowserEnv({search: `?code=auth-code&state=${badState}`});
    env.sessionStorage.data[`${SESSION_PREFIX}-app-state-${badState}`] =
      JSON.stringify({returnTo: '/home'});
    const on_error_callback = jest.fn();

    await createClient({on_error_callback});

    expect(on_error_callback).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'ERR_STATE_PARSE',
        state: badState,
        appState: {returnTo: '/home'}
      })
    );
    expect(mockExchangeAuthCode).not.toHaveBeenCalled();
  });

  it('reports ERR_CODE_EXCHANGE when the exchange is rejected by Kinde', async () => {
    const env = setupBrowserEnv({search: callbackSearch});
    env.sessionStorage.data[appStateKey] = JSON.stringify({returnTo: '/home'});
    mockExchangeAuthCode.mockResolvedValue({
      success: false,
      error: 'invalid_grant'
    });
    const on_error_callback = jest.fn();
    const on_redirect_callback = jest.fn();

    await createClient({on_error_callback, on_redirect_callback});

    expect(on_error_callback).toHaveBeenCalledWith({
      error: 'ERR_CODE_EXCHANGE',
      errorDescription: 'invalid_grant',
      state: oauthState,
      appState: {returnTo: '/home'}
    });
    expect(on_redirect_callback).not.toHaveBeenCalled();
  });

  it('reports ERR_POPUP_AUTH when the exchange throws', async () => {
    setupBrowserEnv({search: callbackSearch});
    mockExchangeAuthCode.mockRejectedValue(new Error('fetch failed'));
    const on_error_callback = jest.fn();

    await createClient({on_error_callback});

    expect(on_error_callback).toHaveBeenCalledWith({
      error: 'ERR_POPUP_AUTH',
      errorDescription: 'Error: fetch failed',
      state: oauthState,
      appState: {}
    });
  });

  describe('redirect URI matching', () => {
    it('ignores a code parameter on a page that is not the redirect URI', async () => {
      setupBrowserEnv({search: callbackSearch, pathname: '/somewhere-else'});

      await createClient();

      expect(mockExchangeAuthCode).not.toHaveBeenCalled();
    });

    it('accepts the redirect URI with a trailing slash added by the host', async () => {
      setupBrowserEnv({search: callbackSearch, pathname: '/callback/'});

      await createClient({redirect_uri: 'http://localhost:3000/callback'});

      expect(mockExchangeAuthCode).toHaveBeenCalledTimes(1);
    });

    it('matches against proxy_redirect_uri when one is set', async () => {
      setupBrowserEnv({search: callbackSearch, pathname: '/proxied'});

      await createClient({
        proxy_redirect_uri: 'http://localhost:3000/proxied'
      });

      expect(mockExchangeAuthCode).toHaveBeenCalledTimes(1);
      // The token exchange still uses the registered redirect_uri.
      expect(mockExchangeAuthCode).toHaveBeenCalledWith(
        expect.objectContaining({redirectURL: redirect_uri})
      );
    });
  });

  describe('popup windows', () => {
    it('posts the auth result to a same-origin opener and closes itself', async () => {
      const opener = {
        closed: false,
        location: {origin: 'http://localhost:3000'},
        postMessage: jest.fn()
      };
      const env = setupBrowserEnv({search: callbackSearch, opener});

      await createClient();

      expect(opener.postMessage).toHaveBeenCalledWith(
        {
          type: 'KINDE_AUTH_RESULT',
          result: {code: 'auth-code', state: oauthState}
        },
        'http://localhost:3000'
      );
      expect(env.window.close).toHaveBeenCalledTimes(1);
      expect(mockExchangeAuthCode).not.toHaveBeenCalled();
    });

    it('handles the code itself when the opener has been closed', async () => {
      const opener = {
        closed: true,
        location: {origin: 'http://localhost:3000'},
        postMessage: jest.fn()
      };
      setupBrowserEnv({search: callbackSearch, opener});

      await createClient();

      expect(opener.postMessage).not.toHaveBeenCalled();
      expect(mockExchangeAuthCode).toHaveBeenCalledTimes(1);
    });

    it('handles the code itself when the opener is on another origin', async () => {
      const opener = {
        closed: false,
        location: {origin: 'https://other.example.com'},
        postMessage: jest.fn()
      };
      setupBrowserEnv({search: callbackSearch, opener});

      await createClient();

      expect(opener.postMessage).not.toHaveBeenCalled();
      expect(mockExchangeAuthCode).toHaveBeenCalledTimes(1);
    });

    it('handles the code itself when reading the opener origin throws', async () => {
      const opener = {
        closed: false,
        get location(): never {
          throw new Error('Blocked a frame with origin');
        },
        postMessage: jest.fn()
      };
      setupBrowserEnv({search: callbackSearch, opener});

      await createClient();

      expect(opener.postMessage).not.toHaveBeenCalled();
      expect(mockExchangeAuthCode).toHaveBeenCalledTimes(1);
    });

    it('reports ERR_INIT when posting to the opener fails', async () => {
      const opener = {
        closed: false,
        location: {origin: 'http://localhost:3000'},
        postMessage: jest.fn(() => {
          throw new Error('postMessage failed');
        })
      };
      setupBrowserEnv({search: callbackSearch, opener});
      const on_error_callback = jest.fn();

      await createClient({on_error_callback});

      expect(on_error_callback).toHaveBeenCalledWith({
        error: 'ERR_INIT',
        errorDescription: 'Error: postMessage failed',
        state: '',
        appState: {}
      });
    });
  });
});

describe('createKindeClient session restore', () => {
  const seedActiveSession = (idTokenPayload: Record<string, unknown>) => {
    store.setSessionItem(StorageKeys.accessToken, activeJwt());
    store.setSessionItem(StorageKeys.idToken, activeJwt(idTokenPayload));
  };

  it('reports ERR_GET_USER_PROFILE when the restore callback throws', async () => {
    setupBrowserEnv();
    seedActiveSession({sub: 'kp:user-1'});
    const on_error_callback = jest.fn();
    const on_session_restore_callback = jest.fn(() => {
      throw new Error('app callback bug');
    });

    await createClient({on_error_callback, on_session_restore_callback});

    expect(on_error_callback).toHaveBeenCalledWith({
      error: 'ERR_GET_USER_PROFILE',
      errorDescription: 'Error: app callback bug',
      state: '',
      appState: {}
    });
  });

  it('falls back to ID token claims when the profile lookup throws', async () => {
    setupBrowserEnv();
    seedActiveSession({sub: 'kp:user-1', email: 'ada@example.com'});
    mockGetUserProfile.mockRejectedValue(new Error('profile unavailable'));
    const on_session_restore_callback = jest.fn();

    const client = await createClient({on_session_restore_callback});

    expect(console.error).toHaveBeenCalledWith(expect.any(Error));
    expect(on_session_restore_callback).toHaveBeenCalledWith(
      expect.objectContaining({id: 'kp:user-1', email: 'ada@example.com'}),
      {
        kindeOriginUrl: 'http://localhost:3000/',
        kinde: {event: 'session_restore'}
      }
    );
    await expect(client.getUserProfile()).resolves.toBeUndefined();
  });

  it('does not call the restore callback when the session has no resolvable user', async () => {
    setupBrowserEnv();
    seedActiveSession({email: 'no-subject@example.com'});
    const on_session_restore_callback = jest.fn();

    await createClient({on_session_restore_callback});

    expect(on_session_restore_callback).not.toHaveBeenCalled();
  });

  it('treats an active token in the legacy token bundle as a session', async () => {
    setupBrowserEnv();
    store.setItem(storageMap.token_bundle, {
      access_token: activeJwt(),
      id_token: activeJwt({sub: 'kp:legacy-user'})
    });
    const on_session_restore_callback = jest.fn();

    const client = await createClient({on_session_restore_callback});

    expect(on_session_restore_callback).toHaveBeenCalledWith(
      expect.objectContaining({id: 'kp:legacy-user'}),
      expect.anything()
    );
    await expect(client.getIdToken()).resolves.toBe(
      (store.getItem(storageMap.token_bundle) as {id_token: string}).id_token
    );
  });

  it('does not treat an undecodable stored access token as a session', async () => {
    setupBrowserEnv();
    store.setSessionItem(StorageKeys.accessToken, 'not-a-jwt');
    store.setItem(storageMap.user, {id: 'kp:stale'});
    const on_session_restore_callback = jest.fn();

    const client = await createClient({on_session_restore_callback});

    expect(on_session_restore_callback).not.toHaveBeenCalled();
    expect(client.getUser()).toBeNull();
  });
});
