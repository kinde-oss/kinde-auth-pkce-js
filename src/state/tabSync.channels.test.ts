import {StorageKeys} from '../kindeUtils';
import {store} from './store';
import {createTabSync, type TabSync, type TabSyncOptions} from './tabSync';

type ChannelListener = (event: {data: unknown}) => void;

class FakeBroadcastChannel {
  static instances: FakeBroadcastChannel[] = [];
  listeners: ChannelListener[] = [];
  posted: unknown[] = [];
  closed = false;

  constructor(public name: string) {
    FakeBroadcastChannel.instances.push(this);
  }

  postMessage(message: unknown) {
    this.posted.push(message);
  }

  addEventListener(_type: string, listener: ChannelListener) {
    this.listeners.push(listener);
  }

  removeEventListener(_type: string, listener: ChannelListener) {
    this.listeners = this.listeners.filter((l) => l !== listener);
  }

  close() {
    this.closed = true;
  }

  /** Deliver a message as if another tab had posted it. */
  receive(data: unknown) {
    this.listeners.forEach((listener) => listener({data}));
  }
}

const makeStorageMock = () => {
  const data: Record<string, string> = {};
  return {
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => {
      data[key] = value;
    },
    removeItem: (key: string) => {
      delete data[key];
    }
  };
};

const defineGlobal = (name: string, value: unknown) => {
  Object.defineProperty(global, name, {
    value,
    writable: true,
    configurable: true
  });
};

