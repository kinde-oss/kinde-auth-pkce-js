/**
 * Test helpers that fake the browser globals the client touches.
 * Jest runs these suites in the node environment, so nothing here is real DOM.
 */

export type StorageMock = {
  getItem: jest.Mock<string | null, [string]>;
  setItem: jest.Mock<void, [string, string]>;
  removeItem: jest.Mock<void, [string]>;
  clear: jest.Mock<void, []>;
  data: Record<string, string>;
};

/** A storage mock that really stores values, with jest.fn wrappers for assertions. */
export const createStorageMock = (): StorageMock => {
  const data: Record<string, string> = {};
  return {
    data,
    getItem: jest.fn((key: string) => data[key] ?? null),
    setItem: jest.fn((key: string, value: string) => {
      data[key] = String(value);
    }),
    removeItem: jest.fn((key: string) => {
      delete data[key];
    }),
    clear: jest.fn(() => {
      Object.keys(data).forEach((key) => delete data[key]);
    })
  };
};

export const defineGlobal = (name: string, value: unknown) => {
  Object.defineProperty(global, name, {
    value,
    writable: true,
    configurable: true
  });
};

export type BrowserEnvOptions = {
  /** Query string including the leading "?". */
  search?: string;
  /** "localhost" puts the client in development (localStorage) mode. */
  hostname?: string;
  pathname?: string;
  /** Value for window.opener (popup flows). */
  opener?: unknown;
  /**
   * Adds window/document event APIs so tab sync treats this as a browser:
   * cross-tab locks, storage events and visibility listeners become active.
   */
  withDom?: boolean;
  /** Value for navigator.locks. Only read when withDom is true. */
  locks?: unknown;
  cookie?: string;
};

export type BrowserEnv = {
  location: {href: string; search: string; origin: string};
  window: {
    close: jest.Mock;
    addEventListener?: jest.Mock;
    removeEventListener?: jest.Mock;
  };
  document?: {
    visibilityState: string;
    addEventListener: jest.Mock;
    removeEventListener: jest.Mock;
  };
  localStorage: StorageMock;
  sessionStorage: StorageMock;
};

export const setupBrowserEnv = (
  options: BrowserEnvOptions = {}
): BrowserEnv => {
  const {
    search = '',
    hostname = 'localhost',
    pathname = '/',
    opener,
    withDom = false,
    locks,
    cookie = ''
  } = options;

  const host = hostname === 'localhost' ? 'localhost:3000' : hostname;
  const origin = `http://${host}`;
  const location = {
    href: `${origin}${pathname}${search}`,
    search,
    hostname,
    pathname,
    protocol: 'http:',
    host,
    origin,
    toString() {
      return this.href;
    }
  };

  const windowMock = {
    location,
    opener,
    close: jest.fn(),
    ...(withDom
      ? {addEventListener: jest.fn(), removeEventListener: jest.fn()}
      : {})
  };
  // Without the event APIs, tab sync does not treat this as a browser.
  const documentMock = withDom
    ? {
        visibilityState: 'visible',
        cookie,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn()
      }
    : {cookie};

  const local = createStorageMock();
  const session = createStorageMock();

  defineGlobal('window', windowMock);
  defineGlobal('location', location);
  defineGlobal('document', documentMock);
  defineGlobal('navigator', {locks});
  defineGlobal('BroadcastChannel', undefined);
  defineGlobal('localStorage', local);
  defineGlobal('sessionStorage', session);

  return {
    location,
    window: windowMock,
    document: withDom
      ? (documentMock as NonNullable<BrowserEnv['document']>)
      : undefined,
    localStorage: local,
    sessionStorage: session
  };
};

/** A navigator.locks stand-in that always grants the lock. */
export const grantingLocks = {
  request: async (
    _name: string,
    _options: unknown,
    callback: (lock: object | null) => Promise<void>
  ) => {
    await callback({});
  }
};

/** A navigator.locks stand-in where another tab always holds the lock. */
export const heldLocks = {
  request: async (
    _name: string,
    _options: unknown,
    callback: (lock: object | null) => Promise<void>
  ) => {
    await callback(null);
  }
};

const b64url = (value: unknown) =>
  Buffer.from(JSON.stringify(value), 'utf8')
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

/** Unsigned JWT string; fine for code that only decodes. */
export const makeJwt = (
  payload: Record<string, unknown>,
  header: Record<string, unknown> = {alg: 'RS256', typ: 'JWT'}
) => `${b64url(header)}.${b64url(payload)}.signature`;

export const nowInSeconds = () => Math.floor(Date.now() / 1000);

export const activeJwt = (payload: Record<string, unknown> = {}) =>
  makeJwt({exp: nowInSeconds() + 3600, ...payload});

export const expiredJwt = (payload: Record<string, unknown> = {}) =>
  makeJwt({exp: nowInSeconds() - 60, ...payload});

/** The `state` query value Kinde sends back: base64url JSON with a `kinde` key. */
export const makeOauthState = (event = 'login') =>
  b64url({kinde: {event, state: ''}});

/** Key that @kinde/js-utils LocalStorage uses for the first refresh token chunk. */
export const LOCAL_REFRESH_TOKEN_KEY = 'kinde_refreshToken0';

/** Find a listener registered through a mocked addEventListener. */
export const registeredListener = <T>(
  addEventListener: jest.Mock | undefined,
  eventName: string
): T => {
  const call = addEventListener?.mock.calls.find(
    ([event]) => event === eventName
  );
  if (!call) {
    throw new Error(`No "${eventName}" listener was registered`);
  }
  return call[1] as T;
};

export const nextTimerTick = () =>
  new Promise((resolve) => setTimeout(resolve, 0));

/** navigator.locks stand-in whose lock can be handed to "another tab" mid-test. */
export const createSwitchableLocks = () => {
  const state = {heldByAnotherTab: false};
  return {
    state,
    locks: {
      request: async (
        _name: string,
        _options: unknown,
        callback: (lock: object | null) => Promise<void>
      ) => {
        await callback(state.heldByAnotherTab ? null : {});
      }
    }
  };
};

/** Deliver a tab-sync message the way the localStorage fallback does. */
export const dispatchTabSyncMessage = (
  env: BrowserEnv,
  message: Record<string, unknown>
) => {
  const listener = registeredListener<
    (event: {key: string; newValue: string}) => void
  >(env.window.addEventListener, 'storage');
  listener({
    key: 'kinde_token_sync',
    newValue: JSON.stringify({tabId: 'another-tab', ...message})
  });
};

export const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
};

/** Wait (on real timers) until a condition holds; fails the test if it never does. */
export const waitFor = async (condition: () => boolean, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('waitFor: condition was not met in time');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
