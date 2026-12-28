import { defineConfig, devices } from '@playwright/test';
import { LEDGER_DIR, LOCKED_PORT, OPEN_PORT, TOKEN } from './e2e/fixtures.mjs';

// Run `npm run build` first: these exercise the production server, with its CSP.
const server = (port: number, env: Record<string, string> = {}) => ({
  command: `node e2e/seed.mjs && npx next start -H 127.0.0.1 -p ${port}`,
  url: `http://127.0.0.1:${port}/healthz`,
  env: { CALLERPROOF_LEDGER_DIR: LEDGER_DIR, NEXT_TELEMETRY_DISABLED: '1', ...env },
  reuseExistingServer: false,
});

export default defineConfig({
  testDir: './e2e',
  testMatch: '*.spec.ts',
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: { baseURL: `http://127.0.0.1:${OPEN_PORT}`, trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [server(OPEN_PORT), server(LOCKED_PORT, { CALLERPROOF_DASHBOARD_TOKEN: TOKEN })],
});
