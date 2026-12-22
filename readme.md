# Kinde JavaScript

[![Build and test](https://github.com/kinde-oss/kinde-auth-pkce-js/actions/workflows/build-test-ci.yml/badge.svg)](https://github.com/kinde-oss/kinde-auth-pkce-js/actions/workflows/build-test-ci.yml)
[![codecov](https://codecov.io/gh/kinde-oss/kinde-auth-pkce-js/graph/badge.svg)](https://codecov.io/gh/kinde-oss/kinde-auth-pkce-js)

The Kinde SDK for JavaScript.

You can also use the JavaScript starter kit [here](https://github.com/kinde-starter-kits/javascript-starter-kit).

[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg?style=flat-square)](https://makeapullrequest.com) [![Kinde Docs](https://img.shields.io/badge/Kinde-Docs-eee?style=flat-square)](https://kinde.com/docs/developer-tools/javascript-sdk) [![Kinde Community](https://img.shields.io/badge/Kinde-Community-eee?style=flat-square)](https://thekindecommunity.slack.com)

## Documentation

Please refer to the Kinde [Javacript SDK document](https://kinde.com/docs/developer-tools/javascript-sdk).

## Upgrade notes

- `getToken()` is deprecated and may return `undefined` with the new auth flow.
- Use `getAccessToken()` instead.

## Publishing

The core team handles publishing.

To publish a new package version, use the “Release and Publish to NPM” action in the “Actions” tab.

## Contributing

Please refer to Kinde’s [contributing guidelines](https://github.com/kinde-oss/.github/blob/489e2ca9c3307c2b2e098a885e22f2239116394a/CONTRIBUTING.md).

## License

By contributing to Kinde, you agree that your contributions will be licensed under its MIT License.