const nextTimerTick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('tabSync channels, locks and teardown', () => {
  const disposers: Array<() => void> = [];

  const createTrackedTabSync = (options: TabSyncOptions): TabSync => {
    const tabSync = createTabSync(options);
    disposers.push(() => tabSync.dispose());
    return tabSync;
  };

  beforeEach(() => {
    store.reset();
    FakeBroadcastChannel.instances = [];
    defineGlobal('BroadcastChannel', FakeBroadcastChannel);
    defineGlobal('localStorage', makeStorageMock());
    defineGlobal('sessionStorage', makeStorageMock());
    defineGlobal('window', {
      addEventListener: jest.fn(),
      removeEventListener: jest.fn()
    });
    defineGlobal('document', {
      visibilityState: 'visible',
      addEventListener: jest.fn(),
      removeEventListener: jest.fn()
    });
    defineGlobal('navigator', {locks: undefined});
  });

  afterEach(() => {
    disposers.forEach((dispose) => dispose());
    disposers.length = 0;
    defineGlobal('BroadcastChannel', undefined);
  });

  describe('with BroadcastChannel available', () => {
    it('broadcasts over a single shared channel instead of localStorage', () => {
      const setItem = jest.spyOn(localStorage, 'setItem');
      const tabSync = createTrackedTabSync({store});

      tabSync.broadcastTokens({accessToken: 'access-jwt'});
      tabSync.broadcastSessionCleared();

      expect(FakeBroadcastChannel.instances).toHaveLength(1);
      const [channel] = FakeBroadcastChannel.instances;
      expect(channel.name).toBe('kinde-auth-pkce');
      expect(channel.posted).toEqual([
        {
          type: 'tokens_updated',
          tokens: {accessToken: 'access-jwt'},
          tabId: tabSync.tabId
        },
        {type: 'session_cleared', tabId: tabSync.tabId}
      ]);
      expect(setItem).not.toHaveBeenCalled();
    });

    it('applies tokens received on the channel from another tab', async () => {
      const tabSync = createTrackedTabSync({store});
      const onTokensUpdated = jest.fn();
      tabSync.setupListeners({onTokensUpdated});
      const [channel] = FakeBroadcastChannel.instances;

      channel.receive({
        type: 'tokens_updated',
        tokens: {accessToken: 'peer-access', idToken: 'peer-id'},
        tabId: 'another-tab'
      });
      await nextTimerTick();

      expect(store.getSessionItem(StorageKeys.accessToken)).toBe('peer-access');
      expect(store.getSessionItem(StorageKeys.idToken)).toBe('peer-id');
      expect(onTokensUpdated).toHaveBeenCalledWith({
        accessToken: 'peer-access',
        idToken: 'peer-id'
      });
    });

    it('ignores its own messages echoed back on the channel', async () => {
      const tabSync = createTrackedTabSync({store});
      const onTokensUpdated = jest.fn();
      tabSync.setupListeners({onTokensUpdated});
      const [channel] = FakeBroadcastChannel.instances;

      channel.receive({
        type: 'tokens_updated',
        tokens: {accessToken: 'own-access'},
        tabId: tabSync.tabId
      });
      await nextTimerTick();

      expect(store.getSessionItem(StorageKeys.accessToken)).toBeNull();
      expect(onTokensUpdated).not.toHaveBeenCalled();
    });

    it('stops listening and closes the channel on dispose', async () => {
      const tabSync = createTrackedTabSync({store});
      const onSessionCleared = jest.fn();
      tabSync.setupListeners({onSessionCleared});
      const [channel] = FakeBroadcastChannel.instances;

      tabSync.dispose();
      channel.receive({type: 'session_cleared', tabId: 'another-tab'});

      expect(channel.closed).toBe(true);
      expect(channel.listeners).toHaveLength(0);
      expect(onSessionCleared).not.toHaveBeenCalled();
    });
  });

  describe('tab id', () => {
    beforeEach(() => {
      defineGlobal('BroadcastChannel', undefined);
    });

    it('reuses the id already stored for this tab', () => {
      const first = createTrackedTabSync({store});
      const second = createTrackedTabSync({store});

      expect(second.tabId).toBe(first.tabId);
      expect(sessionStorage.getItem('kinde_tab_id')).toBe(first.tabId);
    });
  });

  describe('localStorage message fallback', () => {
    beforeEach(() => {
      defineGlobal('BroadcastChannel', undefined);
    });

    const storageListener = () =>
      (window.addEventListener as jest.Mock).mock.calls.find(
        ([event]) => event === 'storage'
      )?.[1] as (event: {key: string | null; newValue: string | null}) => void;

    const tokensMessage = JSON.stringify({
      type: 'tokens_updated',
      tokens: {accessToken: 'peer-access'},
      tabId: 'another-tab'
    });

    it('ignores storage events for other keys, removals and malformed payloads', async () => {
      const tabSync = createTrackedTabSync({store});
      const onTokensUpdated = jest.fn();
      const onSessionCleared = jest.fn();
      tabSync.setupListeners({onTokensUpdated, onSessionCleared});
      const listener = storageListener();

      listener({key: 'unrelated', newValue: tokensMessage});
      listener({key: 'kinde_token_sync', newValue: null});
      listener({key: 'kinde_token_sync', newValue: '{not json'});
      listener({
        key: 'kinde_token_sync',
        newValue: JSON.stringify({type: 'something_new', tabId: 'another-tab'})
      });
      await nextTimerTick();

      expect(onTokensUpdated).not.toHaveBeenCalled();
      expect(onSessionCleared).not.toHaveBeenCalled();
      expect(store.getSessionItem(StorageKeys.accessToken)).toBeNull();
    });
  });

  describe('refresh lock', () => {
    beforeEach(() => {
      defineGlobal('BroadcastChannel', undefined);
    });

    it('does not run the callback when the Web Lock is held elsewhere', async () => {
      defineGlobal('navigator', {
        locks: {
          request: async (
            _name: string,
            _options: unknown,
            callback: (lock: object | null) => Promise<void>
          ) => {
            await callback(null);
          }
        }
      });
      const tabSync = createTrackedTabSync({store});
      const fn = jest.fn().mockResolvedValue('value');

      await expect(tabSync.tryWithRefreshLock(fn)).resolves.toEqual({
        ran: false
      });
      expect(fn).not.toHaveBeenCalled();
    });

    it('treats an unreadable localStorage lock as no lock', async () => {
      localStorage.setItem('kinde_refresh_lock', '{not json');
      const tabSync = createTrackedTabSync({store});

      await expect(
        tabSync.tryWithRefreshLock(async () => 'value')
      ).resolves.toEqual({
        ran: true,
        value: 'value',
        usedAmbiguousFallback: true
      });
      expect(localStorage.getItem('kinde_refresh_lock')).toBeNull();
    });

    it('takes over an expired localStorage lock left by another tab', async () => {
      localStorage.setItem(
        'kinde_refresh_lock',
        JSON.stringify({tabId: 'another-tab', until: Date.now() - 1000})
      );
      const tabSync = createTrackedTabSync({store});

      const result = await tabSync.tryWithRefreshLock(async () => 'value');

      expect(result).toEqual({
        ran: true,
        value: 'value',
        usedAmbiguousFallback: true
      });
    });

    it('backs off when another tab wins the localStorage lock race', async () => {
      const tabSync = createTrackedTabSync({store});
      // Simulate another tab overwriting the lock right after this tab wrote it.
      const realSetItem = localStorage.setItem.bind(localStorage);
      localStorage.setItem = (key: string) =>
        realSetItem(
          key,
          JSON.stringify({tabId: 'another-tab', until: Date.now() + 30_000})
        );
      const fn = jest.fn().mockResolvedValue('value');

      await expect(tabSync.tryWithRefreshLock(fn)).resolves.toEqual({
        ran: false
      });
      expect(fn).not.toHaveBeenCalled();
      // The other tab's lock is left alone.
      expect(localStorage.getItem('kinde_refresh_lock')).toContain(
        'another-tab'
      );
    });
  });

  describe('waiting for a peer broadcast', () => {
    beforeEach(() => {
      defineGlobal('BroadcastChannel', undefined);
    });

    it('resolves null when nothing arrives before the timeout', async () => {
      const tabSync = createTrackedTabSync({store});

      await expect(tabSync.waitForTokenBroadcast(5)).resolves.toBeNull();
    });

    it('rejects pending waits when disposed', async () => {
      const tabSync = createTrackedTabSync({store});
      const waiting = tabSync.waitForTokenBroadcast(1000);

      tabSync.dispose();

      await expect(waiting).rejects.toThrow('Tab sync disposed');
    });
  });

  describe('visibility sync', () => {
    beforeEach(() => {
      defineGlobal('BroadcastChannel', undefined);
    });

    const focusHandler = () =>
      (window.addEventListener as jest.Mock).mock.calls.find(
        ([event]) => event === 'focus'
      )?.[1] as () => void;

    const visibilityHandler = () =>
      (document.addEventListener as jest.Mock).mock.calls.find(
        ([event]) => event === 'visibilitychange'
      )?.[1] as () => void;

    it('runs one check for a burst of focus and visibility events', async () => {
      const tabSync = createTrackedTabSync({store});
      const onVisible = jest.fn();
      tabSync.setupVisibilitySync(onVisible);

      focusHandler()();
      visibilityHandler()();
      focusHandler()();
      await nextTimerTick();

      expect(onVisible).toHaveBeenCalledTimes(1);
    });

    it('does not check while the document is hidden', async () => {
      const tabSync = createTrackedTabSync({store});
      const onVisible = jest.fn();
      tabSync.setupVisibilitySync(onVisible);
      (document as unknown as {visibilityState: string}).visibilityState =
        'hidden';

      visibilityHandler()();
      await nextTimerTick();

      expect(onVisible).not.toHaveBeenCalled();
    });

    it('cancels a scheduled check when unsubscribed', async () => {
      const tabSync = createTrackedTabSync({store});
      const onVisible = jest.fn();
      const unsubscribe = tabSync.setupVisibilitySync(onVisible);

      focusHandler()();
      unsubscribe();
      await nextTimerTick();

      expect(onVisible).not.toHaveBeenCalled();
      expect(document.removeEventListener).toHaveBeenCalledWith(
        'visibilitychange',
        expect.any(Function)
      );
      expect(window.removeEventListener).toHaveBeenCalledWith(
        'focus',
        expect.any(Function)
      );
    });

    it('ignores focus events after dispose', async () => {
      const tabSync = createTrackedTabSync({store});
      const onVisible = jest.fn();
      tabSync.setupVisibilitySync(onVisible);
      const onFocus = focusHandler();

      tabSync.dispose();
      onFocus();
      await nextTimerTick();

      expect(onVisible).not.toHaveBeenCalled();
    });
  });
});
