import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createClient } = vi.hoisted(() => ({
  createClient: vi.fn((config: unknown) => ({ config })),
}));

vi.mock('@libsql/client', () => ({ createClient }));

import { database, DatabaseConfigurationError } from './database';

const DATABASE_VARIABLES = /^(GIGADRIVE_DATABASE_|LIBSQL_|TURSO_)/;

describe('database', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = Object.fromEntries(Object.entries(originalEnv).filter(([key]) => !DATABASE_VARIABLES.test(key)));
    createClient.mockClear();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('connects to a named database from its injected variables', () => {
    process.env.GIGADRIVE_DATABASE_ANALYTICS_URL = 'https://db.example.com';
    process.env.GIGADRIVE_DATABASE_ANALYTICS_TOKEN = 'analytics-token';

    const client = database('analytics');

    expect(createClient).toHaveBeenCalledWith({ url: 'https://db.example.com', authToken: 'analytics-token' });
    expect(client).toEqual({ config: { url: 'https://db.example.com', authToken: 'analytics-token' } });
  });

  it('upper-cases the name and replaces hyphens with underscores', () => {
    process.env.GIGADRIVE_DATABASE_REPORTS_2024_URL = 'https://db.example.com';
    process.env.GIGADRIVE_DATABASE_REPORTS_2024_TOKEN = 'reports-token';

    database('reports-2024');

    expect(createClient).toHaveBeenCalledWith({ url: 'https://db.example.com', authToken: 'reports-token' });
  });

  it('uses the main database when no name is given', () => {
    process.env.GIGADRIVE_DATABASE_MAIN_URL = 'https://db.example.com';
    process.env.GIGADRIVE_DATABASE_MAIN_TOKEN = 'main-token';
    process.env.LIBSQL_URL = 'file:local.db';
    process.env.LIBSQL_AUTH_TOKEN = 'libsql-token';

    database();

    expect(createClient).toHaveBeenCalledWith({ url: 'https://db.example.com', authToken: 'main-token' });
  });

  it('falls back to LIBSQL_URL and LIBSQL_AUTH_TOKEN when no name is given and main is not set', () => {
    process.env.LIBSQL_URL = 'https://db.example.com';
    process.env.LIBSQL_AUTH_TOKEN = 'libsql-token';

    database();

    expect(createClient).toHaveBeenCalledWith({ url: 'https://db.example.com', authToken: 'libsql-token' });
  });

  it('never pairs the main URL with the LIBSQL token', () => {
    process.env.GIGADRIVE_DATABASE_MAIN_URL = 'https://db.example.com';
    process.env.LIBSQL_AUTH_TOKEN = 'libsql-token';

    database();

    expect(createClient).toHaveBeenCalledWith({ url: 'https://db.example.com', authToken: undefined });
  });

  it('connects without a token for a local file URL', () => {
    process.env.LIBSQL_URL = 'file:local.db';

    database();

    expect(createClient).toHaveBeenCalledWith({ url: 'file:local.db', authToken: undefined });
  });

  it('does not fall back to LIBSQL_URL for a named database', () => {
    process.env.LIBSQL_URL = 'https://db.example.com';

    expect(() => database('analytics')).toThrow(DatabaseConfigurationError);
    expect(() => database('analytics')).toThrow(
      "Database 'analytics' is not configured: GIGADRIVE_DATABASE_ANALYTICS_URL is not set."
    );
    expect(createClient).not.toHaveBeenCalled();
  });

  it('names every variable it checked when no database is configured', () => {
    expect(() => database()).toThrow(
      'No database is configured: GIGADRIVE_DATABASE_MAIN_URL or LIBSQL_URL is not set.'
    );
  });

  it('treats an empty URL variable as not set', () => {
    process.env.GIGADRIVE_DATABASE_MAIN_URL = '';
    process.env.LIBSQL_URL = 'https://db.example.com';

    database();

    expect(createClient).toHaveBeenCalledWith({ url: 'https://db.example.com', authToken: undefined });
  });

  it('passes further client options through', () => {
    process.env.GIGADRIVE_DATABASE_MAIN_URL = 'https://db.example.com';
    process.env.GIGADRIVE_DATABASE_MAIN_TOKEN = 'main-token';

    database('main', { intMode: 'bigint' });

    expect(createClient).toHaveBeenCalledWith({
      intMode: 'bigint',
      url: 'https://db.example.com',
      authToken: 'main-token',
    });
  });

  it.each(['', 'Main', 'MAIN', '1st', '-main', 'my_db', 'my db', `a${'b'.repeat(63)}`])(
    'rejects the invalid name %j',
    (name) => {
      process.env.GIGADRIVE_DATABASE_MAIN_URL = 'https://db.example.com';

      expect(() => database(name)).toThrow(DatabaseConfigurationError);
      expect(() => database(name)).toThrow('Invalid database name');
      expect(createClient).not.toHaveBeenCalled();
    }
  );

  it('accepts the longest valid name', () => {
    const name = `a${'b'.repeat(62)}`;
    process.env[`GIGADRIVE_DATABASE_${name.toUpperCase()}_URL`] = 'https://db.example.com';

    expect(() => database(name)).not.toThrow();
  });
});
