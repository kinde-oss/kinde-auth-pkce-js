/**
 * These tests run the client against the real @kinde/js-utils (nothing in it
 * is mocked; only `fetch` and the browser globals are faked), because the
 * behaviour under test is how the two take turns on js-utils' token session
 * lock. js-utils holds that lock while it calls `onRefreshHandler`, and the
 * lock is not reentrant.
 */
import type {KindeClient, KindeClientOptions} from './types';

type KindeUtils = typeof import('./kindeUtils');
type Store = (typeof import('./state/store'))['store'];

const kindeDomain = 'https://example.kinde.com';
const LOCAL_REFRESH_TOKEN_KEY = 'kinde_refreshToken0';

const b64url = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');
const makeJwt = (payload: Record<string, unknown>) =>
  `${b64url({alg: 'RS256', typ: 'JWT'})}.${b64url(payload)}.signature`;
const nowInSeconds = () => Math.floor(Date.now() / 1000);
const tokenNumber = (jwt: string | undefined) =>
  JSON.parse(Buffer.from(jwt!.split('.')[1], 'base64url').toString()).n;

const defineGlobal = (name: string, value: unknown) => {
  Object.defineProperty(globalThis, name, {
    value,
    writable: true,
    configurable: true
  });
};

/** Exclusive, queued Web Locks with `ifAvailable`, enough for both libraries. */
const createWebLocks = () => {
  const tails = new Map<string, Promise<unknown>>();
  const held = new Set<string>();
  return {
    held,
    request: (name: string, optionsOrCallback: unknown, callback?: unknown) => {
      const options = (
        typeof optionsOrCallback === 'function' ? {} : optionsOrCallback
      ) as {ifAvailable?: boolean};
      const run = (
        typeof optionsOrCallback === 'function' ? optionsOrCallback : callback
      ) as (lock: object | null) => Promise<unknown>;

      if (options.ifAvailable && held.has(name)) {
        return Promise.resolve(run(null));
      }
      const previous = tails.get(name) ?? Promise.resolve();
      const result = previous.then(async () => {
        held.add(name);
        try {
          return await run({name});
        } finally {
          held.delete(name);
        }
      });
      tails.set(
        name,
        result.catch(() => undefined)
      );
      return result;
    }
  };
};

type TokenRequest = {
  url: string;
  credentials?: string;
  body: Record<string, string>;
  signal?: AbortSignal;
};

const setupBrowser = ({
  hostname = 'localhost',
  cookie = ''
}: {hostname?: string; cookie?: string} = {}) => {
  const host = hostname === 'localhost' ? 'localhost:3000' : hostname;
  const location = {
    href: `http://${host}/`,
    search: '',
    hostname,
    pathname: '/',
    protocol: 'http:',
    host,
    origin: `http://${host}`,
    toString() {
      return this.href;
    }
  };
  const localData: Record<string, string> = {};
  const makeStorage = (data: Record<string, string>) => ({
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => {
      data[key] = String(value);
    },
    removeItem: (key: string) => {
      delete data[key];
    }
  });
  const locks = createWebLocks();

  defineGlobal('window', {
    location,
    history: {state: null, replaceState: () => undefined},
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  });
  defineGlobal('location', location);
  defineGlobal('document', {
    visibilityState: 'visible',
    cookie,
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  });
  defineGlobal('navigator', {locks});
  defineGlobal('BroadcastChannel', undefined);
  defineGlobal('localStorage', makeStorage(localData));
  defineGlobal('sessionStorage', makeStorage({}));

  // Each successful token request returns token n and rotates to refresh token n+1.
  const requests: TokenRequest[] = [];
  let respond: (request: TokenRequest) => Promise<unknown> = async () =>
    undefined;
  const tokenResponse = (n: number) => ({
    ok: true,
    json: async () => ({
      access_token: makeJwt({exp: nowInSeconds() + 3600, n}),
      id_token: makeJwt({
        exp: nowInSeconds() + 3600,
        sub: 'kp:user-1',
        email: `user${n}@example.com`
      }),
      refresh_token: `rt-${n + 1}`
    })
  });
  defineGlobal(
    'fetch',
    jest.fn(async (url: string, init: RequestInit) => {
      const request: TokenRequest = {
        url,
        credentials: init.credentials,
        body: Object.fromEntries(new URLSearchParams(init.body as string)),
        signal: init.signal ?? undefined
      };
      requests.push(request);
      return (await respond(request)) ?? tokenResponse(requests.length);
    })
  );

  return {
    localData,
    locks,
    requests,
    /** Override the response for later requests; return undefined for the default. */
    respondWith: (handler: typeof respond) => {
      respond = handler;
    }
  };
};

const originalGetBuiltinModule = process.getBuiltinModule;
let loadedUtils: KindeUtils | undefined;
let loadedClient: KindeClient | undefined;

