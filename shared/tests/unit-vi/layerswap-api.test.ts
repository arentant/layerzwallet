import { describe, expect, it, vi } from 'vitest';
import { LayerswapApi, LayerswapApiError, parseLayerswapJson } from '../../services/layerswap-api';

const route = { source_network: 'BITCOIN_MAINNET', source_token: 'BTC', destination_network: 'ROOTSTOCK_MAINNET', destination_token: 'RBTC', use_deposit_address: false };

describe('Layerswap API transport', () => {
  it('retains decimal lexemes and never changes numbers inside escaped strings', () => {
    expect(parseLayerswapJson('{"amount":1.000000000000000001,"large":9007199254740993,"address":"0x1234","text":"quote \\"123\\""}')).toEqual({
      amount: '1.000000000000000001',
      large: '9007199254740993',
      address: '0x1234',
      text: 'quote "123"',
    });
  });

  it('serializes an exact decimal amount as the API-required JSON number', async () => {
    const fetcher = vi.fn(async () => new Response('{"data":{"swap":{"id":"swap"}}}'));
    const api = new LayerswapApi('test-key', fetcher as typeof fetch);
    await api.create(route, '1.000000000000000001', 'recipient', 'refund', 'reference');
    const [url, options] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.layerswap.io/api/v2/swaps');
    expect(options.body).toContain('"amount":1.000000000000000001');
    expect(options.body).toContain('"refund_address":"refund"');
    expect(options.body).toContain('"use_gasless":false');
    expect(options.headers).toEqual({ 'X-LS-APIKEY': 'test-key', 'Content-Type': 'application/json' });
  });

  it('preserves quote precision and consistent funding flags in query parameters', async () => {
    const fetcher = vi.fn(async () => new Response('{"data":{"quote":{"receive_amount":0.123456789123456789}}}'));
    const api = new LayerswapApi('test-key', fetcher as typeof fetch);
    const quote = await api.quote(route, '0.100000000000000001');
    expect(quote.receive_amount).toBe('0.123456789123456789');
    const url = new URL((fetcher.mock.calls[0] as unknown as [string])[0]);
    expect(url.searchParams.get('amount')).toBe('0.100000000000000001');
    expect(url.searchParams.get('use_deposit_address')).toBe('false');
    expect(url.searchParams.get('refuel')).toBe('false');
  });

  it.each([
    ['', 400, 'Layerswap API error (400)'],
    ['{"error":{"code":"API_KEY_FORBIDDEN","message":"Forbidden"}}', 403, 'Forbidden'],
    ['<html>bad gateway</html>', 502, 'invalid response'],
  ])('handles empty and structured errors without retrying', async (body, status, message) => {
    const fetcher = vi.fn(async () => new Response(body, { status }));
    const api = new LayerswapApi('test-key', fetcher as typeof fetch);
    await expect(api.networks()).rejects.toThrow(message);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('retains Retry-After for polling backoff', async () => {
    const api = new LayerswapApi('test-key', vi.fn(async () => new Response('', { status: 429, headers: { 'Retry-After': '45' } })) as typeof fetch);
    try {
      await api.networks();
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(LayerswapApiError);
      expect((e as LayerswapApiError).retryAfterSeconds).toBe(45);
    }
  });

  it('creates an amountless deposit with only the selected route, recipient and recovery reference', async () => {
    const fetcher = vi.fn(async () => new Response('{"data":{"swap":{"id":"amountless"}}}'));
    const api = new LayerswapApi('test-key', fetcher as typeof fetch);
    await api.createDeposit({ ...route, source_address: 'must-not-leak' }, 'recipient', 'reference');
    const [, options] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(options.body as string);
    expect(body).toMatchObject({
      source_network: route.source_network,
      source_token: route.source_token,
      destination_network: route.destination_network,
      destination_token: route.destination_token,
      destination_address: 'recipient',
      reference_id: 'reference',
      use_deposit_address: true,
    });
    for (const key of ['amount', 'source_address', 'refund_address']) expect(body).not.toHaveProperty(key);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('preserves detailed-quote decimal precision, millisecond time and path ordering', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(
          '{"data":[{"min_amount":0.000000000000000001,"max_amount":9007199254740993,"avg_completion_milliseconds":150000,"total_percentage_fee":0.125,"path":[{"provider_name":"first","order":2},{"provider_name":"second","order":1}]}]}'
        )
    );
    const api = new LayerswapApi('test-key', fetcher as typeof fetch);
    const tiers = await api.detailedQuote({ ...route, use_deposit_address: true });
    expect(tiers[0]).toMatchObject({ min_amount: '0.000000000000000001', max_amount: '9007199254740993', avg_completion_milliseconds: '150000', total_percentage_fee: '0.125' });
    expect(tiers[0].path.map((step) => step.provider_name)).toEqual(['first', 'second']);
    const url = new URL((fetcher.mock.calls[0] as unknown as [string])[0]);
    expect(url.pathname).toBe('/api/v2/detailed_quote');
    expect(url.searchParams.get('use_deposit_address')).toBe('true');
    expect(url.searchParams.has('amount')).toBe(false);
  });

  it('unwraps list-swaps rows for creation recovery', async () => {
    const api = new LayerswapApi('test-key', vi.fn(async () => new Response('{"data":[{"swap":{"id":"recovered","metadata":{"reference_id":"ref"}},"quote":{}}]}')) as typeof fetch);
    expect(await api.list('recipient')).toEqual([{ id: 'recovered', metadata: { reference_id: 'ref' } }]);
  });

  it('fetches explorer history using the encoded wallet address as the path search parameter', async () => {
    const fetcher = vi.fn(async () => new Response('{"data":[{"swap":{"id":"restored"},"quote":{"receive_amount":0.123456789123456789}}]}'));
    const api = new LayerswapApi('test-key', fetcher as typeof fetch);
    const rows = await api.explorer('wallet/address?query#fragment');
    expect((fetcher.mock.calls[0] as unknown as [string])[0]).toBe('https://api.layerswap.io/api/v2/explorer/wallet%2Faddress%3Fquery%23fragment');
    expect(rows[0].quote?.receive_amount).toBe('0.123456789123456789');
    await expect(api.explorer('')).rejects.toThrow('wallet address');
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('times out requests and leaves swap creation unretried', async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn(
        (_url: string | URL | Request, options?: RequestInit) => new Promise<Response>((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
      );
      const api = new LayerswapApi('test-key', fetcher as typeof fetch);
      const result = expect(api.create(route, '0.1', 'recipient', 'refund', 'reference')).rejects.toThrow('aborted');
      await vi.advanceTimersByTimeAsync(15_000);
      await result;
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
