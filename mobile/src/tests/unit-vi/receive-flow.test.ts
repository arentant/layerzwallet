import { describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { create, ReactTestRenderer } from 'react-test-renderer';
import useSWR from 'swr';
import { useLayerswapDeposit } from '@shared/hooks/useLayerswapDeposit';
import { LayerswapTransferService } from '@shared/services/transfer-service-layerswap';
import { LayerswapApi } from '@shared/services/layerswap-api';
import { TransferServiceManager } from '@shared/services/transfer-service-manager';

vi.mock('swr', () => ({ default: vi.fn() }));

describe('Receive navigation during creation', () => {
  it('stays on the token picker when selecting again while the previous request settles', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const service = new LayerswapTransferService({ getItem: async () => '', setItem: async () => {} }, new LayerswapApi(''), false);
    const manager = new TransferServiceManager([service]);
    const source = { network: { name: 'BITCOIN_MAINNET', display_name: 'Bitcoin', type: 'bitcoin', tokens: [] }, token: { symbol: 'BTC', decimals: 8 } };
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const createDeposit = vi.spyOn(service, 'createVariableDeposit').mockImplementation(async () => {
      await pending;
      throw new Error('Fixture creation cancelled');
    });
    vi.mocked(useSWR).mockImplementation((key) => ({
      data: Array.isArray(key) && key[0] === 'layerswap-deposit-sources' ? { sources: [source], address: 'recipient' } : [],
      error: undefined,
      isLoading: false,
      isValidating: false,
      mutate: vi.fn(async () => {}),
    }));
    const background = {} as Parameters<typeof useLayerswapDeposit>[1];
    let flow!: ReturnType<typeof useLayerswapDeposit>;
    function Probe() {
      flow = useLayerswapDeposit(manager, background, 'native:rootstock', 0);
      return null;
    }
    let root!: ReactTestRenderer;
    await act(() => {
      root = create(createElement(Probe));
    });
    try {
      await act(() => flow.selectToken(source));
      expect(flow.stage).toBe('instructions');
      await act(() => flow.back());
      expect(flow.stage).toBe('token');
      await act(() => flow.selectToken(source));
      expect(flow.stage).toBe('token');
      expect(createDeposit).toHaveBeenCalledOnce();
      await act(async () => {
        finish();
        await pending;
      });
      expect(flow.stage).toBe('token');
      expect(flow.busy).toBe(false);
      expect(flow.session).toBeUndefined();
    } finally {
      finish();
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