/**
 * Loads fresh copies of the client and js-utils. js-utils decides at load time
 * whether it can track the lock holder with AsyncLocalStorage (Node) or only
 * synchronously (browsers), so each mode needs its own module instances.
 */
const loadClient = async (
  hasAsyncContext: boolean,
  options: Partial<KindeClientOptions> = {}
) => {
  jest.resetModules();
  if (!hasAsyncContext) {
    (process as {getBuiltinModule?: unknown}).getBuiltinModule = undefined;
  }
  const {default: createKindeClient} = await import('./createKindeClient');
  const utils: KindeUtils = await import('./kindeUtils');
  const {store}: {store: Store} = await import('./state/store');
  const client = await createKindeClient({
    domain: kindeDomain,
    redirect_uri: 'http://localhost:3000/',
    ...options
  });
  loadedUtils = utils;
  loadedClient = client;
  return {client, utils, store};
};

afterEach(() => {
  jest.useRealTimers();
  loadedClient?.destroy();
  loadedUtils?.clearRefreshTimer();
  loadedClient = undefined;
  loadedUtils = undefined;
  process.getBuiltinModule = originalGetBuiltinModule;
});

describe.each([
  ['with AsyncLocalStorage (Node)', true],
  ['without async context (browsers)', false]
])('refresh through the real js-utils session lock, %s', (_label, hasAls) => {
  it('completes a refresh that js-utils starts itself, such as its refresh timer', async () => {
    const browser = setupBrowser();
    browser.localData[LOCAL_REFRESH_TOKEN_KEY] = 'rt-1';
    const {client, utils, store} = await loadClient(hasAls);
    expect(browser.requests).toHaveLength(1);

    // The call js-utils' refresh timer makes.
    const result = await utils.refreshToken({
      domain: kindeDomain,
      clientId: 'spa@live'
    });

    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(browser.requests).toHaveLength(2);
    expect(browser.requests[1].body).toEqual({
      refresh_token: 'rt-2',
      grant_type: 'refresh_token',
      client_id: 'spa@live'
    });
    expect(tokenNumber(await client.getAccessToken())).toBe(2);
    expect(store.getSessionItem(utils.StorageKeys.accessToken)).toBe(
      result.accessToken
    );
    expect(browser.localData[LOCAL_REFRESH_TOKEN_KEY]).toBe('rt-3');
    expect(client.getUser().email).toBe('user2@example.com');
    // The handler is still installed for the next timer refresh.
    expect(utils.storageSettings.onRefreshHandler).toBeDefined();
  });

  it('refreshes an expired token when the app asks for it', async () => {
    const browser = setupBrowser();
    browser.localData[LOCAL_REFRESH_TOKEN_KEY] = 'rt-1';
    const {client, utils, store} = await loadClient(hasAls);
    store.setSessionItem(
      utils.StorageKeys.accessToken,
      makeJwt({exp: nowInSeconds() - 60})
    );

    const token = await client.getAccessToken();

    expect(tokenNumber(token)).toBe(2);
    expect(browser.requests).toHaveLength(2);
    expect(browser.localData[LOCAL_REFRESH_TOKEN_KEY]).toBe('rt-3');
  });

  it.each([
    ['the app asks first', true],
    ['js-utils starts first', false]
  ])(
    'does not stall when an app refresh and a js-utils refresh overlap (%s)',
    async (_order, appFirst) => {
      const browser = setupBrowser();
      browser.localData[LOCAL_REFRESH_TOKEN_KEY] = 'rt-1';
      const {client, utils, store} = await loadClient(hasAls);
      store.setSessionItem(
        utils.StorageKeys.accessToken,
        makeJwt({exp: nowInSeconds() - 60})
      );
      const startJsUtilsRefresh = () =>
        utils.refreshToken({domain: kindeDomain, clientId: 'spa@live'});

      let fromApp: Promise<string | undefined>;
      let fromJsUtils: ReturnType<typeof startJsUtilsRefresh>;
      if (appFirst) {
        fromApp = client.getAccessToken();
        fromJsUtils = startJsUtilsRefresh();
      } else {
        fromJsUtils = startJsUtilsRefresh();
        fromApp = client.getAccessToken();
      }

      // Jest's default 5s timeout fails this test if either side waits on the other.
      const token = await fromApp;
      await fromJsUtils;

      expect(tokenNumber(token)).toBeGreaterThanOrEqual(2);
      expect(tokenNumber(await client.getAccessToken())).toBe(
        browser.requests.length
      );
      expect(browser.requests.length).toBeLessThanOrEqual(3);
      expect(browser.localData[LOCAL_REFRESH_TOKEN_KEY]).toBe(
        `rt-${browser.requests.length + 1}`
      );
    }
  );
});

