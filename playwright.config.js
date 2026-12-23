import { defineConfig } from "@playwright/test";

const PORT = 8123;

export default defineConfig({
  testDir: "tests/browser",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : undefined,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 390, height: 844 }, // the app is used mostly on a phone
    hasTouch: true,
    timezoneId: "Asia/Bangkok",
    locale: "en-US",
    serviceWorkers: "block",
  },
  webServer: { command: `node tests/serve.js ${PORT}`, port: PORT, reuseExistingServer: false },
});
