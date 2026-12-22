import {StorageKeys} from '../kindeUtils';
import {store} from './store';

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('store listeners and serialization', () => {
  beforeEach(async () => {
    store.reset();
    await flushMicrotasks();
    (console.error as jest.Mock).mockClear();
  });

  it('notifies a subscriber once for several writes in the same tick', async () => {
    const listener = jest.fn();
    const unsubscribe = store.subscribe(listener);

    store.setSessionItem(StorageKeys.accessToken, 'a');
    store.setSessionItem(StorageKeys.idToken, 'b');
    await flushMicrotasks();

    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('stops notifying after unsubscribe, and unsubscribing twice is harmless', async () => {
    const listener = jest.fn();
    const unsubscribe = store.subscribe(listener);

    unsubscribe();
    unsubscribe();
    store.setSessionItem(StorageKeys.accessToken, 'a');
    await flushMicrotasks();

    expect(listener).not.toHaveBeenCalled();
  });

  it('logs a failing listener and still calls the others', async () => {
    const failing = jest.fn().mockRejectedValue(new Error('listener failed'));
    const healthy = jest.fn();
    const unsubscribeFailing = store.subscribe(failing);
    const unsubscribeHealthy = store.subscribe(healthy);

    store.notifyListeners();
    await flushMicrotasks();

    expect(healthy).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      'Store listener error:',
      expect.any(Error)
    );
    unsubscribeFailing();
    unsubscribeHealthy();
  });

  it('ignores null and undefined values instead of storing them', () => {
    store.setSessionItem(StorageKeys.accessToken, 'kept');

    store.setSessionItem(StorageKeys.accessToken, null);
    store.setSessionItem(StorageKeys.accessToken, undefined);

    expect(store.getSessionItem(StorageKeys.accessToken)).toBe('kept');
  });

  it('round-trips numbers, booleans and objects', () => {
    store.setSessionItem('count', 3);
    store.setSessionItem('flag', false);
    store.setSessionItem('obj', {a: [1, 2]});

    expect(store.getSessionItem('count')).toBe(3);
    expect(store.getSessionItem('flag')).toBe(false);
    expect(store.getSessionItem('obj')).toEqual({a: [1, 2]});
  });

  it('getItems returns only the keys that have a value', async () => {
    await store.setItems({
      [StorageKeys.accessToken]: 'access-jwt',
      [StorageKeys.idToken]: undefined
    });

    await expect(
      store.getItems(
        StorageKeys.accessToken,
        StorageKeys.idToken,
        StorageKeys.refreshToken
      )
    ).resolves.toEqual({[StorageKeys.accessToken]: 'access-jwt'});
  });
});
