import { defineConfig, devices } from '@playwright/test';

// One run directory per invocation; workers inherit the env var from the runner process.
process.env.SLATE_RUN ??= new Date().toISOString().replace(/[:.]/g, '-');
const runDir = `e2e-artifacts/${process.env.SLATE_RUN}`;

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  workers: 4,
  timeout: 45_000,
  outputDir: `${runDir}/results`,
  reporter: [['list'], ['html', { outputFolder: `${runDir}/report`, open: 'never' }]],
  use: {
    baseURL: 'http://localhost:8787',
    trace: 'on',
    video: 'on',
    screenshot: 'on',
    // Contexts a spec creates itself (browser.newContext(), used by the multi-browser specs) don't get
    // the `video` option above, so ask for their recordings explicitly.
    contextOptions: { recordVideo: { dir: `${runDir}/videos`, size: { width: 1280, height: 720 } } },
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'npm run e2e:server',
    url: 'http://localhost:8787/api/health',
    reuseExistingServer: false,
    timeout: 240_000,
  },
});
