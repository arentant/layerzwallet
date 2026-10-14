import { type BrowserContext, test as base, chromium } from '@playwright/test';

process.env.PW_CHROMIUM_ATTACH_TO_OTHER = '1';

export const test = base.extend<{
  context: BrowserContext;
  extensionId: string;
}>({
  // Playwright requires destructuring even when this fixture has no dependencies.
  // eslint-disable-next-line no-empty-pattern
  context: async ({}, use) => {
    const pathToExtension = process.env.PLAYWRIGHT_EXTENSION_PATH || require('path').join(__dirname, '../../../build');
    // const userDataDir = '/tmp/test-user-data-dir';
    const userDataDir = '';
    const context_ = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: true,
      // slowMo: 2000, // uncomment to make tests run slower to debug
      args: [`--disable-extensions-except=${pathToExtension}`, `--load-extension=${pathToExtension}`],
    });
    await use(context_);
    await context_.close();
  },
  extensionId: async ({ context }, use) => {
    let [background] = context.serviceWorkers();
    if (!background) background = await context.waitForEvent('serviceworker');

    const extensionId = background.url().split('/')[2];
    await use(extensionId);
  },
});
export const expect = test.expect;