describe('the refresh handler js-utils calls inside its session lock', () => {
  const callHandler = (utils: KindeUtils, refreshType: number) =>
    utils.storageSettings.onRefreshHandler!(refreshType);

  it('sends the refresh token to the token endpoint on localhost', async () => {
    const browser = setupBrowser();
    browser.localData[LOCAL_REFRESH_TOKEN_KEY] = 'rt-1';
    const {utils} = await loadClient(true, {client_id: 'my-client'});

    const result = await callHandler(utils, utils.RefreshType.refreshToken);

    expect(result.success).toBe(true);
    expect(tokenNumber(result.accessToken)).toBe(2);
    expect(result.refreshToken).toBe('rt-3');
    expect(browser.requests[1]).toEqual(
      expect.objectContaining({
        url: `${kindeDomain}/oauth2/token`,
        credentials: undefined,
        body: {
          refresh_token: 'rt-2',
          grant_type: 'refresh_token',
          client_id: 'my-client'
        }
      })
    );
  });

  it('sends the refresh cookie instead of a refresh token for a cookie refresh', async () => {
    const browser = setupBrowser({hostname: 'app.example.com'});
    const {utils} = await loadClient(true, {
      domain: 'https://auth.example.com',
      redirect_uri: 'http://app.example.com/'
    });
    browser.requests.length = 0;

    const result = await callHandler(utils, utils.RefreshType.cookie);

    expect(result.success).toBe(true);
    expect(browser.requests).toEqual([
      expect.objectContaining({
        url: 'https://auth.example.com/oauth2/token',
        credentials: 'include',
        body: {grant_type: 'refresh_token', client_id: 'spa@live'}
      })
    ]);
  });

  it('reports a failure when Kinde rejects the refresh or the request fails', async () => {
    const browser = setupBrowser();
    browser.localData[LOCAL_REFRESH_TOKEN_KEY] = 'rt-1';
    const {client, utils} = await loadClient(true);
    const tokenBefore = await client.getAccessToken();

    browser.respondWith(async () => ({ok: false}));
    await expect(
      callHandler(utils, utils.RefreshType.refreshToken)
    ).resolves.toEqual({success: false, error: 'Failed to refresh token'});

    browser.respondWith(async () => {
      throw new Error('network down');
    });
    await expect(
      callHandler(utils, utils.RefreshType.refreshToken)
    ).resolves.toEqual({
      success: false,
      error: 'Failed to refresh token: Error: network down'
    });

    // A failed refresh leaves the existing session alone.
    await expect(client.getAccessToken()).resolves.toBe(tokenBefore);
  });

  it('gives up on a token request that never answers', async () => {
    const browser = setupBrowser();
    browser.localData[LOCAL_REFRESH_TOKEN_KEY] = 'rt-1';
    const {utils} = await loadClient(true);
    browser.respondWith(
      (request) =>
        new Promise((_resolve, reject) => {
          request.signal!.addEventListener('abort', () =>
            reject(new Error('aborted'))
          );
        })
    );
    jest.useFakeTimers();

    const pending = callHandler(utils, utils.RefreshType.refreshToken);
    await jest.advanceTimersByTimeAsync(25_000);

    await expect(pending).resolves.toEqual({
      success: false,
      error: 'Failed to refresh token: Error: aborted'
    });
  });

  it('returns at once, without a request, when another tab is refreshing', async () => {
    const browser = setupBrowser();
    browser.localData[LOCAL_REFRESH_TOKEN_KEY] = 'rt-1';
    const {utils} = await loadClient(true);
    // Another tab holds the cross-tab refresh lock. It may be queued behind the
    // session lock js-utils holds while it calls this handler, so waiting for
    // that tab's tokens here would stall both tabs.
    browser.locks.held.add('kinde-token-refresh');

    const result = await callHandler(utils, utils.RefreshType.refreshToken);

    expect(result).toEqual({
      success: false,
      error: 'Token refresh in progress in another tab'
    });
    expect(browser.requests).toHaveLength(1);
  });

  it('returns at once when a refresh the app started is still in flight', async () => {
    const browser = setupBrowser();
    browser.localData[LOCAL_REFRESH_TOKEN_KEY] = 'rt-1';
    const {client, utils, store} = await loadClient(true);
    const handler = utils.storageSettings.onRefreshHandler!;
    store.setSessionItem(
      utils.StorageKeys.accessToken,
      makeJwt({exp: nowInSeconds() - 60})
    );
    let releaseAppRefresh!: () => void;
    browser.respondWith(
      () =>
        new Promise((resolve) => {
          releaseAppRefresh = () => resolve(undefined);
        })
    );

    const fromApp = client.getAccessToken();
    while (browser.requests.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    // The app's refresh now holds the js-utils session lock. In real use the
    // handler runs when js-utils holds it instead and the app's refresh is
    // queued behind it; either way the handler must not wait for that refresh.
    const result = await handler(utils.RefreshType.refreshToken);

    expect(result).toEqual({
      success: false,
      error: 'Token refresh in progress'
    });
    expect(browser.requests).toHaveLength(2);

    releaseAppRefresh();
    expect(tokenNumber(await fromApp)).toBe(2);
  });
});
