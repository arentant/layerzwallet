import { expect, test } from '@playwright/test';

const desktopUrl = process.env.LAYERSWAP_DESKTOP_URL;

const btcToken = { symbol: 'BTC', asset: 'BTC', contract: 'bitcoin', decimals: 8 };
const rbtcToken = { symbol: 'RBTC', asset: 'RBTC', contract: null, decimals: 18 };
const btc = { name: 'BITCOIN_MAINNET', display_name: 'Bitcoin', type: 'bitcoin', tokens: [btcToken], token: btcToken, deposit_methods: ['deposit_address', 'wallet'] };
const rootstock = { name: 'ROOTSTOCK_MAINNET', display_name: 'Rootstock', type: 'evm', chain_id: '30', tokens: [rbtcToken], token: rbtcToken, deposit_methods: ['deposit_address', 'wallet'] };
const tier = {
  min_amount: '0.0001',
  max_amount: '1',
  min_amount_in_usd: '10',
  max_amount_in_usd: '100000',
  fee_amount_for_min: '0.000001',
  fee_amount_for_max: '0.001',
  total_percentage_fee: '0.1',
  total_fixed_fee_in_usd: '0.1',
  total_fixed_fee_in_source: '0.000001',
  avg_completion_milliseconds: '150000',
  path: [],
};
const quote = { requested_amount: '0.001', receive_amount: '0.00098', min_receive_amount: '0.00097', total_fee: '0.00001', slippage: '0.01', avg_completion_time: '00:02:30' };

