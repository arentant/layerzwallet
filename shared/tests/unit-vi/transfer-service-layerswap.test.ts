import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LayerswapApi, LayerswapApiError, LayerswapNetwork, LayerswapSwapResponse } from '../../services/layerswap-api';
import {
  encodeLayerswapBitcoinMemo,
  findLayerswapAsset,
  LayerswapQuoteChangedError,
  LayerswapDepositQuoteChangedError,
  LayerswapTransferService,
  layerswapDurationSeconds,
  layerswapStatus,
} from '../../services/transfer-service-layerswap';
import { isBitcoinOrEvmMainnetAsset } from '../../models/asset-info';
import { IStorage } from '../../types/IStorage';
import { LayerswapExecution } from '../../types/layerswap';
import { ITransferService, isActiveStatus, TransferQuote } from '../../types/transfer';
import { TransferServiceManager } from '../../services/transfer-service-manager';

const btcToken = { symbol: 'BTC', asset: 'BTC', contract: 'bitcoin', decimals: 8 };
const evmToken = { symbol: 'RBTC', asset: 'RBTC', contract: '0x0000000000000000000000000000000000000000', decimals: 18 };
const btc: LayerswapNetwork = { name: 'BITCOIN_MAINNET', display_name: 'Bitcoin', type: 'bitcoin', tokens: [btcToken], token: btcToken, deposit_methods: ['deposit_address', 'wallet'] };
const evm: LayerswapNetwork = {
  name: 'ROOTSTOCK_MAINNET',
  display_name: 'Rootstock',
  type: 'evm',
  chain_id: '30',
  tokens: [evmToken],
  token: evmToken,
  deposit_methods: ['deposit_address', 'wallet'],
};
const recipient = '0x1111111111111111111111111111111111111111';
const sourceAddress = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const quoteResponse = { requested_amount: '0.001', receive_amount: '0.00098', min_receive_amount: '0.00097', total_fee: '0.00001', slippage: '0.01', avg_completion_time: '00:02:30' };

function response(): LayerswapSwapResponse & { quote: typeof quoteResponse } {
  return {
    swap: {
      id: 'swap-1',
      status: 'user_transfer_pending',
      created_date: new Date().toISOString(),
      destination_address: recipient,
      source_network: btc,
      source_token: btcToken,
      destination_network: evm,
      destination_token: evmToken,
    },
    quote: { ...quoteResponse },
    deposit_actions: [{ type: 'transfer', order: 1, to_address: sourceAddress, amount_in_base_units: '100000', call_data: '9007199254740993;', network: btc, token: btcToken }],
  };
}

function setup() {
  const data = new Map<string, string>();
  const storage: IStorage = {
    getItem: async (key) => data.get(key) || '',
    setItem: async (key, value) => {
      data.set(key, value);
    },
  };
  const result = response();
  const api = {
    networks: vi.fn(async () => [btc, evm]),
    sources: vi.fn(async (_network: string, _token: string, _manual: boolean) => [btc, evm]),
    limits: vi.fn(async () => ({ min_amount: '0.0001', max_amount: '1' })),
    quote: vi.fn(async () => ({ ...quoteResponse })),
    create: vi.fn(async (_route, _amount, _destination, _refund, reference) => {
      result.swap.metadata = { reference_id: reference };
      return structuredClone(result);
    }),
    swap: vi.fn(async (): Promise<LayerswapSwapResponse> => structuredClone(result)),
    actions: vi.fn(async () => result.deposit_actions!),
    list: vi.fn(async () => [result.swap]),
  };
  const service = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
  return { storage, api, service, result };
}

beforeEach(() => vi.restoreAllMocks());

describe('Layerswap discovery and quoting', () => {
  it('retains cached routes when all source requests fail during a refresh', async () => {
    const { service, api } = setup();
    await service.refreshCapabilities();
    const pairs = service.getSupportedPairs();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    api.sources.mockRejectedValue(new Error('Sources unavailable'));
    await service.refreshCapabilities();
    expect(service.getSupportedPairs()).toEqual(pairs);
    await expect(service.getQuote('native:bitcoin', 'native:rootstock', '0.001')).resolves.toMatchObject({ serviceName: 'Layerswap' });
  });

  it('retains only failed destinations while applying successful route removals', async () => {
    const { service, api } = setup();
    await service.refreshCapabilities();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    api.sources.mockImplementation(async (network) => {
      if (network === evm.name) throw new Error('Sources unavailable');
      return [];
    });
    await service.refreshCapabilities();
    expect(service.getSupportedPairs()).toEqual([{ sendAssetId: 'native:bitcoin', receiveAssetId: 'native:rootstock' }]);
  });

  it('does not retain routes for assets removed from the network catalog', async () => {
    const { service, api } = setup();
    await service.refreshCapabilities();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    api.networks.mockResolvedValue([evm]);
    api.sources.mockRejectedValue(new Error('Sources unavailable'));
    await service.refreshCapabilities();
    expect(service.getSupportedPairs()).toEqual([]);
  });

  it('does not block an existing provider while rediscovering a known unsupported route', async () => {
    const { api, service } = setup();
    api.sources.mockResolvedValue([]);
    await service.refreshCapabilities();
    let finish!: () => void;
    api.networks.mockImplementationOnce(() => new Promise((done) => (finish = () => done([btc, evm]))));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    const quote: TransferQuote = {
      id: 'existing',
      sendAsset: 'native:bitcoin',
      receiveAsset: 'native:rootstock',
      sendAmount: '0.001',
      receiveAmount: '0.0009',
      serviceName: 'Existing',
      rate: '0.9',
      fee: '0',
      feeTicker: 'BTC',
      estimatedTime: 100,
      expiresAt: Math.floor(Date.now() / 1000) + 60,
    };
    const existing: ITransferService = {
      name: 'Existing',
      getSupportedPairs: () => [{ sendAssetId: 'native:bitcoin', receiveAssetId: 'native:rootstock' }],
      getQuote: vi.fn(async () => quote),
      executeTransfer: vi.fn(),
      commitTransfer: vi.fn(),
      getOngoingTransfers: vi.fn(async () => []),
      getTimelineSteps: () => [],
    };
    const manager = new TransferServiceManager([service, existing]);
    const discovery = manager.refreshCapabilities();
    try {
      let returned = false;
      const pending = manager.getQuote('native:bitcoin', 'native:rootstock', '0.001').then((result) => {
        returned = true;
        return result;
      });
      await vi.waitFor(() => expect(returned).toBe(true));
      expect((await pending).serviceName).toBe('Existing');
      expect(api.quote).not.toHaveBeenCalled();
    } finally {
      finish();
      await discovery;
      clock.mockRestore();
    }
  });

  it('quotes supported routes while background discovery is pending and retains them if discovery fails', async () => {
    const { api, service } = setup();
    await service.refreshCapabilities();
    let fail!: () => void;
    api.networks.mockImplementationOnce(() => new Promise((_done, reject) => (fail = () => reject(new Error('Discovery unavailable')))));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    const manager = new TransferServiceManager([service]);
    const discovery = manager.refreshCapabilities();
    try {
      let returned = false;
      const pending = manager.getQuote('native:bitcoin', 'native:rootstock', '0.001').then((result) => {
        returned = true;
        return result;
      });
      await vi.waitFor(() => expect(returned).toBe(true));
      expect((await pending).serviceName).toBe('Layerswap');
    } finally {
      fail();
      await discovery;
      clock.mockRestore();
    }
    expect(service.getSupportedPairs()).toHaveLength(2);
  });

  it('maps mainnet networks by chain identity and excludes aliases/testnets/foreign assets', () => {
    expect(findLayerswapAsset('native:rootstock', [evm])?.token.symbol).toBe('RBTC');
    expect(findLayerswapAsset('native:bitcoin', [btc])?.network.name).toBe('BITCOIN_MAINNET');
    expect(findLayerswapAsset('native:rootstock', [{ ...evm, chain_id: '1' }])).toBeUndefined();
    expect(findLayerswapAsset('native:bitcoin', [{ ...btc, name: 'BITCOIN_TESTNET' }])).toBeUndefined();
    expect(isBitcoinOrEvmMainnetAsset('native:spark')).toBe(false);
    expect(isBitcoinOrEvmMainnetAsset('native:citrea_testnet')).toBe(false);
  });

  it('discovers directional routes rather than assuming a cross product', async () => {
    const { api, service } = setup();
    api.sources.mockImplementation(async (network) => (network === btc.name ? [] : [btc]));
    await service.refreshCapabilities();
    expect(service.getSupportedPairs()).toEqual([{ sendAssetId: 'native:bitcoin', receiveAssetId: 'native:rootstock' }]);
    expect(api.sources).toHaveBeenCalledWith(evm.name, evmToken.asset, false);
    await expect(service.getQuote('native:rootstock', 'native:bitcoin', '0.001')).rejects.toThrow('No Layerswap route');
  });

  it('normalizes provider fee, minimum receive, exact amounts, and duration', async () => {
    const { service } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    expect(quote).toMatchObject({ fee: '0.00001', feeBaseUnits: '1000', feeTicker: 'BTC', minimumReceiveAmount: '0.00097', estimatedTime: 150 });
    expect(quote.expiresAt - Math.floor(Date.now() / 1000)).toBe(60);
    expect(layerswapDurationSeconds('1.02:03:04.5')).toBe(93785);
  });

  it('keeps successful route discovery when another destination fails', async () => {
    const { api, service } = setup();
    api.sources.mockImplementation(async (network) => {
      if (network === btc.name) throw new Error('offline');
      return [btc];
    });
    await service.refreshCapabilities();
    expect(service.getSupportedPairs()).toHaveLength(1);
  });
});

