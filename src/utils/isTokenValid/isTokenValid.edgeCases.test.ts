import {getAccessTokenStub} from '../../testData/accessTokenStub';
import {isTokenValid} from './isTokenValid';

const config = {
  iss: 'https://app.acme.com',
  aud: 'stake:prod-api',
  azp: '1234567890'
};

const header = {typ: 'JWT', alg: 'RS256'};

describe('isTokenValid edge cases', () => {
  it('throws when no token is given', () => {
    expect(() =>
      isTokenValid(
        null as unknown as Parameters<typeof isTokenValid>[0],
        config
      )
    ).toThrow('ID token is required');
  });

  it('treats a missing aud claim as no audiences when one is required', () => {
    const payload = {...getAccessTokenStub(), aud: null};

    expect(() => isTokenValid({header, payload}, config)).toThrow(
      '(aud) claim mismatch. Expected: "stake:prod-api", Received: ""'
    );
  });

  it('requires every configured audience to be present', () => {
    const payload = {...getAccessTokenStub(), aud: ['stake:prod-api']};

    expect(() =>
      isTokenValid({header, payload}, {...config, aud: 'stake:prod-api other'})
    ).toThrow('(aud) claim mismatch');
  });

  it('skips the audience check when none is configured', () => {
    const payload = {...getAccessTokenStub(), aud: null};

    expect(
      isTokenValid({header, payload}, {iss: config.iss, azp: config.azp})
    ).toBe(true);
  });

  it('throws for an expired token', () => {
    const payload = {
      ...getAccessTokenStub(),
      exp: Math.floor(Date.now() / 1000) - 60
    };

    expect(() => isTokenValid({header, payload}, config)).toThrow(
      'Token expired'
    );
  });
});
