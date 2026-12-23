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
import {storageMap} from './constants';
import {
  checkAuth,
  getUserProfile,
  navigateToKinde,
  refreshToken,
  RefreshType,
  storageSettings,
  StorageKeys
} from './kindeUtils';
import {store} from './state/store';
import * as tabSyncModule from './state/tabSync';
import {
  activeJwt,
  createDeferred,
  createSwitchableLocks,
  dispatchTabSyncMessage,
  expiredJwt,
  grantingLocks,
  LOCAL_REFRESH_TOKEN_KEY,
  makeJwt,
  nextTimerTick,
  nowInSeconds,
  setupBrowserEnv
} from './testData/browserEnv';
import type {KindeClient, KindeClientOptions} from './types';
import {version} from './utils/version';

const mockCheckAuth = checkAuth as jest.Mock;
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

const refreshSuccess = (accessToken: string, extra = {}) => ({
  success: true,
  [StorageKeys.accessToken]: accessToken,
  ...extra
});

beforeEach(() => {
  store.reset();
  mockCheckAuth.mockReset().mockResolvedValue({success: false});
  mockGetUserProfile.mockReset().mockResolvedValue(undefined);
  mockRefreshToken.mockReset().mockResolvedValue({success: false});
  mockNavigateToKinde.mockReset();
  global.fetch = jest.fn();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  (console.error as jest.Mock).mockClear();
});

afterEach(() => {
  jest.useRealTimers();
  clients.splice(0).forEach((client) => client.destroy());
  storageSettings.onRefreshHandler = undefined;
  jest.restoreAllMocks();
});

describe('getAccessToken', () => {
  it('returns undefined for a legacy decoded-token object, even when it has not expired', async () => {
    setupBrowserEnv();
    // Versions before the js-utils migration stored the decoded payload here.
    store.setItem(storageMap.access_token, {exp: nowInSeconds() + 3600});

    const client = await createClient();

    await expect(client.getAccessToken()).resolves.toBeUndefined();
    await expect(client.isAuthenticated()).resolves.toBe(false);
    expect(mockRefreshToken).not.toHaveBeenCalled();
  });

  it('returns undefined and keeps the session when the refresh call throws', async () => {
    const env = setupBrowserEnv();
    env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
    const expired = expiredJwt();
    store.setSessionItem(StorageKeys.accessToken, expired);
    mockRefreshToken.mockRejectedValue(new Error('network down'));

    const client = await createClient();

    await expect(client.getAccessToken()).resolves.toBeUndefined();
    expect(mockRefreshToken).toHaveBeenCalledTimes(1);
    expect(store.getSessionItem(StorageKeys.accessToken)).toBe(expired);
    expect(env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY]).toBe(
      'refresh-token'
    );
  });

  it('treats a refresh token under the legacy localStorage key as a credential', async () => {
    const env = setupBrowserEnv();
    const fresh = activeJwt();
    mockRefreshToken.mockResolvedValue(refreshSuccess(fresh));

    const client = await createClient();
    // Written after startup, so the startup migration has not moved it.
    env.localStorage.data[storageMap.refresh_token] = 'legacy-refresh-token';

    await expect(client.getAccessToken()).resolves.toBe(fresh);
  });

  it('does not refresh once the client has been destroyed', async () => {
    const env = setupBrowserEnv();
    env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
    store.setSessionItem(StorageKeys.accessToken, expiredJwt());

    const client = await createClient();
    client.destroy();
    // destroy() is idempotent.
    client.destroy();

    await expect(client.getAccessToken()).resolves.toBeUndefined();
    expect(mockRefreshToken).not.toHaveBeenCalled();
  });

  it('applies the refreshed tokens and updates the user from the new ID token', async () => {
    const env = setupBrowserEnv();
    env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
    store.setSessionItem(StorageKeys.accessToken, expiredJwt());
    const fresh = activeJwt();
    const freshId = activeJwt({sub: 'kp:user-1', email: 'ada@example.com'});
    mockRefreshToken.mockResolvedValue(
      refreshSuccess(fresh, {
        [StorageKeys.idToken]: freshId,
        [StorageKeys.refreshToken]: 'rotated-refresh-token'
      })
    );

    const client = await createClient();

    await expect(client.getAccessToken()).resolves.toBe(fresh);
    await expect(client.getIdToken()).resolves.toBe(freshId);
    expect(client.getUser()).toEqual(
      expect.objectContaining({id: 'kp:user-1', email: 'ada@example.com'})
    );
    expect(env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY]).toBe(
      'rotated-refresh-token'
    );
  });
});

