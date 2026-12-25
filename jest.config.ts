import type {Config} from 'jest';

const testConfig: Config = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/?(*.)+(spec|test).ts'],
  transform: {
    '^.+\\.ts$': 'ts-jest'
  },
  moduleFileExtensions: ['ts', 'js'],
  setupFilesAfterEnv: ['<rootDir>/setup-tests.ts'],
  // Count every source file, not only the ones a test imports.
  collectCoverageFrom: ['src/**/*.ts', '!src/**/*.test.ts', '!src/testData/**'],
  coverageReporters: ['text', 'lcov'],
  coverageThreshold: {
    global: {
      statements: 90,
      branches: 90,
      functions: 90,
      lines: 90
    }
  }
};

export default testConfig;
