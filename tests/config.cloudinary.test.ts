import { afterEach, describe, expect, it, jest } from '@jest/globals';

const ORIGINAL_ENV = { ...process.env };

async function loadConfig(overrides: Record<string, string | undefined>) {
  jest.resetModules();
  process.env = { ...ORIGINAL_ENV, ...overrides };
  for (const [k, v] of Object.entries(overrides)) if (v === undefined) delete process.env[k];
  return (await import('../src/config/index.js')).config;
}

describe('config.cloudinary (validated env)', () => {
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('is populated from validated env', async () => {
    const config = await loadConfig({
      CLOUDINARY_CLOUD_NAME: 'demo',
      CLOUDINARY_API_KEY: 'key',
      CLOUDINARY_API_SECRET: 'secret',
    });
    expect(config.cloudinary).toEqual({ cloudName: 'demo', apiKey: 'key', apiSecret: 'secret' });
  });

  it('is undefined when unset', async () => {
    const config = await loadConfig({
      CLOUDINARY_CLOUD_NAME: undefined,
      CLOUDINARY_API_KEY: undefined,
      CLOUDINARY_API_SECRET: undefined,
    });
    expect(config.cloudinary.cloudName).toBeUndefined();
  });
});