describe('storageSettings.onRefreshHandler', () => {
  it('is unset while the client refreshes, so js-utils does not call back into the client', async () => {
    const env = setupBrowserEnv();
    env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
    store.setSessionItem(StorageKeys.accessToken, expiredJwt());
    const fresh = activeJwt();
    let handlerDuringRefresh: unknown = 'not called';
    mockRefreshToken.mockImplementation(async () => {
      handlerDuringRefresh = storageSettings.onRefreshHandler;
      return refreshSuccess(fresh);
    });

    const client = await createClient({client_id: 'my-client'});
    const handler = storageSettings.onRefreshHandler;
    expect(handler).toBeDefined();

    await expect(client.getAccessToken()).resolves.toBe(fresh);

    expect(mockRefreshToken).toHaveBeenCalledWith({
      domain,
      clientId: 'my-client',
      refreshType: RefreshType.refreshToken
    });
    expect(handlerDuringRefresh).toBeUndefined();
    expect(storageSettings.onRefreshHandler).toBe(handler);
  });

  it('is removed by destroy() and not restored by a refresh that finishes afterwards', async () => {
    const env = setupBrowserEnv();
    env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
    const expired = expiredJwt();
    store.setSessionItem(StorageKeys.accessToken, expired);
    const pendingRefresh = createDeferred<unknown>();
    mockRefreshToken.mockReturnValue(pendingRefresh.promise);

    const client = await createClient();
    const refreshing = client.getAccessToken();
    await nextTimerTick();

    client.destroy();
    pendingRefresh.resolve(refreshSuccess(activeJwt()));

    await expect(refreshing).resolves.toBeUndefined();
    expect(storageSettings.onRefreshHandler).toBeUndefined();
    // The late result is not applied.
    expect(store.getSessionItem(StorageKeys.accessToken)).toBe(expired);
  });
});

