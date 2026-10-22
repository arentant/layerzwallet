import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import useSWR from 'swr';
import { useWalletTransferAvailability } from '@shared/hooks/useSupportedTransferPairs';
import { useLayerswapDeposit, useLayerswapDepositAvailability } from '@shared/hooks/useLayerswapDeposit';
import { LayerswapTransferService } from '@shared/services/transfer-service-layerswap';
import { LayerswapApi } from '@shared/services/layerswap-api';
import { TransferServiceManager } from '@shared/services/transfer-service-manager';
import { TransferExecution } from '@shared/types/transfer';

vi.mock('swr', () => ({ default: vi.fn() }));

function renderHookValue<T>(read: () => T): T {
  let value!: T;
  function Probe() {
    value = read();
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return value;
}

function provider() {
  return new LayerswapTransferService({ getItem: async () => '', setItem: async () => {} }, new LayerswapApi(''), false);
}

function execution(): TransferExecution {
  return {
    id: 'saved',
    type: 'deposit-address',
    serviceName: 'Layerswap',
    accountNumber: 0,
    sendAsset: 'native:bitcoin',
    receiveAsset: 'native:rootstock',
    sendAmount: '0.001',
    receiveAmount: '0.00098',
    createdAt: 0,
    updatedAt: 0,
    status: 'waiting',
  };
}

describe('saved transfer entry points', () => {
  beforeEach(() => {
    vi.mocked(useSWR).mockReset();
    vi.mocked(useSWR).mockReturnValue({ data: [], error: undefined, isLoading: false, isValidating: false, mutate: vi.fn() });
  });

  it('keeps native swap history reachable when no provider offers a new route', () => {
    const service = provider();
    service.getSupportedPairs = () => [];
    const manager = new TransferServiceManager([service]);
    // Capability discovery has no routes; the saved history supplies the entry point.
    vi.mocked(useSWR).mockImplementation((key) => ({ data: key === 'transfer-capabilities' ? [] : [execution()], error: undefined, isLoading: false, isValidating: false, mutate: vi.fn() }));
    expect(renderHookValue(() => useWalletTransferAvailability(manager, 'native:bitcoin', 0))).toEqual({ targets: [], hasSavedTransfers: true });
    expect(renderHookValue(() => useWalletTransferAvailability(manager, 'native:rootstock', 0)).hasSavedTransfers).toBe(false);
  });

  it('keeps saved incoming deposits reachable after rollout is disabled', () => {
    const service = new LayerswapTransferService({ getItem: async () => '', setItem: async () => {} }, new LayerswapApi(''), false);
    const manager = new TransferServiceManager([service]);
    vi.mocked(useSWR).mockReturnValue({ data: [{ destinationAsset: 'native:rootstock' }], error: undefined, isLoading: false, isValidating: false, mutate: vi.fn() });
    expect(renderHookValue(() => useLayerswapDepositAvailability(manager, 'native:rootstock', 0, {} as Parameters<typeof useLayerswapDepositAvailability>[3]))).toBe(true);
    expect(renderHookValue(() => useLayerswapDepositAvailability(manager, 'native:bitcoin', 0, {} as Parameters<typeof useLayerswapDepositAvailability>[3]))).toBe(false);
    expect(renderHookValue(() => useLayerswapDepositAvailability(manager, 'native:citrea_testnet', 0, {} as Parameters<typeof useLayerswapDepositAvailability>[3]))).toBe(false);
    expect(useSWR).toHaveBeenCalledWith(['layerswap-explorer-deposits', 'native:rootstock', 0], expect.any(Function), expect.any(Object));
  });

  it('does not expose a disabled provider when there are no saved sessions', () => {
    const service = new LayerswapTransferService({ getItem: async () => '', setItem: async () => {} }, new LayerswapApi(''), false);
    expect(renderHookValue(() => useLayerswapDepositAvailability(new TransferServiceManager([service]), 'native:rootstock', 1, {} as Parameters<typeof useLayerswapDepositAvailability>[3]))).toBe(
      false
    );
    expect(useSWR).toHaveBeenCalledWith(['layerswap-explorer-deposits', 'native:rootstock', 1], expect.any(Function), expect.any(Object));
  });
});

describe('Receive method selection', () => {
  it.each([
    { name: 'unsupported asset', destination: 'native:spark', enabled: true, sources: true, loading: false, failed: false, expectedStage: 'direct' },
    { name: 'disabled deposits', destination: 'native:bitcoin', enabled: false, sources: true, loading: false, failed: false, expectedStage: 'direct' },
    { name: 'no available routes', destination: 'native:bitcoin', enabled: true, sources: false, loading: false, failed: false, expectedStage: 'direct' },
    { name: 'available routes', destination: 'native:bitcoin', enabled: true, sources: true, loading: false, failed: false, expectedStage: 'method' },
    { name: 'pending discovery', destination: 'native:bitcoin', enabled: true, sources: false, loading: true, failed: false, expectedStage: 'method' },
    { name: 'failed discovery', destination: 'native:bitcoin', enabled: true, sources: false, loading: false, failed: true, expectedStage: 'method' },
    { name: 'cached routes after failure', destination: 'native:bitcoin', enabled: true, sources: true, loading: false, failed: true, expectedStage: 'method' },
  ] as const)('opens $expectedStage for $name', ({ destination, enabled, sources, loading, failed, expectedStage }) => {
    const service = new LayerswapTransferService({ getItem: async () => '', setItem: async () => {} }, new LayerswapApi(''), enabled);
    const availableSources = [{ network: { name: 'ETHEREUM_MAINNET', display_name: 'Ethereum', type: 'evm', tokens: [] }, token: { symbol: 'ETH', decimals: 18 } }];
    vi.mocked(useSWR).mockImplementation((key) =>
      Array.isArray(key) && key[0] === 'layerswap-deposit-sources'
        ? {
            data: !sources && (loading || failed) ? undefined : { sources: sources ? availableSources : [], address: 'recipient' },
            error: failed ? new Error('Discovery failed') : undefined,
            isLoading: loading,
            isValidating: loading,
            mutate: vi.fn(),
          }
        : { data: [], error: undefined, isLoading: false, isValidating: false, mutate: vi.fn() }
    );
    const flow = renderHookValue(() => useLayerswapDeposit(new TransferServiceManager([service]), {} as Parameters<typeof useLayerswapDeposit>[1], destination, 0));
    expect(flow.stage).toBe(expectedStage);
    expect(flow.sameNetworkOnly).toBe(expectedStage === 'direct');
  });
});

describe('Receive network discovery errors', () => {
  it.each([true, false])('keeps cached choices usable=%s and retries discovery', (cached) => {
    const service = new LayerswapTransferService({ getItem: async () => '', setItem: async () => {} }, new LayerswapApi(''), true);
    const manager = new TransferServiceManager([service]);
    const retryCatalog = vi.fn(async () => {});
    const retryHistory = vi.fn(async () => {});
    const sources = [{ network: { name: 'ETHEREUM_MAINNET', display_name: 'Ethereum', type: 'evm', tokens: [] }, token: { symbol: 'ETH', decimals: 18 } }];
    vi.mocked(useSWR).mockImplementation((key) =>
      Array.isArray(key) && key[0] === 'layerswap-deposit-sources'
        ? { data: cached ? { sources, address: 'recipient' } : undefined, error: new Error('Route not found'), isLoading: false, isValidating: false, mutate: retryCatalog }
        : { data: [], error: undefined, isLoading: false, isValidating: false, mutate: retryHistory }
    );
    const flow = renderHookValue(() => useLayerswapDeposit(manager, {} as Parameters<typeof useLayerswapDeposit>[1], 'native:bitcoin', 0));
    expect(flow.unavailableReason).toBe(cached ? '' : 'Could not discover deposit routes. Retry to check availability.');
    expect(flow.sources).toEqual(cached ? sources : []);
    expect(flow.error).toBe(cached ? 'Could not refresh networks. You can still choose from the available networks below.' : 'Could not load deposit networks. Please try again.');
    flow.retry();
    expect(retryCatalog).toHaveBeenCalledOnce();
    expect(retryHistory).not.toHaveBeenCalled();
  });

  it('retries pending-deposit tracking separately from network discovery', () => {
    const service = provider();
    const retryCatalog = vi.fn(async () => {});
    const retryHistory = vi.fn(async () => {});
    vi.mocked(useSWR).mockImplementation((key) =>
      Array.isArray(key) && key[0] === 'layerswap-explorer-deposits'
        ? { data: [], error: new Error('Route not found'), isLoading: false, isValidating: false, mutate: retryHistory }
        : { data: undefined, error: undefined, isLoading: false, isValidating: false, mutate: retryCatalog }
    );
    const flow = renderHookValue(() => useLayerswapDeposit(new TransferServiceManager([service]), {} as Parameters<typeof useLayerswapDeposit>[1], 'native:bitcoin', 0));
    expect(flow.error).toBe('Could not load deposit history from Layerswap. Please try again.');
    flow.retry();
    expect(retryHistory).toHaveBeenCalledOnce();
    expect(retryCatalog).not.toHaveBeenCalled();
  });
});

describe('Receive explorer history', () => {
  it('searches using the selected pocket receiving address even when new deposits are disabled', async () => {
    vi.mocked(useSWR).mockClear();
    const service = provider();
    const depositHistory = vi.spyOn(service, 'depositHistory').mockResolvedValue([]);
    const getAddress = vi.fn(async () => 'pocket-seven-address');
    vi.mocked(useSWR).mockReturnValue({ data: [], error: undefined, isLoading: false, isValidating: false, mutate: vi.fn() });
    renderHookValue(() => useLayerswapDeposit(new TransferServiceManager([service]), { getAddress } as unknown as Parameters<typeof useLayerswapDeposit>[1], 'native:rootstock', 7));
    const historyCall = vi.mocked(useSWR).mock.calls.find(([key]) => Array.isArray(key) && key[0] === 'layerswap-explorer-deposits');
    expect(historyCall?.[0]).toEqual(['layerswap-explorer-deposits', 'native:rootstock', 7]);
    await (historyCall![1] as () => Promise<unknown>)();
    expect(getAddress).toHaveBeenCalledWith('rootstock', 7);
    expect(depositHistory).toHaveBeenCalledWith(7, 'native:rootstock', 'pocket-seven-address');
  });
});
