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

  it('unwraps list-swaps rows for creation recovery', async () => {
    const api = new LayerswapApi('test-key', vi.fn(async () => new Response('{"data":[{"swap":{"id":"recovered","metadata":{"reference_id":"ref"}},"quote":{}}]}')) as typeof fetch);
    expect(await api.list('recipient')).toEqual([{ id: 'recovered', metadata: { reference_id: 'ref' } }]);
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
