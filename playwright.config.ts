import { defineConfig, devices } from '@playwright/test'

const port = 42182
const baseURL = `http://127.0.0.1:${port}`

export default defineConfig({
  testDir: 'tests/e2e',
  workers: 1,
  timeout: 30_000,
  use: {
    ...devices['Pixel 7'],
    baseURL,
    channel: 'chrome',
  },
  webServer: {
    command: `npm start -- --port ${port}`,
    url: `${baseURL}/api/groups`,
    timeout: 30_000,
  },
})
