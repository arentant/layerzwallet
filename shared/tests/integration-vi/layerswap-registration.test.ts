import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LayerswapApi, LayerswapNetwork, LayerswapSwapResponse } from '../../services/layerswap-api';
import { LayerswapTransferService } from '../../services/transfer-service-layerswap';
import { IStorage } from '../../types/IStorage';
import { useTransferService } from '../../hooks/useTransferService';

// Keep the real factory/provider wiring while excluding wallet SDK initialization.
vi.mock('../../class/wallets/ark-wallet', () => ({ ArkWallet: class {} }));
vi.mock('../../class/wallets/spark-wallet', () => ({ SparkWallet: class {} }));
vi.mock('../../services/transfer-service-atomiq', () => ({
  AtomiqTransferService: class {
    readonly name = 'Atomiq';
    getSupportedPairs() {
      return [];
    }
  },
}));

const btcToken = { symbol: 'BTC', asset: 'BTC', contract: 'bitcoin', decimals: 8 };
const evmToken = { symbol: 'RBTC', asset: 'RBTC', contract: '0x0000000000000000000000000000000000000000', decimals: 18 };
const btc: LayerswapNetwork = { name: 'BITCOIN_MAINNET', display_name: 'Bitcoin', type: 'bitcoin', tokens: [btcToken], token: btcToken };
const evm: LayerswapNetwork = { name: 'ROOTSTOCK_MAINNET', display_name: 'Rootstock', type: 'evm', chain_id: '30', tokens: [evmToken], token: evmToken };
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
    swap: vi.fn(async () => structuredClone(result)),
    actions: vi.fn(async () => result.deposit_actions!),
    list: vi.fn(async () => [result.swap]),
  };
  const service = new LayerswapTransferService(storage, api as unknown as LayerswapApi);
  return { storage, api, service, result };
}

beforeEach(() => vi.restoreAllMocks());

describe('Layerswap factory registration', () => {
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
});
