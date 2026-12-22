import {StorageKeys} from '../kindeUtils';
import {adapter, initializeStorageAdapter} from './initStorage';
import {KindeStorageAdapter} from './storageAdapter';
import {store} from './store';

describe('KindeStorageAdapter', () => {
  beforeEach(() => {
    store.reset();
  });

  it('initializeStorageAdapter keeps returning the adapter created on load', () => {
    expect(adapter).toBeInstanceOf(KindeStorageAdapter);
    expect(initializeStorageAdapter()).toBe(adapter);
    expect(initializeStorageAdapter()).toBe(adapter);
  });

  it('stores tokens under their js-utils keys', () => {
    const storage = new KindeStorageAdapter();

    storage.setSessionItem(StorageKeys.accessToken, 'access-jwt');

    expect(store.getSessionItem(StorageKeys.accessToken)).toBe('access-jwt');
    expect(storage.getSessionItem(StorageKeys.accessToken)).toBe('access-jwt');
  });

  it('maps the refresh token to the legacy key, which the store keeps as refreshToken', () => {
    const storage = new KindeStorageAdapter();

    storage.setSessionItem(StorageKeys.refreshToken, 'refresh-value');

    expect(store.getSessionItem(StorageKeys.refreshToken)).toBe(
      'refresh-value'
    );
    expect(storage.getSessionItem(StorageKeys.refreshToken)).toBe(
      'refresh-value'
    );
  });

  it('maps state, nonce and code verifier to kinde_* keys', () => {
    const storage = new KindeStorageAdapter();

    storage.setSessionItem(StorageKeys.state, 'state-1');
    storage.setSessionItem(StorageKeys.nonce, 'nonce-1');
    storage.setSessionItem(StorageKeys.codeVerifier, 'verifier-1');

    expect(store.getSessionItem('kinde_state')).toBe('state-1');
    expect(store.getSessionItem('kinde_nonce')).toBe('nonce-1');
    expect(store.getSessionItem('kinde_code_verifier')).toBe('verifier-1');
  });

  it('passes unmapped keys straight through', () => {
    const storage = new KindeStorageAdapter<'custom'>();

    storage.setSessionItem('custom', {a: 1});

    expect(storage.getSessionItem('custom')).toEqual({a: 1});
  });

  it('removes a single item', () => {
    const storage = new KindeStorageAdapter();
    storage.setSessionItem(StorageKeys.accessToken, 'access-jwt');
    storage.setSessionItem(StorageKeys.idToken, 'id-jwt');

    storage.removeSessionItem(StorageKeys.accessToken);

    expect(storage.getSessionItem(StorageKeys.accessToken)).toBeNull();
    expect(storage.getSessionItem(StorageKeys.idToken)).toBe('id-jwt');
  });

  it('destroySession clears everything', () => {
    const storage = new KindeStorageAdapter();
    storage.setSessionItem(StorageKeys.accessToken, 'access-jwt');
    storage.setSessionItem(StorageKeys.state, 'state-1');

    storage.destroySession();

    expect(storage.getSessionItem(StorageKeys.accessToken)).toBeNull();
    expect(storage.getSessionItem(StorageKeys.state)).toBeNull();
  });

  it('notifies subscribers on set, remove and destroy', async () => {
    // SessionBase batches notifications on a zero-delay timer.
    const nextTimerTick = () =>
      new Promise((resolve) => setTimeout(resolve, 0));
    const storage = new KindeStorageAdapter();
    const listener = jest.fn();
    storage.subscribe(listener);

    storage.setSessionItem(StorageKeys.accessToken, 'access-jwt');
    await nextTimerTick();
    expect(listener).toHaveBeenCalledTimes(1);

    storage.removeSessionItem(StorageKeys.accessToken);
    await nextTimerTick();
    expect(listener).toHaveBeenCalledTimes(2);

    storage.destroySession();
    await nextTimerTick();
    expect(listener).toHaveBeenCalledTimes(3);
  });
});