describe('Layerswap funding and recovery', () => {
  it('revalidates unchanged payments when only display metadata changes', async () => {
    const { service, result } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    const execution = await service.executeTransfer(quote, 0, recipient, sourceAddress);
    result.deposit_actions![0].token = { ...btcToken, price_in_usd: '100001', logo: 'updated.svg' };
    result.deposit_actions![0].network = { ...btc, display_name: 'Updated Bitcoin', logo: 'network.svg' };
    await expect(service.revalidate(execution, quote)).resolves.toBeUndefined();
  });

  it('still requires another review when the Bitcoin payment memo changes', async () => {
    const { service, result } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    const execution = await service.executeTransfer(quote, 0, recipient, sourceAddress);
    result.deposit_actions![0].call_data = '12345;';
    await expect(service.revalidate(execution, quote)).rejects.toBeInstanceOf(LayerswapQuoteChangedError);
  });

  it.each(['expires_at', 'close_date'])('rejects funding after %s passes within the quote lifetime', async (field) => {
    const { service, result } = setup();
    const expiry = new Date(Date.now() + 1000).toISOString();
    if (field === 'expires_at') result.deposit_actions![0].expires_at = expiry;
    else result.swap.close_date = expiry;
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    const execution = await service.executeTransfer(quote, 0, recipient, sourceAddress);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
    expect(quote.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
    await expect(service.revalidate(execution, quote)).rejects.toThrow('expired');
    if (field === 'expires_at') expect(() => service.fundingRequest(execution)).toThrow('expired');
  });

  it.each([{ expires_at: 'invalid' }, { expires_at: '' }, { expires_at: new Date(0).toISOString() }, { status: 'completed' }, { step: 'sign' }])(
    'rejects unavailable outgoing funding instructions: %j',
    async (fields) => {
      const { service, result } = setup();
      Object.assign(result.deposit_actions![0], fields);
      const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
      await expect(service.executeTransfer(quote, 0, recipient, sourceAddress)).rejects.toThrow();
    }
  );

  it('blocks new transfers while preserving prepared funding and interrupted-creation recovery', async () => {
    const { service, storage, api, result } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    api.create.mockRejectedValueOnce(new Error('Creation response lost'));
    await expect(service.executeTransfer(quote, 0, recipient, sourceAddress)).rejects.toThrow('lost');
    result.swap.metadata = { reference_id: quote.id };
    const retired = new LayerswapTransferService(storage, api as unknown as LayerswapApi, false);
    api.networks.mockClear();
    await retired.refreshCapabilities();
    expect(await retired.depositSources('native:rootstock')).toEqual([]);
    await expect(retired.getPairInfo('native:bitcoin', 'native:rootstock')).rejects.toThrow('disabled');
    await expect(retired.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001')).rejects.toThrow('disabled');
    await expect(retired.executeTransfer({ ...quote, id: 'new' }, 0, recipient, sourceAddress)).rejects.toThrow('disabled');
    const [recovered] = await retired.getOngoingTransfers(0);
    expect(recovered.id).toBe('swap-1');
    expect(retired.fundingRequest(recovered).opReturnHex).toBeTruthy();
    await retired.revalidate(recovered, await retired.preparedQuote(recovered));
    await retired.saveSignedTransaction(recovered, { rawTransaction: 'saved-payment', transactionHash: 'saved-hash' });
    expect((await retired.getPreparedExecution(recovered.id, 0)).signedTransaction?.rawTransaction).toBe('saved-payment');
    expect(api.create).toHaveBeenCalledOnce();
    expect(api.networks).not.toHaveBeenCalled();
  });

  it('rejects conflicting signed bytes without changing the persisted payment', async () => {
    const { service } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    const execution = await service.executeTransfer(quote, 0, recipient, sourceAddress);
    const stale = structuredClone(execution);
    const signed = { rawTransaction: 'first-payment', transactionHash: 'first-hash' };
    await service.saveSignedTransaction(execution, signed);
    await expect(service.saveSignedTransaction(stale, { rawTransaction: 'second-payment', transactionHash: 'second-hash' })).rejects.toThrow('different signed deposit');
    expect(stale.signedTransaction).toEqual(signed);
    await expect(service.commitTransfer({ ...execution, signedTransaction: { rawTransaction: 'second-payment', transactionHash: 'second-hash' } })).rejects.toThrow('different signed deposit');
    expect((await service.getPreparedExecution(execution.id, 0)).signedTransaction).toEqual(signed);
  });

  it('does not leave unpersisted signed bytes in memory when storage fails', async () => {
    const { service, storage } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    const execution = await service.executeTransfer(quote, 0, recipient, sourceAddress);
    vi.spyOn(storage, 'setItem').mockRejectedValueOnce(new Error('storage failed'));
    await expect(service.saveSignedTransaction(execution, { rawTransaction: 'unpersisted', transactionHash: 'hash' })).rejects.toThrow('storage failed');
    expect(execution.signedTransaction).toBeUndefined();
    expect((await service.getPreparedExecution(execution.id, 0)).signedTransaction).toBeUndefined();
  });

  it('does not let a stale confirmation erase funding already detected by a poll', async () => {
    const { service, result } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    const execution = await service.executeTransfer(quote, 0, recipient, sourceAddress);
    const stale = structuredClone(execution);
    result.swap.status = 'ls_transfer_pending';
    await service.refreshTransferStatus(execution.id, 0);
    await service.commitTransfer(stale);
    expect(stale.status).toBe('pending');
    expect((await service.getPreparedExecution(execution.id, 0)).status).toBe('pending');
    await expect(service.saveSignedTransaction(stale, { rawTransaction: 'second-payment', transactionHash: 'second-hash' })).rejects.toThrow('already funded');
  });

  it('stops recovery after a definitive creation rejection and requires a new quote', async () => {
    const { service, storage, api } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    api.create.mockRejectedValueOnce(new LayerswapApiError('Route unavailable', 400));
    await expect(service.executeTransfer(quote, 0, recipient, sourceAddress)).rejects.toThrow('Route unavailable');
    const restarted = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    expect(await restarted.getOngoingTransfers(0)).toEqual([]);
    expect(await restarted.depositSessions(0)).toEqual([]);
    await expect(restarted.executeTransfer(quote, 0, recipient, sourceAddress)).rejects.toThrow('new quote');
    expect(api.list).not.toHaveBeenCalled();
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('persists recovery backoff across restarts without re-posting an ambiguous creation', async () => {
    const { service, storage, api } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    api.create.mockRejectedValueOnce(new Error('timeout'));
    api.list.mockResolvedValue([]);
    await expect(service.executeTransfer(quote, 0, recipient, sourceAddress)).rejects.toThrow('timeout');
    await service.getOngoingTransfers(0);
    expect(api.list).toHaveBeenCalledTimes(1);
    const restarted = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    await restarted.depositSessions(0);
    expect(api.list).toHaveBeenCalledTimes(1);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 21_000);
    try {
      await restarted.getOngoingTransfers(0);
      expect(api.list).toHaveBeenCalledTimes(2);
      expect(api.create).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('bounds resolved history while keeping active and ambiguous records', async () => {
    const { service, storage, api } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    await service.executeTransfer(quote, 0, recipient, sourceAddress);
    const key = '@layerz/layerswap/mainnet/0';
    const [template] = JSON.parse(await storage.getItem(key));
    const time = Math.floor(Date.now() / 1000);
    const recent = Array.from({ length: 105 }, (_, i) => ({
      ...template,
      referenceId: `recent-${i}`,
      resolvedAt: time - i,
      execution: { ...template.execution, id: `recent-${i}`, status: 'completed' },
    }));
    const active = { ...template, referenceId: 'active', execution: { ...template.execution, id: 'active', status: 'confirming' } };
    const ambiguous = { ...template, referenceId: 'ambiguous', quoteId: 'ambiguous', reviewedQuote: { ...template.reviewedQuote, id: 'ambiguous' }, response: undefined, execution: undefined };
    const expired = { ...template, referenceId: 'old', resolvedAt: time - 8 * 86400, execution: { ...template.execution, id: 'old', status: 'completed' } };
    const rejected = { ...template, referenceId: 'rejected', execution: undefined, response: undefined, creationRejected: 'Rejected', resolvedAt: time - 8 * 86400 };
    await storage.setItem(key, JSON.stringify([...recent, active, ambiguous, expired, rejected]));
    api.list.mockResolvedValue([]);
    api.swap.mockRejectedValue(new Error('offline'));
    await service.getOngoingTransfers(0);
    const retained = JSON.parse(await storage.getItem(key));
    expect(retained).toHaveLength(102);
    expect(retained.map((r: { referenceId: string }) => r.referenceId)).toContain('active');
    expect(retained.map((r: { referenceId: string }) => r.referenceId)).toContain('ambiguous');
    expect(retained.map((r: { referenceId: string }) => r.referenceId)).not.toContain('old');
    expect(retained.map((r: { referenceId: string }) => r.referenceId)).not.toContain('rejected');
  });
  it('persists before creation and reuses a prepared swap after restart', async () => {
    const { api, service, storage } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    const execution = await service.executeTransfer(quote, 2, recipient, sourceAddress);
    expect(service.fundingRequest(execution).opReturnHex).toBe(Buffer.from('20000000000001;').toString('hex'));
    const restarted = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    expect((await restarted.executeTransfer(quote, 2, recipient, sourceAddress)).id).toBe(execution.id);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(await restarted.getOngoingTransfers(0)).toEqual([]);
  });

  it('does not create a second swap for concurrent preparation', async () => {
    const { api, service } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    const executions = await Promise.all([service.executeTransfer(quote, 0, recipient, sourceAddress), service.executeTransfer(quote, 0, recipient, sourceAddress)]);
    expect(executions[0].id).toBe(executions[1].id);
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('coordinates creation across independent provider instances sharing storage', async () => {
    const { api, service, storage } = setup();
    const other = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    const [left, right] = await Promise.all([service.executeTransfer(quote, 0, recipient, sourceAddress), other.executeTransfer(quote, 0, recipient, sourceAddress)]);
    expect(left.id).toBe(right.id);
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('recovers an ambiguous POST by reference id and never retries creation blindly', async () => {
    const { api, service, storage, result } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    api.create.mockImplementationOnce(async (_route, _amount, _destination, _refund, reference) => {
      result.swap.metadata = { reference_id: reference };
      throw new Error('timeout');
    });
    await expect(service.executeTransfer(quote, 0, recipient, sourceAddress)).rejects.toThrow('timeout');
    const restarted = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    const recovered = await restarted.executeTransfer(quote, 0, recipient, sourceAddress);
    expect(recovered.id).toBe('swap-1');
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('recovers a creation journal after restart without an in-memory quote', async () => {
    const { api, service, storage, result } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    api.create.mockImplementationOnce(async (_route, _amount, _destination, _refund, reference) => {
      result.swap.metadata = { reference_id: reference };
      throw new Error('timeout');
    });
    await expect(service.executeTransfer(quote, 0, recipient, sourceAddress)).rejects.toThrow();
    const restarted = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    const records = await restarted.getOngoingTransfers(0);
    expect(records[0].id).toBe('swap-1');
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('does not erase signed transaction bytes when a stale poll finishes later', async () => {
    const { service, api, result } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    const execution = await service.executeTransfer(quote, 0, recipient, sourceAddress);
    let resolve!: (response: LayerswapSwapResponse) => void;
    api.swap.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    const polling = service.refreshTransferStatus(execution.id, 0);
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
    execution.signedTransaction = { rawTransaction: 'signed', transactionHash: 'hash' };
    await service.commitTransfer(execution);
    resolve(structuredClone(result));
    await polling;
    expect((await service.getOngoingTransfers(0))[0].signedTransaction).toEqual(execution.signedTransaction);
  });

  it('requires a new review before creating a changed or expired quote', async () => {
    const { api, service } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    api.quote.mockResolvedValue({ ...quoteResponse, receive_amount: '0.0009', min_receive_amount: '0.00089' });
    await expect(service.executeTransfer(quote, 0, recipient, sourceAddress)).rejects.toBeInstanceOf(LayerswapQuoteChangedError);
    await expect(service.executeTransfer({ ...quote, expiresAt: 0 }, 0, recipient, sourceAddress)).rejects.toThrow('expired');
    expect(api.create).not.toHaveBeenCalled();
  });

  it('preserves a changed prepared swap while requiring a second review', async () => {
    const { service, result, api } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    const execution = await service.executeTransfer(quote, 0, recipient, sourceAddress);
    result.quote.receive_amount = '0.0009';
    result.quote.min_receive_amount = '0.00089';
    await expect(service.revalidate(execution)).rejects.toBeInstanceOf(LayerswapQuoteChangedError);
    expect((await service.preparedQuote(execution)).receiveAmount).toBe('0.0009');
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('requires another review when creation or a concurrent poll changes the fee', async () => {
    const { service, result } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    result.quote.total_fee = '0.00002';
    await expect(service.executeTransfer(quote, 0, recipient, sourceAddress)).rejects.toBeInstanceOf(LayerswapQuoteChangedError);
    const execution = (await service.getOngoingTransfers(0))[0];
    const reviewed = await service.preparedQuote(execution);
    result.quote.total_fee = '0.00003';
    await service.refreshTransferStatus(execution.id, 0);
    await expect(service.revalidate(execution, reviewed)).rejects.toBeInstanceOf(LayerswapQuoteChangedError);
  });

  it('rejects mismatched amounts, chains, and unsupported action types', async () => {
    const { service } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    const execution = await service.executeTransfer(quote, 0, recipient, sourceAddress);
    const action = execution.depositActions![0];
    const fundingRequest = (depositActions: LayerswapExecution['depositActions']) => {
      const candidate: LayerswapExecution = { ...execution, depositActions };
      return service.fundingRequest(candidate);
    };
    expect(() => fundingRequest([{ ...action, amount_in_base_units: '99999' }])).toThrow('amount');
    expect(() => fundingRequest([{ ...action, network: evm }])).toThrow('instructions');
    expect(() => fundingRequest([{ ...action, type: 'sign_typed_data' }])).toThrow('not supported');
  });

  it('keeps refunds active and preserves failure and transaction details', async () => {
    const { service, result } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    const execution = await service.executeTransfer(quote, 0, recipient, sourceAddress);
    result.swap.status = 'pending_refund';
    result.swap.fail_reason = 'Liquidity unavailable';
    result.swap.transactions = [{ type: 'refund', transaction_hash: 'refund-hash' }];
    const refreshed = await service.refreshTransferStatus(execution.id, 0);
    expect(refreshed).toMatchObject({ status: 'refunding', failureReason: 'Liquidity unavailable', transactionHashes: ['refund-hash'] });
    expect(isActiveStatus(refreshed.status)).toBe(true);
    expect(layerswapStatus('refunded')).toBe('refunded');
    result.swap.fail_reason = null;
    result.swap.transactions = [];
    result.swap.status = 'refunded';
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_001);
    expect(await service.refreshTransferStatus(execution.id, 0)).toMatchObject({ status: 'refunded', failureReason: 'Liquidity unavailable', transactionHashes: ['refund-hash'] });
  });

  it('rejects malformed or oversized Bitcoin memo data without losing large integer precision', () => {
    expect(encodeLayerswapBitcoinMemo('9007199254740993;tail')).toBe(Buffer.from('20000000000001;tail').toString('hex'));
    expect(() => encodeLayerswapBitcoinMemo('abc;')).toThrow('Invalid');
    expect(() => encodeLayerswapBitcoinMemo(`1;${'a'.repeat(80)}`)).toThrow('80 bytes');
  });
});

describe('Layerswap external deposits', () => {
  it.each([true, false])('resumes previously saved expiry only when it was locally inferred: %s', async (localExpiry) => {
    const { service, api, storage, result } = setup();
    result.deposit_actions![0] = { ...result.deposit_actions![0], type: 'manual_transfer', call_data: null };
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    await service.createDeposit(quote, 0, sourceAddress);
    const key = '@layerz/layerswap/mainnet/0';
    const records = JSON.parse(await storage.getItem(key));
    records[0].session.status = 'expired';
    records[0].response.swap.status = localExpiry ? 'user_transfer_pending' : 'expired';
    records[0].response.swap.close_date = new Date(Date.now() - 1000).toISOString();
    records[0].resolvedAt = Math.floor(Date.now() / 1000) - 8 * 86400;
    await storage.setItem(key, JSON.stringify(records));
    api.swap.mockRejectedValueOnce(new Error('Offline'));
    const restarted = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    const sessions = await restarted.depositSessions(0);
    if (localExpiry) {
      expect(sessions[0]).toMatchObject({ status: 'waiting', needsReview: true });
      result.swap.status = 'completed';
      const retry = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
      expect((await retry.depositSessions(0))[0].status).toBe('completed');
    } else {
      expect(sessions).toEqual([]);
      expect(api.swap).not.toHaveBeenCalled();
    }
  });

  it.each(['completed', 'pending_refund'])('keeps locally expired deposits tracked through restart until %s', async (status) => {
    const { service, api, storage, result } = setup();
    result.deposit_actions![0] = { ...result.deposit_actions![0], type: 'manual_transfer', call_data: null };
    result.swap.close_date = new Date(Date.now() + 1000).toISOString();
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    await service.createDeposit(quote, 0, sourceAddress);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
    expect((await service.depositSessions(0))[0]).toMatchObject({ status: 'waiting', needsReview: true });
    result.swap.status = status;
    api.swap.mockClear();
    const restarted = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    expect((await restarted.depositSessions(0))[0]).toMatchObject({ status: layerswapStatus(status), needsReview: false });
    expect(api.swap).toHaveBeenCalledOnce();
  });

  it('does not require another fixed-deposit review for display metadata changes', async () => {
    const { service, result } = setup();
    result.deposit_actions![0] = { ...result.deposit_actions![0], type: 'manual_transfer', call_data: null };
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    await service.createDeposit(quote, 0, sourceAddress);
    result.deposit_actions![0].token = { ...btcToken, price_in_usd: '100001', logo: 'updated.svg' };
    expect((await service.depositSessions(0))[0].needsReview).toBe(false);
  });

  it('tracks and reviews saved incoming deposits after rollout is disabled without creating another swap', async () => {
    const { service, storage, api, result } = setup();
    result.deposit_actions![0] = { ...result.deposit_actions![0], type: 'manual_transfer', call_data: null };
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    await service.createDeposit(quote, 0, sourceAddress);
    result.quote.receive_amount = '0.00080';
    result.quote.min_receive_amount = '0.00079';
    const retired = new LayerswapTransferService(storage, api as unknown as LayerswapApi, false);
    const [session] = await retired.depositSessions(0);
    expect(session).toMatchObject({ id: 'swap-1', needsReview: true, receiveAmount: '0.00080' });
    const updated = await retired.preparedDepositQuote(session);
    const reviewed = await retired.createDeposit(updated, 0, sourceAddress);
    expect(reviewed).toMatchObject({ needsReview: false, minimumReceiveAmount: '0.00079' });
    await expect(retired.createDeposit({ ...updated, id: 'new' }, 0, sourceAddress)).rejects.toThrow('disabled');
    result.swap.status = 'completed';
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11_000);
    try {
      expect((await retired.depositSessions(0))[0].status).toBe('completed');
    } finally {
      clock.mockRestore();
    }
    expect(api.create).toHaveBeenCalledOnce();
  });

  it('preserves a newer accepted review when another window finishes an older poll', async () => {
    const { service, storage, api, result } = setup();
    result.deposit_actions![0] = { ...result.deposit_actions![0], type: 'manual_transfer', call_data: null };
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    await service.createDeposit(quote, 0, sourceAddress);
    result.quote.receive_amount = '0.00080';
    result.quote.min_receive_amount = '0.00079';
    const [changed] = await service.depositSessions(0);
    const updated = await service.preparedDepositQuote(changed);
    const oldResponse = structuredClone(result);
    oldResponse.quote = { ...quoteResponse };
    let release!: (value: LayerswapSwapResponse) => void;
    let requested!: () => void;
    const started = new Promise<void>((resolve) => {
      requested = resolve;
    });
    api.swap.mockImplementationOnce(async () => {
      requested();
      return new Promise<LayerswapSwapResponse>((resolve) => {
        release = resolve;
      });
    });
    const anotherWindow = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    const polling = anotherWindow.depositSessions(0);
    await started;
    const accepted = await service.createDeposit(updated, 0, sourceAddress);
    expect(accepted).toMatchObject({ receiveAmount: '0.00080', needsReview: false });
    release(oldResponse);
    const [afterPoll] = await polling;
    expect(afterPoll).toMatchObject({ receiveAmount: '0.00080', reviewedMinimumReceiveAmount: '0.00079', needsReview: false });
    expect((await anotherWindow.preparedDepositQuote(afterPoll)).quote.receive_amount).toBe('0.00080');
    expect((await service.depositSessions(0))[0]).toMatchObject({ receiveAmount: '0.00080', needsReview: false });
  });

  it.each(['ls_transfer_pending', 'pending_refund', 'completed'])('does not restore waiting instructions after another window detects %s', async (status) => {
    const { service, storage, api, result } = setup();
    result.deposit_actions![0] = { ...result.deposit_actions![0], type: 'manual_transfer', call_data: null };
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    await service.createDeposit(quote, 0, sourceAddress);
    const oldResponse = structuredClone(result);
    let release!: (value: LayerswapSwapResponse) => void;
    let requested!: () => void;
    const started = new Promise<void>((resolve) => {
      requested = resolve;
    });
    api.swap.mockImplementationOnce(async () => {
      requested();
      return new Promise<LayerswapSwapResponse>((resolve) => {
        release = resolve;
      });
    });
    const polling = service.depositSessions(0);
    await started;
    result.swap.status = status;
    const anotherWindow = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    const [funded] = await anotherWindow.depositSessions(0);
    expect(funded.status).toBe(layerswapStatus(status));
    release(oldResponse);
    const [afterPoll] = await polling;
    expect(afterPoll.status).toBe(funded.status);
    expect((await service.depositSessions(0))[0].status).toBe(funded.status);
  });

  it('keeps incoming funding status monotonic even when a subsequent API response regresses', async () => {
    const { service, storage, api, result } = setup();
    result.deposit_actions![0] = { ...result.deposit_actions![0], type: 'manual_transfer', call_data: null };
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    await service.createDeposit(quote, 0, sourceAddress);
    result.swap.status = 'ls_transfer_pending';
    expect((await service.depositSessions(0))[0].status).toBe('pending');
    result.swap.status = 'user_transfer_pending';
    const restarted = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    expect((await restarted.depositSessions(0))[0].status).toBe('pending');
  });

  it.each(['amount', 'network', 'quote', 'route', 'actions'])('invalidates cached instructions after invalid %s data and requires review after recovery', async (field) => {
    const { service, storage, api, result } = setup();
    result.deposit_actions![0] = { ...result.deposit_actions![0], type: 'manual_transfer', call_data: null };
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    await service.createDeposit(quote, 0, sourceAddress);
    const valid = structuredClone(result);
    if (field === 'amount') result.deposit_actions![0].amount_in_base_units = '100001';
    if (field === 'network') result.deposit_actions![0].network = evm;
    if (field === 'quote') result.quote.receive_amount = 'invalid';
    if (field === 'route') result.swap.destination_address = '0x2222222222222222222222222222222222222222';
    if (field === 'actions') result.deposit_actions = [];
    const [invalid] = await service.depositSessions(0);
    expect(invalid).toMatchObject({ status: 'waiting', needsReview: true });
    // An API outage after restart must not resurrect the previously approved QR.
    api.swap.mockRejectedValueOnce(new Error('offline'));
    const restarted = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    expect((await restarted.depositSessions(0))[0].needsReview).toBe(true);
    Object.assign(result, valid);
    const recovered = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    const [waiting] = await recovered.depositSessions(0);
    expect(waiting.needsReview).toBe(true);
    const review = await recovered.preparedDepositQuote(waiting);
    expect((await recovered.createDeposit(review, 0, sourceAddress)).needsReview).toBe(false);
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('retains approved instructions during a transport failure', async () => {
    const { service, api, result } = setup();
    result.deposit_actions![0] = { ...result.deposit_actions![0], type: 'manual_transfer', call_data: null };
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    await service.createDeposit(quote, 0, sourceAddress);
    api.swap.mockRejectedValueOnce(new Error('offline'));
    expect((await service.depositSessions(0))[0]).toMatchObject({ status: 'waiting', needsReview: false });
  });

  it('does not let an older valid poll erase a newer instruction validation failure', async () => {
    const { service, storage, api, result } = setup();
    result.deposit_actions![0] = { ...result.deposit_actions![0], type: 'manual_transfer', call_data: null };
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    await service.createDeposit(quote, 0, sourceAddress);
    const oldResponse = structuredClone(result);
    let release!: (value: LayerswapSwapResponse) => void;
    let requested!: () => void;
    const started = new Promise<void>((resolve) => {
      requested = resolve;
    });
    api.swap.mockImplementationOnce(async () => {
      requested();
      return new Promise<LayerswapSwapResponse>((resolve) => {
        release = resolve;
      });
    });
    const polling = service.depositSessions(0);
    await started;
    result.deposit_actions![0].amount_in_base_units = '100001';
    const anotherWindow = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    expect((await anotherWindow.depositSessions(0))[0].needsReview).toBe(true);
    release(oldResponse);
    expect((await polling)[0].needsReview).toBe(true);
    expect((await service.depositSessions(0))[0].needsReview).toBe(true);
  });

  it('refreshes persisted incoming sessions that predate record versioning', async () => {
    const { service, storage, api, result } = setup();
    result.deposit_actions![0] = { ...result.deposit_actions![0], type: 'manual_transfer', call_data: null };
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    await service.createDeposit(quote, 0, sourceAddress);
    const key = '@layerz/layerswap/mainnet/0';
    const records = JSON.parse(await storage.getItem(key));
    delete records[0].revision;
    await storage.setItem(key, JSON.stringify(records));
    result.swap.status = 'ls_transfer_pending';
    const restarted = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    expect((await restarted.depositSessions(0))[0].status).toBe('pending');
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('creates manual instructions without needing a Layerz source balance', async () => {
    const { api, service, result } = setup();
    result.deposit_actions![0] = { ...result.deposit_actions![0], type: 'manual_transfer', call_data: null };
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    const session = await service.createDeposit(quote, 3, sourceAddress);
    expect(session).toMatchObject({ amount: '0.001', accountNumber: 3, destinationAsset: 'native:rootstock', status: 'waiting' });
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ use_deposit_address: true }), '0.001', recipient, sourceAddress, quote.id);
    await service.createDeposit(quote, 3, sourceAddress);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(await service.depositSessions(0)).toEqual([]);
  });

  it('validates source-chain refund address and limits before exposing instructions', async () => {
    const { service, api } = setup();
    await expect(service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '2')).rejects.toThrow('between');
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    await expect(service.createDeposit(quote, 0, recipient)).rejects.toThrow('Bitcoin mainnet refund');
    expect(api.create).not.toHaveBeenCalled();
  });

  it('rejects non-manual deposit actions before showing a QR code', async () => {
    const { service } = setup();
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    await expect(service.createDeposit(quote, 0, sourceAddress)).rejects.toThrow('compatible');
  });

  it('retains a changed prepared deposit for explicit review after restart', async () => {
    const { service, storage, api, result } = setup();
    result.deposit_actions![0] = { ...result.deposit_actions![0], type: 'manual_transfer', call_data: null };
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    result.quote.receive_amount = '0.0009';
    result.quote.min_receive_amount = '0.00089';
    await expect(service.createDeposit(quote, 0, sourceAddress)).rejects.toBeInstanceOf(LayerswapDepositQuoteChangedError);
    const restarted = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    const pending = (await restarted.depositSessions(0))[0];
    expect(pending.needsReview).toBe(true);
    const review = await restarted.preparedDepositQuote(pending);
    expect(review.quote.receive_amount).toBe('0.0009');
    expect((await restarted.createDeposit(review, 0, sourceAddress)).needsReview).toBe(false);
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('validates recovered instructions after an interrupted creation', async () => {
    const { service, storage, api, result } = setup();
    result.deposit_actions![0] = { ...result.deposit_actions![0], type: 'manual_transfer', call_data: null };
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    api.create.mockImplementationOnce(async (_route, _amount, _destination, _refund, reference) => {
      result.swap.metadata = { reference_id: reference };
      throw new Error('timeout');
    });
    await expect(service.createDeposit(quote, 0, sourceAddress)).rejects.toThrow('timeout');
    result.deposit_actions![0].amount_in_base_units = '100001';
    const restarted = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
    expect(await restarted.depositSessions(0)).toEqual([]);
    result.deposit_actions![0].amount_in_base_units = '100000';
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 21_000);
    try {
      expect((await restarted.depositSessions(0))[0].amount).toBe('0.001');
    } finally {
      clock.mockRestore();
    }
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('refreshes incoming terms and requires review before showing changed waiting instructions', async () => {
    const { service, result } = setup();
    result.deposit_actions![0] = { ...result.deposit_actions![0], type: 'manual_transfer', call_data: null };
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    await service.createDeposit(quote, 0, sourceAddress);
    result.quote.receive_amount = '0.00080';
    result.quote.min_receive_amount = '0.00079';
    const [session] = await service.depositSessions(0);
    expect(session).toMatchObject({ receiveAmount: '0.00080', minimumReceiveAmount: '0.00079', reviewedMinimumReceiveAmount: '0.00097', needsReview: true });
    const updated = await service.preparedDepositQuote(session);
    expect(updated.quote.receive_amount).toBe('0.00080');
    const reviewed = await service.createDeposit(updated, 0, sourceAddress);
    expect(reviewed).toMatchObject({ needsReview: false, reviewedMinimumReceiveAmount: '0.00079' });
  });

  it('updates completed incoming amounts and uses the matching destination payout', async () => {
    const { service, result } = setup();
    result.deposit_actions![0] = { ...result.deposit_actions![0], type: 'manual_transfer', call_data: null };
    const quote = await service.depositQuote({ network: btc, token: btcToken }, 'native:rootstock', recipient, '0.001');
    await service.createDeposit(quote, 0, sourceAddress);
    result.swap.status = 'completed';
    result.quote.receive_amount = '0.00080';
    result.quote.min_receive_amount = '0.00079';
    result.swap.transactions = [
      { type: 'output', status: 'completed', amount: '0.00081', network: evm, token: evmToken, transaction_hash: 'payout' },
      { type: 'refund', status: 'completed', amount: '0.5', network: btc, token: btcToken, transaction_hash: 'refund' },
    ];
    const [session] = await service.depositSessions(0);
    expect(session).toMatchObject({
      status: 'completed',
      receiveAmount: '0.00080',
      minimumReceiveAmount: '0.00079',
      reviewedMinimumReceiveAmount: '0.00097',
      settledAmount: '0.00081',
      needsReview: false,
    });
    expect((await service.preparedDepositQuote(session)).quote.receive_amount).toBe('0.00080');
  });
});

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

function variableSetup() {
  const base = setup();
  const { quote: _quote, ...result } = base.result;
  result.deposit_actions = [{ type: 'manual_transfer', to_address: sourceAddress, network: btc, token: btcToken }];
  const api = Object.assign(base.api, {
    detailedQuote: vi.fn(async () => [structuredClone(tier)]),
    createDeposit: vi.fn(async (_route, _destination, reference) => {
      result.swap.metadata = { reference_id: reference };
      return structuredClone(result);
    }),
  });
  api.swap.mockImplementation(async () => structuredClone(result) as LayerswapSwapResponse & { quote: typeof quoteResponse });
  api.actions.mockImplementation(async () => structuredClone(result.deposit_actions!));
  api.list.mockImplementation(async () => [result.swap]);
  return { ...base, api, result };
}

async function variableDeposit(fixture: ReturnType<typeof variableSetup>) {
  return fixture.service.createVariableDeposit({ network: btc, token: btcToken }, 'native:rootstock', recipient, 0);
}

describe('Layerswap variable-amount manual deposits', () => {
  it('accepts amountless responses and persists before POST without invoking the outgoing contract', async () => {
    const fixture = variableSetup();
    fixture.api.createDeposit.mockImplementationOnce(async (_route, _destination, reference) => {
      const rows = JSON.parse(await fixture.storage.getItem('@layerz/layerswap/mainnet/0'));
      expect(rows[0]).toMatchObject({ amountMode: 'variable', referenceId: reference, destinationAddress: recipient });
      return structuredClone(fixture.result);
    });
    const session = await variableDeposit(fixture);
    expect(session).toMatchObject({ amountMode: 'variable', amount: '', status: 'waiting', needsReview: false, tiers: [tier] });
    expect(fixture.api.create).not.toHaveBeenCalled();
    expect(fixture.api.quote).not.toHaveBeenCalled();
  });

  it('uses the deposit address when an amountless response includes an estimated amount', async () => {
    const fixture = variableSetup();
    fixture.result.deposit_actions![0] = { ...fixture.result.deposit_actions![0], step: 'deposit', status: 'action_required', amount_in_base_units: '8307', call_data: null };
    const session = await variableDeposit(fixture);
    expect(session).toMatchObject({ amountMode: 'variable', amount: '', needsReview: false });
    expect(session.actions[0].to_address).toBe(sourceAddress);
    fixture.result.deposit_actions![0].amount_in_base_units = '8223';
    const restarted = new LayerswapTransferService(fixture.storage, fixture.api as unknown as LayerswapApi);
    expect((await restarted.depositSessions(0))[0]).toMatchObject({ amount: '', needsReview: false, status: 'waiting' });
    expect(fixture.api.createDeposit).toHaveBeenCalledTimes(1);
    expect(fixture.api.create).not.toHaveBeenCalled();
  });

  it('recovers an existing deposit rejected before session creation without another POST', async () => {
    const fixture = variableSetup();
    fixture.result.deposit_actions![0].amount_in_base_units = '8307';
    await variableDeposit(fixture);
    // Prior versions persisted the successful response, then rejected it before saving a session.
    const key = '@layerz/layerswap/mainnet/0';
    const records = JSON.parse((await fixture.storage.getItem(key))!);
    delete records[0].session;
    await fixture.storage.setItem(key, JSON.stringify(records));
    const restarted = new LayerswapTransferService(fixture.storage, fixture.api as unknown as LayerswapApi);
    expect((await restarted.depositSessions(0))[0]).toMatchObject({ amountMode: 'variable', amount: '', needsReview: false });
    expect(fixture.api.createDeposit).toHaveBeenCalledTimes(1);
  });

  it('discovers external Solana and Tron sources without adding signing eligibility', async () => {
    const fixture = variableSetup();
    const solana: LayerswapNetwork = {
      name: 'SOLANA_MAINNET',
      type: 'solana',
      display_name: 'Solana',
      logo: 'solana.svg',
      tokens: [{ symbol: 'SOL', decimals: 9, logo: 'sol.svg' }],
      deposit_methods: ['deposit_address'],
    };
    const tron: LayerswapNetwork = { name: 'TRON_MAINNET', type: 'tron', display_name: 'Tron', tokens: [{ symbol: 'TRX', decimals: 6 }], deposit_methods: ['deposit_address'] };
    fixture.api.sources.mockImplementation(async (_network, _token, manual) => {
      if (!manual) throw new Error('Outgoing discovery must not run');
      return [solana, tron, { ...solana, name: 'SOLANA_TESTNET' }];
    });
    const sources = await fixture.service.depositSources('native:rootstock');
    expect(sources.map((source) => source.network.name)).toEqual(['SOLANA_MAINNET', 'TRON_MAINNET']);
    expect(sources[0].token.logo).toBe('sol.svg');
    expect(fixture.service.getSupportedPairs()).toEqual([]);
  });

  it.each([{ depositMethods: ['wallet'] }, { depositMethods: [] }, { depositMethods: undefined }])(
    'excludes sources without deposit-address support ($depositMethods) and rejects their creation',
    async ({ depositMethods }) => {
      const fixture = variableSetup();
      const token = { symbol: 'STRK', decimals: 18 };
      const network: LayerswapNetwork = { name: 'STARKNET_MAINNET', display_name: 'Starknet', type: 'starknet', tokens: [token], deposit_methods: depositMethods };
      fixture.api.sources.mockResolvedValue([btc, network]);
      expect((await fixture.service.depositSources('native:rootstock')).map((source) => source.network.name)).toEqual(['BITCOIN_MAINNET']);
      await expect(fixture.service.createVariableDeposit({ network, token }, 'native:rootstock', recipient, 0)).rejects.toThrow('This deposit route is unavailable');
      expect(fixture.api.detailedQuote).not.toHaveBeenCalled();
      expect(fixture.api.createDeposit).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['solana', 'SOLANA_MAINNET', 'SOL', '11111111111111111111111111111111'],
    ['tron', 'TRON_MAINNET', 'TRX', 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb'],
  ])('creates manual deposits from external %s without a Layerz wallet', async (type, name, symbol, address) => {
    const fixture = variableSetup();
    const token = { symbol, asset: symbol, decimals: 9 };
    const network: LayerswapNetwork = { name, display_name: type, type, tokens: [token], deposit_methods: ['deposit_address'] };
    fixture.api.sources.mockResolvedValue([network]);
    fixture.result.swap.source_network = network;
    fixture.result.swap.source_token = token;
    fixture.result.deposit_actions = [{ type: 'manual_transfer', to_address: address, network, token }];
    const session = await fixture.service.createVariableDeposit({ network, token }, 'native:rootstock', recipient, 0);
    expect(session.actions[0].to_address).toBe(address);
    expect(fixture.api.create).not.toHaveBeenCalled();
    expect(fixture.service.getSupportedPairs()).toEqual([]);
  });

  it('distinguishes unsupported destinations from failed discovery and never creates a deposit', async () => {
    const fixture = variableSetup();
    expect(await fixture.service.depositSources('native:spark')).toEqual([]);
    await expect(fixture.service.createVariableDeposit({ network: btc, token: btcToken }, 'native:spark', recipient, 0)).rejects.toThrow('unavailable');
    expect(fixture.api.createDeposit).not.toHaveBeenCalled();
    fixture.api.sources.mockRejectedValue(new Error('Discovery failed'));
    await expect(fixture.service.depositSources('native:rootstock')).rejects.toThrow('Discovery failed');
  });

  it.each(['type', 'amount', 'network', 'token', 'recipient', 'calldata', 'address', 'expiry', 'step', 'status'])('rejects incompatible %s instructions', async (kind) => {
    const fixture = variableSetup();
    const action = fixture.result.deposit_actions![0];
    if (kind === 'type') action.type = 'transfer';
    if (kind === 'amount') action.amount_in_base_units = 'invalid';
    if (kind === 'network') action.network = evm;
    if (kind === 'token') action.token = { ...btcToken, decimals: 18 };
    if (kind === 'recipient') fixture.result.swap.destination_address = '0x2222222222222222222222222222222222222222';
    if (kind === 'calldata') action.call_data = 'send data';
    if (kind === 'address') action.to_address = 'invalid';
    if (kind === 'expiry') action.expires_at = new Date(Date.now() - 1000).toISOString();
    if (kind === 'step') action.step = 'sign';
    if (kind === 'status') action.status = 'completed';
    await expect(variableDeposit(fixture)).rejects.toThrow();
    expect(fixture.api.createDeposit).toHaveBeenCalledTimes(1);
  });

  it('locks duplicate requests across provider instances and reopens after restart', async () => {
    const fixture = variableSetup();
    const another = new LayerswapTransferService(fixture.storage, fixture.api as unknown as LayerswapApi);
    const [first, second] = await Promise.all([variableDeposit(fixture), another.createVariableDeposit({ network: btc, token: btcToken }, 'native:rootstock', recipient, 0)]);
    expect(first.id).toBe(second.id);
    const restarted = new LayerswapTransferService(fixture.storage, fixture.api as unknown as LayerswapApi, false);
    expect((await restarted.depositSessions(0))[0]).toMatchObject({ amountMode: 'variable', needsReview: false });
    expect(fixture.api.createDeposit).toHaveBeenCalledTimes(1);
  });

  it('recovers an ambiguous POST by reference after restart without a second creation', async () => {
    const fixture = variableSetup();
    fixture.api.createDeposit.mockImplementationOnce(async (_route, _destination, reference) => {
      fixture.result.swap.metadata = { reference_id: reference };
      throw new Error('Connection lost');
    });
    await expect(variableDeposit(fixture)).rejects.toThrow('Connection lost');
    const restarted = new LayerswapTransferService(fixture.storage, fixture.api as unknown as LayerswapApi, false);
    expect((await restarted.depositSessions(0))[0]).toMatchObject({ amountMode: 'variable', needsReview: false });
    expect(fixture.api.createDeposit).toHaveBeenCalledTimes(1);
  });

  it('never retries an unreconciled ambiguous POST even after selecting the route again', async () => {
    const fixture = variableSetup();
    fixture.api.createDeposit.mockRejectedValue(new Error('Lost response'));
    fixture.api.list.mockResolvedValue([]);
    await expect(variableDeposit(fixture)).rejects.toThrow('Lost response');
    await expect(variableDeposit(fixture)).rejects.toThrow('no second swap');
    expect(fixture.api.createDeposit).toHaveBeenCalledTimes(1);
  });

  it('refreshes fee tiers without hiding instructions, including when refresh fails', async () => {
    const fixture = variableSetup();
    const session = await variableDeposit(fixture);
    fixture.api.detailedQuote.mockResolvedValue([{ ...tier, total_fixed_fee_in_source: '0.000002' }]);
    expect((await fixture.service.refreshDepositDetails(session))[0].total_fixed_fee_in_source).toBe('0.000002');
    expect((await fixture.service.depositSessions(0))[0]).toMatchObject({ needsReview: false, actions: session.actions });
    fixture.api.detailedQuote.mockRejectedValue(new Error('Fee service unavailable'));
    await expect(fixture.service.refreshDepositDetails(session)).rejects.toThrow('Fee service unavailable');
    expect((await fixture.service.depositSessions(0))[0]).toMatchObject({ needsReview: false, actions: session.actions });
  });

  it.each(['changed', 'expired', 'funded', 'unsupported'])('suspends instructions for %s funding state', async (state) => {
    const fixture = variableSetup();
    await variableDeposit(fixture);
    if (state === 'changed') fixture.result.deposit_actions![0].to_address = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
    if (state === 'expired') fixture.result.swap.close_date = new Date(Date.now() - 1000).toISOString();
    if (state === 'funded') fixture.result.swap.transactions = [{ type: 'input', status: 'pending', transaction_hash: 'funding', amount: '0.001', network: btc, token: btcToken }];
    if (state === 'unsupported') fixture.result.deposit_actions![0].type = 'approve';
    const session = (await fixture.service.depositSessions(0))[0];
    if (state === 'changed' || state === 'unsupported' || state === 'expired') expect(session).toMatchObject({ status: 'waiting', needsReview: true });
    else expect(session.status).toBe('confirming');
  });

  it('keeps instructions visible when only display metadata or token prices change', async () => {
    const fixture = variableSetup();
    await variableDeposit(fixture);
    fixture.result.deposit_actions![0].token = { ...btcToken, price_in_usd: '100000', logo: 'updated.svg' };
    fixture.result.deposit_actions![0].status = 'action_required';
    expect((await fixture.service.depositSessions(0))[0].needsReview).toBe(false);
  });

  it('hides expired cached instructions even while the provider is offline', async () => {
    const fixture = variableSetup();
    fixture.result.deposit_actions![0].expires_at = new Date(Date.now() + 1000).toISOString();
    await variableDeposit(fixture);
    fixture.api.swap.mockRejectedValue(new Error('Offline'));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
    try {
      expect((await fixture.service.depositSessions(0))[0]).toMatchObject({ needsReview: true, failureReason: expect.stringContaining('expired') });
    } finally {
      clock.mockRestore();
    }
  });

  it('sorts tiers by amount without merging fees from different tiers', async () => {
    const fixture = variableSetup();
    fixture.api.detailedQuote.mockResolvedValue([{ ...tier, min_amount: '0.5', total_fixed_fee_in_source: '0.0000001' }, tier]);
    const session = await variableDeposit(fixture);
    expect(session.tiers?.map((item) => item.total_fixed_fee_in_source)).toEqual(['0.000001', '0.0000001']);
  });
});

describe('Layerswap explorer deposit history', () => {
  it('restores history without local records and scopes by receiving address, network and token', async () => {
    const { service, api, storage } = setup();
    const restored = response();
    restored.swap.status = 'completed';
    restored.swap.transactions = [
      { type: 'output', status: 'completed', transaction_hash: 'payout', amount: '0.00091', to: recipient, network: evm, token: evmToken },
      {
        type: 'output',
        status: 'completed',
        transaction_hash: 'other-token',
        amount: '10',
        to: recipient,
        network: evm,
        token: { ...evmToken, contract: '0x2222222222222222222222222222222222222222' },
      },
    ];
    const otherPocket = structuredClone(restored);
    otherPocket.swap.id = 'another-pocket';
    otherPocket.swap.destination_address = '0x2222222222222222222222222222222222222222';
    const otherToken = structuredClone(restored);
    otherToken.swap.id = 'another-token';
    otherToken.swap.destination_token = { ...evmToken, contract: '0x2222222222222222222222222222222222222222' };
    const otherNetwork = structuredClone(restored);
    otherNetwork.swap.id = 'another-network';
    otherNetwork.swap.destination_network = { ...evm, name: 'ETHEREUM_MAINNET', chain_id: '1' };
    const explorer = vi.fn(async () => [restored, otherPocket, otherToken, otherNetwork, restored]);
    Object.assign(api, { explorer });
    const history = await service.depositHistory(2, 'native:rootstock', recipient.toUpperCase().replace('0X', '0x'));
    expect(explorer).toHaveBeenCalledWith(recipient.toUpperCase().replace('0X', '0x'));
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ id: 'swap-1', accountNumber: 2, status: 'completed', settledAmount: '0.00091', historyOnly: true, actions: [] });
    expect(await storage.getItem('@layerz/layerswap/mainnet/2')).toBe('');
  });

  it('does not treat explorer-only waiting deposits as payment instructions', async () => {
    const { service, api } = setup();
    Object.assign(api, { explorer: vi.fn(async () => [response()]) });
    const [session] = await service.depositHistory(0, 'native:rootstock', recipient);
    expect(session).toMatchObject({ status: 'waiting', historyOnly: true, actions: [] });
    expect(api.create).not.toHaveBeenCalled();
    expect(api.actions).not.toHaveBeenCalled();
  });

  it.each([true, false])('keeps validated local payment instructions reachable when indexed=%s', async (indexed) => {
    const fixture = variableSetup();
    const original = await variableDeposit(fixture);
    Object.assign(fixture.api, { explorer: vi.fn(async () => (indexed ? [structuredClone(fixture.result)] : [])) });
    const history = await fixture.service.depositHistory(0, 'native:rootstock', recipient);
    expect(history).toHaveLength(1);
    expect(history[0].id).toBe(original.id);
    expect(history[0].historyOnly).toBeFalsy();
    expect(history[0].actions).toEqual(original.actions);
    expect(fixture.api.createDeposit).toHaveBeenCalledOnce();
  });

  it('does not reuse local payment instructions when the explorer source differs', async () => {
    const fixture = variableSetup();
    await variableDeposit(fixture);
    const changed = structuredClone(fixture.result);
    changed.swap.source_network = evm;
    changed.swap.source_token = evmToken;
    Object.assign(fixture.api, { explorer: vi.fn(async () => [changed]) });
    const [session] = await fixture.service.depositHistory(0, 'native:rootstock', recipient);
    expect(session.historyOnly).toBe(true);
    expect(session.actions).toEqual([]);
  });

  it('surfaces explorer failures instead of presenting an empty history', async () => {
    const { service, api } = setup();
    Object.assign(api, {
      explorer: vi.fn(async () => {
        throw new Error('Explorer unavailable');
      }),
    });
    await expect(service.depositHistory(0, 'native:rootstock', recipient)).rejects.toThrow('Explorer unavailable');
  });
});
