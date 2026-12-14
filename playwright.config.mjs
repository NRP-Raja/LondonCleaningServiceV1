import fs from 'node:fs';
import { chromium, defineConfig } from '@playwright/test';

const E2E_PORT = Number(process.env.E2E_PORT || 4179);
const BASE_URL = `http://127.0.0.1:${E2E_PORT}`;

const noProxyHosts = ['127.0.0.1', 'localhost'];
for (const key of ['NO_PROXY', 'no_proxy']) {
  const existing = (process.env[key] || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  process.env[key] = Array.from(new Set([...existing, ...noProxyHosts])).join(',');
}

function resolveBrowserProject() {
  try {
    const bundledChromium = chromium.executablePath();
    if (bundledChromium && fs.existsSync(bundledChromium)) {
      return {
        name: 'chromium',
        use: {
          browserName: 'chromium',
          launchOptions: { args: ['--no-proxy-server'] }
        }
      };
    }
  } catch {
    // Fall back to system browser detection below
  }

  const edgeCandidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ];
  if (process.platform === 'win32' && edgeCandidates.some((p) => fs.existsSync(p))) {
    return {
      name: 'msedge',
      use: {
        browserName: 'chromium',
        channel: 'msedge',
        launchOptions: { args: ['--no-proxy-server'] }
      }
    };
  }

  const chromeCandidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ];
  if (process.platform === 'win32' && chromeCandidates.some((p) => fs.existsSync(p))) {
    return {
      name: 'chrome',
      use: {
        browserName: 'chromium',
        channel: 'chrome',
        launchOptions: { args: ['--no-proxy-server'] }
      }
    };
  }

  return {
    name: 'chromium',
    use: {
      browserName: 'chromium',
      launchOptions: { args: ['--no-proxy-server'] }
    }
  };
}

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  expect: {
    timeout: 10_000
  },
  reporter: [['list']],
  use: {
    baseURL: BASE_URL,
    headless: true,
    trace: 'on-first-retry'
  },
  projects: [resolveBrowserProject()],
  webServer: {
    command: 'node e2e/start-e2e-server.mjs',
    port: E2E_PORT,
    reuseExistingServer: false,
    timeout: 30_000,
    stdout: 'pipe',
    stderr: 'pipe'
  }
});