describe('getAccessToken across tabs', () => {
  const setupTwoTabs = async (options: Partial<KindeClientOptions> = {}) => {
    const {state, locks} = createSwitchableLocks();
    const env = setupBrowserEnv({withDom: true, locks});
    env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
    const expired = expiredJwt();
    store.setSessionItem(StorageKeys.accessToken, expired);
    const client = await createClient(options);
    mockCheckAuth.mockClear();
    // From here on, another tab is the one refreshing.
    state.heldByAnotherTab = true;
    return {client, env, expired};
  };

  it('waits for the tab that holds the lock and uses the tokens it broadcasts', async () => {
    const {client, env} = await setupTwoTabs();
    const peerAccess = activeJwt();
    const peerId = activeJwt({sub: 'kp:user-1'});

    const pending = client.getAccessToken();
    await nextTimerTick();
    dispatchTabSyncMessage(env, {
      type: 'tokens_updated',
      tokens: {
        accessToken: peerAccess,
        idToken: peerId,
        refreshToken: 'peer-refresh-token'
      }
    });

    await expect(pending).resolves.toBe(peerAccess);
    expect(mockRefreshToken).not.toHaveBeenCalled();
    expect(store.getSessionItem(StorageKeys.idToken)).toBe(peerId);
    expect(env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY]).toBe(
      'peer-refresh-token'
    );
    // The tab-sync listener also refreshes the user from the new ID token.
    await nextTimerTick();
    expect(client.getUser()).toEqual(
      expect.objectContaining({id: 'kp:user-1'})
    );
  });

  it('shares one wait between concurrent callers', async () => {
    // Watch the client's tab-sync instance: tab sync resolves every pending
    // waiter on a broadcast, so the results alone cannot show the wait is shared.
    const createTabSync = tabSyncModule.createTabSync;
    let waitForTokenBroadcast!: jest.SpyInstance;
    jest.spyOn(tabSyncModule, 'createTabSync').mockImplementation((options) => {
      const tabSync = createTabSync(options);
      waitForTokenBroadcast = jest.spyOn(tabSync, 'waitForTokenBroadcast');
      return tabSync;
    });
    const {client, env} = await setupTwoTabs();
    const peerAccess = activeJwt();

    const first = client.getAccessToken();
    const second = client.isAuthenticated();
    await nextTimerTick();
    expect(waitForTokenBroadcast).toHaveBeenCalledTimes(1);
    dispatchTabSyncMessage(env, {
      type: 'tokens_updated',
      tokens: {accessToken: peerAccess}
    });

    await expect(first).resolves.toBe(peerAccess);
    await expect(second).resolves.toBe(true);
  });

  it('returns undefined when the other tab signs out instead', async () => {
    const {client, env} = await setupTwoTabs();

    const pending = client.getAccessToken();
    await nextTimerTick();
    dispatchTabSyncMessage(env, {type: 'session_cleared'});

    await expect(pending).resolves.toBeUndefined();
    expect(store.getSessionItem(StorageKeys.accessToken)).toBeNull();
    expect(env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY]).toBeUndefined();
  });

  it('stops waiting when this tab logs out', async () => {
    const {client, env} = await setupTwoTabs();

    const pending = client.getAccessToken();
    await nextTimerTick();
    const loggingOut = client.logout();
    await nextTimerTick();
    // logout() is waiting for the in-flight coordination; nothing navigated yet.
    expect(mockNavigateToKinde).not.toHaveBeenCalled();
    dispatchTabSyncMessage(env, {type: 'session_cleared'});

    await expect(pending).resolves.toBeUndefined();
    await loggingOut;
    expect(mockNavigateToKinde).toHaveBeenCalledTimes(1);
  });

  it('returns the stored token if it became valid while waiting timed out', async () => {
    const {client} = await setupTwoTabs();
    jest.useFakeTimers();
    const fresh = activeJwt();

    const pending = client.getAccessToken();
    await jest.advanceTimersByTimeAsync(0);
    store.setSessionItem(StorageKeys.accessToken, fresh);
    await jest.advanceTimersByTimeAsync(10_000);

    await expect(pending).resolves.toBe(fresh);
    expect(mockRefreshToken).not.toHaveBeenCalled();
  });

  it('returns undefined when waiting times out and the stored token is still expired', async () => {
    const {client, expired} = await setupTwoTabs();
    jest.useFakeTimers();

    const pending = client.getAccessToken();
    await jest.advanceTimersByTimeAsync(10_000);

    await expect(pending).resolves.toBeUndefined();
    expect(store.getSessionItem(StorageKeys.accessToken)).toBe(expired);
  });

  describe('without the Web Locks API (localStorage lock)', () => {
    const setupFallbackLock = async () => {
      // Startup check succeeds so init does not wait for a peer broadcast.
      mockCheckAuth.mockResolvedValue(refreshSuccess(activeJwt()));
      const env = setupBrowserEnv({withDom: true, locks: undefined});
      env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
      const client = await createClient();
      store.setSessionItem(StorageKeys.accessToken, expiredJwt());
      return {client, env};
    };

    it('refreshes under the localStorage lock and releases it', async () => {
      const {client, env} = await setupFallbackLock();
      const fresh = activeJwt();
      mockRefreshToken.mockResolvedValue(refreshSuccess(fresh));

      await expect(client.getAccessToken()).resolves.toBe(fresh);
      expect(env.localStorage.data.kinde_refresh_lock).toBeUndefined();
    });

    it('falls back to tokens from another tab when its own refresh fails', async () => {
      const {client, env} = await setupFallbackLock();
      const peerAccess = activeJwt();
      mockRefreshToken.mockResolvedValue({success: false, error: 'invalid'});

      const pending = client.getAccessToken();
      await nextTimerTick();
      dispatchTabSyncMessage(env, {
        type: 'tokens_updated',
        tokens: {accessToken: peerAccess}
      });

      await expect(pending).resolves.toBe(peerAccess);
      expect(mockRefreshToken).toHaveBeenCalledTimes(1);
    });

    it('returns undefined when its own refresh fails and no other tab answers', async () => {
      const {client} = await setupFallbackLock();
      jest.useFakeTimers();
      mockRefreshToken.mockResolvedValue({success: false, error: 'invalid'});

      const pending = client.getAccessToken();
      await jest.advanceTimersByTimeAsync(10_000);

      await expect(pending).resolves.toBeUndefined();
      expect(mockRefreshToken).toHaveBeenCalledTimes(1);
    });
  });
});

