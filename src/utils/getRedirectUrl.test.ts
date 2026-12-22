import {getRedirectUrl} from './getRedirectUrl';

describe('getRedirectUrl', () => {
  beforeEach(() => {
    Object.defineProperty(global, 'window', {
      value: {location: {origin: 'https://app.example.com'}},
      writable: true,
      configurable: true
    });
  });

  it('returns the supplied URL', () => {
    expect(getRedirectUrl('https://app.example.com/callback')).toBe(
      'https://app.example.com/callback'
    );
  });

  it('falls back to the current origin', () => {
    expect(getRedirectUrl()).toBe('https://app.example.com');
    expect(getRedirectUrl('')).toBe('https://app.example.com');
  });
});