test('desktop Layerswap quotes and deposits survive restart without signing', async ({ context, page }) => {
  test.skip(!desktopUrl, 'Run with the desktop Playwright configuration against a fixture-enabled desktop build');
  let created: Record<string, unknown> | undefined;
  let signedRequests = 0;
  let createCount = 0;
  let holdCreation: Promise<void> | undefined;
  let releaseCreation: (() => void) | undefined;
  await context.route('https://api.layerswap.io/api/v2/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    let data: unknown;
    if (path.includes('/explorer/')) data = created ? [created] : [];
    else if (path.endsWith('/networks') || path.endsWith('/sources')) data = [btc, rootstock];
    else if (path.endsWith('/limits')) data = { min_amount: '0.0001', max_amount: '1' };
    else if (path.endsWith('/detailed_quote')) data = [tier];
    else if (path.endsWith('/quote')) data = { quote };
    else if (path.endsWith('/swaps') && request.method() === 'POST') {
      createCount++;
      const body = request.postDataJSON();
      for (const key of ['amount', 'source_address', 'refund_address']) expect(body).not.toHaveProperty(key);
      expect(body.use_deposit_address).toBe(true);
      created = {
        swap: {
          id: `mock-deposit-${createCount}`,
          status: 'user_transfer_pending',
          created_date: new Date().toISOString(),
          destination_address: body.destination_address,
          source_network: btc,
          source_token: btcToken,
          destination_network: rootstock,
          destination_token: rbtcToken,
          metadata: { reference_id: body.reference_id },
        },
        deposit_actions: [
          {
            type: 'manual_transfer',
            step: 'deposit',
            status: 'action_required',
            amount_in_base_units: '8307',
            order: 1,
            network: btc,
            token: btcToken,
            to_address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
            call_data: null,
          },
        ],
      };
      if (holdCreation) await holdCreation;
      data = created;
    } else if (path.endsWith('/swaps')) data = created ? [created] : [];
    else data = created;
    await route.fulfill({ json: { data }, headers: { 'Access-Control-Allow-Origin': '*' } });
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text: string) => {
          (window as unknown as { copiedPayment: string }).copiedPayment = text;
        },
      },
      configurable: true,
    });
  });
  // Block other provider quotes, and isolate wallet RPC from live blockchain data.
  await context.route('https://sideshift.ai/**', (route) => route.fulfill({ status: 503, json: { error: { message: 'fixture' } } }));
  await context.route('https://api.symbiosis.finance/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.route('https://rpc.mainnet.rootstock.io/**', async (route) => {
    const request = route.request().postDataJSON();
    const requests = Array.isArray(request) ? request : [request];
    const answers = requests.map((item) => {
      if (item.method === 'eth_sendRawTransaction') signedRequests++;
      const result = item.method === 'eth_chainId' ? '0x1e' : item.method === 'eth_getBalance' ? '0x0' : '0x0';
      return { jsonrpc: '2.0', id: item.id, result };
    });
    await route.fulfill({ json: Array.isArray(request) ? answers : answers[0] });
  });
  // Replace only the native RPC boundary; render the real built desktop application.
  await page.addInitScript(() => {
    const host = window as unknown as {
      __electrobun: { receiveMessageFromBun?: (message: unknown) => void };
      __electrobunBunBridge: { postMessage: (raw: string) => void };
    };
    host.__electrobun = {};
    host.__electrobunBunBridge = {
      postMessage(raw) {
        const packet = JSON.parse(raw);
        if (packet.type !== 'request') return;
        const { type, params } = packet.params;
        let payload: string | null = null;
        if (type === 0) payload = localStorage.getItem(params[0]) || '';
        else if (type === 1) localStorage.setItem(params[0], params[1]);
        else if (type === 2) localStorage.clear();
        queueMicrotask(() => host.__electrobun.receiveMessageFromBun?.({ type: 'response', id: packet.id, success: true, payload }));
      },
    };
  });
  await page.goto(desktopUrl!);
  await page.getByRole('button', { name: /Import Wallet/i }).click();
  await page.getByRole('textbox').fill('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await page.locator('input[type="password"]').nth(0).fill('qwerty');
  await page.locator('input[type="password"]').nth(1).fill('qwerty');
  await page.getByRole('button', { name: 'Create Password' }).click();
  await page.getByRole('button', { name: /I have backed up/ }).click();
  await page.getByRole('checkbox').click();
  await page.getByRole('button', { name: "Let's go" }).click();
  await page.getByTestId('NativeSwapButton').click();
  await page.getByLabel('Receive asset', { exact: true }).click();
  await page.getByRole('option', { name: 'RBTC · Rootstock', exact: true }).click();
  await page.getByTestId('NativeSwapAmount').fill('0.001');
  await page.getByRole('button', { name: 'Compare quotes' }).click();
  await expect(page.getByLabel('Swap quote')).toContainText('Layerswap');
  await expect(page.getByLabel('Swap quote')).toContainText('0.00097');
  await page.screenshot({ path: test.info().outputPath('quote.png') });
  expect(created).toBeUndefined();

  await page.goto(`${desktopUrl}/#/receive?network=rootstock`);
  await expect(page.getByRole('button', { name: 'From the same network', exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('receive-methods.png') });
  await page.getByRole('button', { name: 'From the same network', exact: true }).click();
  await expect(page.getByTestId('copy-to-clipboard')).toBeVisible();
  await page.goto(`${desktopUrl}/#/receive?asset=token:rootstock:usdt&direct=1`);
  await expect(page.getByText('USDT on Rootstock', { exact: true })).toBeVisible();
  await expect(page.getByText('Pocket 1', { exact: true })).toBeVisible();
  await page.goto(`${desktopUrl}/#/receive?network=rootstock&direct=1`);
  await page.getByRole('button', { name: 'Go back', exact: true }).click();
  await page.getByRole('button', { name: 'From another network', exact: true }).click();
  await page.getByLabel('Search networks').fill('missing network');
  await expect(page.getByText('Try another search.', { exact: true })).toBeVisible();
  await page.getByLabel('Search networks').fill('Bitcoin');
  await page.screenshot({ path: test.info().outputPath('receive-chains.png') });
  await page.getByRole('button', { name: 'Bitcoin', exact: true }).click();
  await page.getByLabel('Search tokens').fill('BTC');
  await page.screenshot({ path: test.info().outputPath('receive-tokens.png') });
  await page.getByRole('button', { name: 'BTC · Bitcoin', exact: true }).click();
  await expect(page.getByLabel('Deposit instructions')).toContainText('Send BTC on Bitcoin');
  await expect(page.getByAltText('Deposit address QR code')).toBeVisible();
  await expect(page.getByLabel('Amount', { exact: true })).toHaveCount(0);
  await page.getByTestId('copy-to-clipboard').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { copiedPayment: string }).copiedPayment)).toBe('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4');
  await page.getByRole('button', { name: 'Share deposit details' }).click();
  await expect(page.getByRole('status')).toHaveText('Payment details copied');
  await expect.poll(() => page.evaluate(() => (window as unknown as { copiedPayment: string }).copiedPayment)).toContain('Send BTC on Bitcoin');
  await page.getByLabel('Deposit instructions').screenshot({ path: test.info().outputPath('receive-instructions.png') });
  tier.total_fixed_fee_in_source = '0.000002';
  await page.getByRole('button', { name: 'Refresh fee estimates' }).click();
  await expect(page.getByLabel('Initial fee estimate')).toContainText('0.000002 BTC');
  await expect(page.getByAltText('Deposit address QR code')).toBeVisible();
  await page.reload();
  await page.getByLabel('Password', { exact: true }).fill('qwerty');
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await page.goto(`${desktopUrl}/#/receive?network=rootstock`);
  await page.getByRole('button', { name: /BTC · Bitcoin · Waiting for deposit/ }).click();
  await expect(page.getByAltText('Deposit address QR code')).toBeVisible();
  expect(createCount).toBe(1);
  const completed = created!.swap as { status: string; transactions?: unknown[] };
  completed.status = 'completed';
  completed.transactions = [{ type: 'output', status: 'completed', amount: '0.00091', network: rootstock, token: rbtcToken, transaction_hash: 'mock-payout' }];
  await expect(page.getByLabel('Deposit instructions')).toContainText('Received 0.00091 RBTC', { timeout: 30_000 });
  await expect(page.getByAltText('Deposit address QR code')).toHaveCount(0);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.goto(`${desktopUrl}/#/receive?network=rootstock`);
  await expect(page.getByRole('heading', { name: 'Recent deposits' })).toBeVisible();
  await page.getByRole('button', { name: /BTC · Bitcoin · Completed/ }).click();
  await expect(page.getByLabel('Deposit instructions')).toContainText('Received 0.00091 RBTC');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'From another network', exact: true }).click();
  await page.getByRole('button', { name: 'Bitcoin', exact: true }).click();
  await page.getByRole('button', { name: 'BTC · Bitcoin', exact: true }).click();
  await expect(page.getByAltText('Deposit address QR code')).toBeVisible();
  (created!.swap as { status: string }).status = 'pending_refund';
  await expect(page.getByLabel('Deposit instructions')).toContainText('Refund in progress', { timeout: 30_000 });
  await expect(page.getByAltText('Deposit address QR code')).toHaveCount(0);
  (created!.swap as { status: string }).status = 'refunded';
  await expect(page.getByLabel('Deposit instructions')).toContainText('Refunded', { timeout: 30_000 });
  // Navigating away during a delayed POST must not publish stale instructions.
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'From another network', exact: true }).click();
  await page.getByRole('button', { name: 'Bitcoin', exact: true }).click();
  holdCreation = new Promise((resolve) => {
    releaseCreation = resolve;
  });
  await page.getByRole('button', { name: 'BTC · Bitcoin', exact: true }).click();
  await expect.poll(() => createCount).toBe(3);
  await page.goto(`${desktopUrl}/#/receive?network=bitcoin`);
  releaseCreation!();
  await expect(page.getByLabel('Receive funding')).toContainText('BTC on Bitcoin');
  await expect(page.getByLabel('Deposit instructions')).toHaveCount(0);
  await page.goto(`${desktopUrl}/#/receive?network=rootstock`);
  await page.getByRole('button', { name: /BTC · Bitcoin · Waiting for deposit/ }).click();
  await expect(page.getByAltText('Deposit address QR code')).toBeVisible();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByLabel('Receive funding')).toHaveCount(0);
  expect(signedRequests).toBe(0);
  expect(createCount).toBe(3);
});
