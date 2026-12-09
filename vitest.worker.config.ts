import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(root, 'migrations'));
  const wranglerConfig = fs.existsSync(path.join(root, 'wrangler.jsonc'))
    ? './wrangler.jsonc'
    : './wrangler.jsonc.example';
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: wranglerConfig },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            EMAIL_MODE: 'outbox',
            SIGNUP_ALLOWLIST: '*@slate.test',
            APP_ORIGINS: 'https://slate.test',
            RP_ID: 'slate.test',
            LINK_LIMIT_PER_IP: '1000',
            PASSKEY_LIMIT_PER_IP: '1000',
            OAUTH_REGISTER_LIMIT_PER_IP: '1000',
            PUBLIC_ORIGIN: 'https://slate.test',
          },
        },
      }),
    ],
    test: { include: ['test/**/*.test.ts'], setupFiles: ['./test/setup.ts'] },
  };
});
