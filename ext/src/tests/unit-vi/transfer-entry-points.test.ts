import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import useSWR from 'swr';
import { useWalletTransferAvailability } from '@shared/hooks/useSupportedTransferPairs';
import { useLayerswapDepositAvailability } from '@shared/hooks/useLayerswapDeposit';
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
    expect(renderHookValue(() => useLayerswapDepositAvailability(manager, 'native:rootstock', 0))).toBe(true);
    expect(renderHookValue(() => useLayerswapDepositAvailability(manager, 'native:bitcoin', 0))).toBe(false);
    expect(renderHookValue(() => useLayerswapDepositAvailability(manager, 'native:citrea_testnet', 0))).toBe(false);
    expect(useSWR).toHaveBeenCalledWith(['layerswap-deposits', 0], expect.any(Function), expect.any(Object));
  });

  it('does not expose a disabled provider when there are no saved sessions', () => {
    const service = new LayerswapTransferService({ getItem: async () => '', setItem: async () => {} }, new LayerswapApi(''), false);
    expect(renderHookValue(() => useLayerswapDepositAvailability(new TransferServiceManager([service]), 'native:rootstock', 1))).toBe(false);
    expect(useSWR).toHaveBeenCalledWith(['layerswap-deposits', 1], expect.any(Function), expect.any(Object));
  });
});
