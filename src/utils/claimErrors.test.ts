jest.mock('@kinde/js-utils', () => ({
  ...jest.requireActual<typeof import('@kinde/js-utils')>('@kinde/js-utils'),
  getClaimSync: jest.fn(),
  getUserOrganizationsSync: jest.fn()
}));

import {getClaimSync, getUserOrganizationsSync} from '@kinde/js-utils';
import {getClaim} from './getClaim/getClaim';
import {getClaimValue} from './getClaimValue/getClaimValue';
import {getUserOrganizations} from './getUserOrganizations/getUserOrganizations';

const mockGetClaimSync = getClaimSync as jest.Mock;
const mockGetUserOrganizationsSync = getUserOrganizationsSync as jest.Mock;

describe('claim helpers when @kinde/js-utils fails', () => {
  beforeEach(() => {
    mockGetClaimSync.mockReset();
    mockGetUserOrganizationsSync.mockReset();
    (console.error as jest.Mock).mockClear();
  });

  it('getClaim returns null and logs when the lookup throws', () => {
    mockGetClaimSync.mockImplementation(() => {
      throw new Error('no storage');
    });

    expect(getClaim('org_code')).toBeNull();
    expect(console.error).toHaveBeenCalledWith(
      'Error getting claim:',
      expect.any(Error)
    );
  });

  it('getClaim reads from the ID token when asked', () => {
    mockGetClaimSync.mockReturnValue({name: 'email', value: 'a@b.c'});

    expect(getClaim('email', 'id_token')).toEqual({
      name: 'email',
      value: 'a@b.c'
    });
    expect(mockGetClaimSync).toHaveBeenCalledWith('email', 'idToken');
  });

  it('getClaim returns null for a claim the token does not have', () => {
    mockGetClaimSync.mockReturnValue(null);

    expect(getClaim('missing')).toBeNull();
    expect(mockGetClaimSync).toHaveBeenCalledWith('missing', 'accessToken');
    expect(console.error).not.toHaveBeenCalled();
  });

  it('getClaimValue returns null and logs when the lookup throws', () => {
    mockGetClaimSync.mockImplementation(() => {
      throw new Error('no storage');
    });

    expect(getClaimValue('org_code')).toBeNull();
    expect(console.error).toHaveBeenCalledWith(
      'Error getting claim value:',
      expect.any(Error)
    );
  });

  it('getClaimValue reads from the ID token and returns null for a missing claim', () => {
    mockGetClaimSync.mockReturnValue(null);

    expect(getClaimValue('email', 'id_token')).toBeNull();
    expect(mockGetClaimSync).toHaveBeenCalledWith('email', 'idToken');
  });

  it('getUserOrganizations returns an empty list and logs when the lookup throws', () => {
    mockGetUserOrganizationsSync.mockImplementation(() => {
      throw new Error('no storage');
    });

    expect(getUserOrganizations()).toEqual({orgCodes: []});
    expect(console.error).toHaveBeenCalledWith(
      'Error getting user organizations:',
      expect.any(Error)
    );
  });

  it('getUserOrganizations returns an empty list when there is no org claim', () => {
    mockGetUserOrganizationsSync.mockReturnValue(null);

    expect(getUserOrganizations()).toEqual({orgCodes: []});
  });
});
