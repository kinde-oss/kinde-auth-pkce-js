import {hasCookie} from './hasCookie';

describe('hasCookie', () => {
  const setCookies = (cookie: string) => {
    Object.defineProperty(global, 'document', {
      value: {cookie},
      writable: true,
      configurable: true
    });
  };

  it('returns the value of a cookie that is present', () => {
    setCookies('theme=dark; _kbrte=abc123; other=1');

    expect(hasCookie('_kbrte')).toBe('abc123');
  });

  it('returns undefined when the cookie is missing', () => {
    setCookies('theme=dark');

    expect(hasCookie('_kbrte')).toBeUndefined();
  });

  it('does not match a cookie whose name only starts with the requested name', () => {
    setCookies('_kbrte_old=abc123');

    expect(hasCookie('_kbrte')).toBeUndefined();
  });
});