describe('getToken (deprecated)', () => {
  const clientId = 'my-client';
  const tokenEndpoint = `${domain}/oauth2/token`;

  const validTokens = (
    idTokenPayload: Record<string, unknown> = {sub: 'kp:user-1'}
  ) => ({
    access_token: activeJwt({iss: domain, azp: clientId}),
    id_token: activeJwt({
      iss: domain,
      azp: clientId,
      aud: clientId,
      ...idTokenPayload
    }),
    refresh_token: 'new-refresh-token',
    expires_in: 3600,
    scope: 'openid',
    token_type: 'Bearer'
  });

  const mockTokenResponse = (body: unknown) => {
    (global.fetch as jest.Mock).mockResolvedValue({json: async () => body});
  };

  const fetchCall = () => {
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0] as [
      string,
      {
        method: string;
        credentials?: string;
        headers: Headers;
        body: URLSearchParams;
      }
    ];
    return {url, init};
  };

  it('warns that it is deprecated', async () => {
    setupBrowserEnv();
    const client = await createClient();

    await client.getToken();

    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('`getToken()` is deprecated')
    );
  });

  it('returns undefined without calling Kinde when there is nothing to refresh with', async () => {
    setupBrowserEnv();
    const client = await createClient();

    await expect(client.getToken()).resolves.toBeUndefined();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('returns the bundled access token while it is active', async () => {
    setupBrowserEnv();
    store.setItem(storageMap.token_bundle, {access_token: 'bundle-access'});
    store.setItem(storageMap.access_token, {exp: nowInSeconds() + 3600});

    const client = await createClient();

    await expect(client.getToken()).resolves.toBe('bundle-access');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('refreshes when forced, stores the new tokens and returns the new access token', async () => {
    const env = setupBrowserEnv();
    store.setItem(storageMap.token_bundle, {access_token: 'bundle-access'});
    store.setItem(storageMap.access_token, {exp: nowInSeconds() + 3600});
    const tokens = validTokens({
      sub: 'kp:user-1',
      given_name: 'Ada',
      family_name: 'Lovelace',
      email: 'ada@example.com',
      picture: 'https://example.com/ada.png'
    });
    mockTokenResponse(tokens);

    const client = await createClient({client_id: clientId});
    env.localStorage.data[storageMap.refresh_token] = 'legacy-refresh-token';

    await expect(client.getToken({isForceRefresh: true})).resolves.toBe(
      tokens.access_token
    );

    const {url, init} = fetchCall();
    expect(url).toBe(tokenEndpoint);
    expect(init.method).toBe('POST');
    expect(init.credentials).toBeUndefined();
    expect(Object.fromEntries(init.body)).toEqual({
      client_id: clientId,
      grant_type: 'refresh_token',
      refresh_token: 'legacy-refresh-token'
    });
    expect(init.headers.get('Kinde-SDK')?.trim()).toBe(`JavaScript/${version}`);
    expect(store.getItem(storageMap.token_bundle)).toEqual(tokens);
    expect(client.getUser()).toEqual({
      id: 'kp:user-1',
      given_name: 'Ada',
      family_name: 'Lovelace',
      email: 'ada@example.com',
      picture: 'https://example.com/ada.png'
    });
    expect(env.localStorage.data[storageMap.refresh_token]).toBe(
      'new-refresh-token'
    );
    await expect(client.getAccessToken()).resolves.toBe(tokens.access_token);
  });

  it('identifies the wrapping framework in the Kinde-SDK header', async () => {
    const env = setupBrowserEnv();
    env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
    mockTokenResponse(validTokens());

    const client = await createClient({
      client_id: clientId,
      _framework: 'React',
      _frameworkVersion: '9.9.9'
    });
    await client.getToken();

    expect(fetchCall().init.headers.get('Kinde-SDK')?.trim()).toBe(
      'React/9.9.9'
    );
  });

  it('stores tokens without a user when the ID token has no subject', async () => {
    const env = setupBrowserEnv();
    env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
    const tokens = validTokens({sub: undefined});
    mockTokenResponse(tokens);

    const client = await createClient({client_id: clientId});

    await expect(client.getToken()).resolves.toBe(tokens.access_token);
    expect(store.getItem(storageMap.token_bundle)).toEqual(tokens);
    expect(client.getUser()).toBeNull();
  });

  it('stores nothing when Kinde answers with an error', async () => {
    const env = setupBrowserEnv();
    env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
    mockTokenResponse({error: 'invalid_grant'});

    const client = await createClient({client_id: clientId});

    await expect(client.getToken()).resolves.toBeUndefined();
    expect(store.getItem(storageMap.token_bundle)).toBeNull();
  });

  it('logs and returns undefined when the request fails', async () => {
    const env = setupBrowserEnv();
    env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
    (global.fetch as jest.Mock).mockRejectedValue(new Error('network down'));

    const client = await createClient({client_id: clientId});

    await expect(client.getToken()).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledWith(new Error('network down'));
  });

  it('rejects tokens issued for another domain', async () => {
    const env = setupBrowserEnv();
    env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
    const tokens = validTokens();
    tokens.access_token = activeJwt({
      iss: 'https://attacker.example.com',
      azp: clientId
    });
    mockTokenResponse(tokens);

    const client = await createClient({client_id: clientId});

    await expect(client.getToken()).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('iss claim mismatch')
      })
    );
    expect(store.getItem(storageMap.token_bundle)).toBeNull();
  });

  it('refreshes when the stored token has expired', async () => {
    const env = setupBrowserEnv();
    env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
    store.setItem(storageMap.token_bundle, {access_token: 'bundle-access'});
    store.setItem(storageMap.access_token, {exp: nowInSeconds() - 60});
    const tokens = validTokens();
    mockTokenResponse(tokens);

    const client = await createClient({client_id: clientId});

    await expect(client.getToken()).resolves.toBe(tokens.access_token);
    expect(Object.fromEntries(fetchCall().init.body).refresh_token).toBe(
      'refresh-token'
    );
  });

  describe('on a production custom domain (cookie refresh)', () => {
    const customDomain = 'https://auth.example.com';
    const productionOptions = {
      domain: customDomain,
      redirect_uri: 'http://app.example.com/',
      client_id: clientId
    };
    const cookieTokens = () => ({
      ...validTokens(),
      access_token: activeJwt({iss: customDomain, azp: clientId}),
      id_token: makeJwt({
        iss: customDomain,
        azp: clientId,
        aud: clientId,
        sub: 'kp:user-1',
        exp: nowInSeconds() + 3600
      })
    });

    it('sends the refresh cookie instead of a refresh token', async () => {
      const env = setupBrowserEnv({
        hostname: 'app.example.com',
        cookie: 'theme=dark; _kbrte=1'
      });
      const tokens = cookieTokens();
      mockTokenResponse(tokens);

      const client = await createClient(productionOptions);

      await expect(client.getToken()).resolves.toBe(tokens.access_token);
      const {url, init} = fetchCall();
      expect(url).toBe(`${customDomain}/oauth2/token`);
      expect(init.credentials).toBe('include');
      expect(Object.fromEntries(init.body)).toEqual({
        client_id: clientId,
        grant_type: 'refresh_token'
      });
      // The refresh token never goes to localStorage in production.
      expect(env.localStorage.data[storageMap.refresh_token]).toBeUndefined();
      expect(store.getItem(storageMap.refresh_token)).toBe('new-refresh-token');
    });

    it('does not call Kinde when the refresh cookie is absent', async () => {
      setupBrowserEnv({hostname: 'app.example.com', cookie: 'theme=dark'});

      const client = await createClient(productionOptions);

      await expect(client.getToken()).resolves.toBeUndefined();
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });
});

describe('visibility and focus re-checks', () => {
  const setupVisibleTab = async (options: Partial<KindeClientOptions> = {}) => {
    const env = setupBrowserEnv({withDom: true, locks: grantingLocks});
    const client = await createClient(options);
    mockCheckAuth.mockClear();
    const focus = () => {
      const call = env.window.addEventListener!.mock.calls.find(
        ([event]) => event === 'focus'
      );
      (call![1] as () => void)();
    };
    return {client, env, focus};
  };

  it('reports ERR_CHECK_AUTH when a re-check throws', async () => {
    const on_error_callback = jest.fn();
    const {focus} = await setupVisibleTab({on_error_callback});
    mockCheckAuth.mockRejectedValue(new Error('network down'));

    focus();
    await nextTimerTick();
    await nextTimerTick();

    expect(on_error_callback).toHaveBeenCalledWith({
      error: 'ERR_CHECK_AUTH',
      errorDescription: 'Error: network down',
      state: '',
      appState: {}
    });
  });

  it('skips the re-check while a refresh is already in flight', async () => {
    const {client, env, focus} = await setupVisibleTab();
    env.localStorage.data[LOCAL_REFRESH_TOKEN_KEY] = 'refresh-token';
    store.setSessionItem(StorageKeys.accessToken, expiredJwt());
    const pendingRefresh = createDeferred<unknown>();
    mockRefreshToken.mockReturnValue(pendingRefresh.promise);
    const fresh = activeJwt();

    const pending = client.getAccessToken();
    await nextTimerTick();
    focus();
    await nextTimerTick();
    pendingRefresh.resolve(refreshSuccess(fresh));

    await expect(pending).resolves.toBe(fresh);
    expect(mockCheckAuth).not.toHaveBeenCalled();
  });

  it('skips the re-check after logout has started', async () => {
    const {client, focus} = await setupVisibleTab();
    await client.logout();

    focus();
    await nextTimerTick();

    expect(mockCheckAuth).not.toHaveBeenCalled();
  });

  it('ignores a re-check result that arrives after logout has started', async () => {
    const {client, focus} = await setupVisibleTab();
    const pendingCheck = createDeferred<unknown>();
    mockCheckAuth.mockReturnValue(pendingCheck.promise);

    focus();
    await nextTimerTick();
    const loggingOut = client.logout();
    await nextTimerTick();
    pendingCheck.resolve(
      refreshSuccess(activeJwt(), {
        [StorageKeys.idToken]: activeJwt({sub: 'kp:user-1'})
      })
    );
    await loggingOut;
    await nextTimerTick();

    expect(store.getSessionItem(StorageKeys.accessToken)).toBeNull();
    expect(client.getUser()).toBeNull();
    expect(mockNavigateToKinde).toHaveBeenCalledTimes(1);
  });
});
