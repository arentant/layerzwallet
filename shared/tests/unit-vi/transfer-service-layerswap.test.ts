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
import { useTransferService } from '../../hooks/useTransferService';
import { TransferServiceManager } from '../../services/transfer-service-manager';

const btcToken = { symbol: 'BTC', asset: 'BTC', contract: 'bitcoin', decimals: 8 };
const evmToken = { symbol: 'RBTC', asset: 'RBTC', contract: '0x0000000000000000000000000000000000000000', decimals: 18 };
const btc: LayerswapNetwork = { name: 'BITCOIN_MAINNET', display_name: 'Bitcoin', type: 'bitcoin', tokens: [btcToken], token: btcToken };
const evm: LayerswapNetwork = { name: 'ROOTSTOCK_MAINNET', display_name: 'Rootstock', type: 'evm', chain_id: '30', tokens: [evmToken], token: evmToken };
const recipient = '0x1111111111111111111111111111111111111111';
const sourceAddress = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const quoteResponse = { requested_amount: '0.001', receive_amount: '0.00098', min_receive_amount: '0.00097', total_fee: '0.00001', slippage: '0.01', avg_completion_time: '00:02:30' };

function response(): LayerswapSwapResponse {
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
    swap: vi.fn(async () => structuredClone(result)),
    actions: vi.fn(async () => result.deposit_actions!),
    list: vi.fn(async () => [result.swap]),
  };
  const service = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
  return { storage, api, service, result };
}

beforeEach(() => vi.restoreAllMocks());

describe('Layerswap discovery and quoting', () => {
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
  it('keeps the provider registered for saved transfers when rollout is disabled', async () => {
    const { service, storage, result } = setup();
    const quote = await service.getQuote('native:bitcoin', 'native:rootstock', '0.001');
    const execution = await service.executeTransfer(quote, 0, recipient, sourceAddress);
    vi.stubEnv('EXPO_PUBLIC_LAYERSWAP_ENABLED', 'false');
    vi.stubEnv('EXPO_PUBLIC_LAYERSWAP_API_KEY', '');
    try {
      const manager = useTransferService(storage);
      const retired = manager.getService('Layerswap') as LayerswapTransferService;
      expect(retired).toBeInstanceOf(LayerswapTransferService);
      expect(retired.newTransfersEnabled).toBe(false);
      vi.spyOn(retired.api, 'swap').mockResolvedValue(result);
      expect(await retired.getOngoingTransfers(0)).toEqual([expect.objectContaining({ id: execution.id, status: 'waiting' })]);
      expect(await retired.getPreparedExecution(execution.id, 0)).toMatchObject({ id: execution.id });
      expect(retired.getSupportedPairs()).toEqual([]);
      await expect(retired.getQuote('native:bitcoin', 'native:rootstock', '0.001')).rejects.toThrow('disabled');
    } finally {
      vi.unstubAllEnvs();
    }
  });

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
