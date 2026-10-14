import { expect, test } from './fixtures';
import { helperImportWallet } from './helpers';

const btcToken = { symbol: 'BTC', asset: 'BTC', contract: 'bitcoin', decimals: 8 };
const rbtcToken = { symbol: 'RBTC', asset: 'RBTC', contract: null, decimals: 18 };
const btc = { name: 'BITCOIN_MAINNET', display_name: 'Bitcoin', type: 'bitcoin', tokens: [btcToken], token: btcToken };
const rootstock = { name: 'ROOTSTOCK_MAINNET', display_name: 'Rootstock', type: 'evm', chain_id: '30', tokens: [rbtcToken], token: rbtcToken };
const quote = { requested_amount: '0.001', receive_amount: '0.00098', min_receive_amount: '0.00097', total_fee: '0.00001', slippage: '0.01', avg_completion_time: '00:02:30' };

test('native Layerswap quotes and external deposits survive popup reopen without signing', async ({ context, page, extensionId }) => {
  test.skip(process.env.EXPO_PUBLIC_LAYERSWAP_ENABLED !== 'true', 'Build and run with the Layerswap feature enabled and a dummy key');
  let created: Record<string, unknown> | undefined;
  let signedRequests = 0;
  let createCount = 0;
  await context.route('https://api.layerswap.io/api/v2/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    let data: unknown;
    if (path.endsWith('/networks') || path.endsWith('/sources')) data = [btc, rootstock];
    else if (path.endsWith('/limits')) data = { min_amount: '0.0001', max_amount: '1' };
    else if (path.endsWith('/quote')) data = { quote };
    else if (path.endsWith('/swaps') && request.method() === 'POST') {
      createCount++;
      const body = request.postDataJSON();
      created = {
        swap: {
          id: 'mock-deposit',
          status: 'user_transfer_pending',
          created_date: new Date().toISOString(),
          destination_address: body.destination_address,
          source_network: btc,
          source_token: btcToken,
          destination_network: rootstock,
          destination_token: rbtcToken,
          metadata: { reference_id: body.reference_id },
        },
        quote: { ...quote, receive_amount: '0.00096', min_receive_amount: '0.00095' },
        deposit_actions: [
          { type: 'manual_transfer', order: 1, network: btc, token: btcToken, to_address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', amount_in_base_units: '100000', call_data: null },
        ],
      };
      data = created;
    } else if (path.endsWith('/swaps')) data = created ? [created] : [];
    else data = created;
    await route.fulfill({ json: { data }, headers: { 'Access-Control-Allow-Origin': '*' } });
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
  await helperImportWallet(page, extensionId);
  await page.getByRole('button', { name: 'Swap', exact: true }).click();
  await page.getByLabel('Receive asset').selectOption('native:rootstock');
  await page.getByTestId('NativeSwapAmount').fill('0.001');
  await page.getByRole('button', { name: 'Compare quotes' }).click();
  await expect(page.getByLabel('Swap quote')).toContainText('Layerswap');
  await expect(page.getByLabel('Swap quote')).toContainText('0.00097');
  await page.getByLabel('Swap quote').screenshot({ path: test.info().outputPath('quote.png') });
  expect(created).toBeUndefined();
  await page.getByRole('button', { name: 'Other swap routes' }).click();
  await expect(page.getByTestId('swap-amount-input')).toBeVisible();
  await page.getByRole('button', { name: 'Compare native quotes' }).click();

  await page.goto(`chrome-extension://${extensionId}/popup.html#/home`);
  await page.getByText('Rootstock', { exact: true }).click();
  await page.goto(`chrome-extension://${extensionId}/popup.html#/receive`);
  await page.getByRole('button', { name: 'Receive from another network', exact: true }).click();
  await page.getByLabel('Deposit source').selectOption('BITCOIN_MAINNET:bitcoin');
  await page.getByLabel('Amount', { exact: true }).fill('0.001');
  await page.getByLabel('Refund address on the source network').fill('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4');
  await page.getByRole('button', { name: 'Review deposit' }).click();
  await page.getByRole('button', { name: 'Get deposit instructions' }).click();
  await expect(page.getByRole('alert')).toContainText('deposit quote changed');
  await expect(page.getByAltText('Deposit address QR code')).toHaveCount(0);
  await page.reload();
  await page.getByRole('button', { name: 'Receive from another network', exact: true }).click();
  await page.getByRole('button', { name: /0.001 BTC · Review updated terms/ }).click();
  await page.getByRole('button', { name: 'Get deposit instructions' }).click();
  await expect(page.getByLabel('Deposit instructions')).toContainText('Send exactly 0.001 BTC');
  await expect(page.getByAltText('Deposit address QR code')).toBeVisible();
  await page.getByLabel('Deposit instructions').screenshot({ path: test.info().outputPath('deposit.png') });
  await page.reload();
  await page.getByRole('button', { name: 'Receive from another network', exact: true }).click();
  await page.getByRole('button', { name: /0.001 BTC · Waiting for deposit/ }).click();
  await expect(page.getByLabel('Deposit instructions')).toContainText('Send exactly 0.001 BTC');
  const changed = created!.quote as typeof quote;
  changed.receive_amount = '0.00090';
  changed.min_receive_amount = '0.00089';
  await expect(page.getByRole('button', { name: /0.001 BTC · Review updated terms/ })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByAltText('Deposit address QR code')).toHaveCount(0);
  await page.getByRole('button', { name: /0.001 BTC · Review updated terms/ }).click();
  await expect(page.getByLabel('Deposit quote')).toContainText('0.00090');
  await page.getByRole('button', { name: 'Get deposit instructions' }).click();
  await expect(page.getByAltText('Deposit address QR code')).toBeVisible();
  const completed = created!.swap as { status: string; transactions?: unknown[] };
  completed.status = 'completed';
  completed.transactions = [{ type: 'output', status: 'completed', amount: '0.00091', network: rootstock, token: rbtcToken, transaction_hash: 'mock-payout' }];
  await expect(page.getByLabel('Deposit instructions')).toContainText('Received: 0.00091', { timeout: 30_000 });
  await expect(page.getByLabel('Deposit instructions')).toContainText('Minimum at review: 0.00089');
  await expect(page.getByAltText('Deposit address QR code')).toHaveCount(0);
  expect(signedRequests).toBe(0);
  expect(createCount).toBe(1);
});
