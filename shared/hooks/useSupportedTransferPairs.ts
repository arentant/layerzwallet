import useSWR from 'swr';
import { TransferServiceManager } from '../services/transfer-service-manager';
import { getWalletTransferTargets } from '../services/transfer-capabilities';
import { AssetId } from '../types/asset';
import { isBitcoinOrEvmMainnetAsset } from '../models/asset-info';

/** A separate React hook: the existing service factory is also called outside React by MCP. */
export function useSupportedTransferPairs(manager: TransferServiceManager) {
  const result = useSWR(
    'transfer-capabilities',
    async () => {
      await manager.refreshCapabilities();
      return manager.getSupportedPairs();
    },
    { refreshInterval: 60_000, revalidateOnFocus: true }
  );
  return { pairs: result.data || manager.getSupportedPairs(), isLoading: result.isLoading, refresh: result.mutate };
}

export function useWalletTransferTargets(manager: TransferServiceManager, send: AssetId | undefined) {
  const { pairs } = useSupportedTransferPairs(manager);
  return getWalletTransferTargets(pairs, send);
}

export function useWalletTransferHistory(manager: TransferServiceManager, account: number) {
  return useSWR(['native-transfer-history', account], () => manager.getOngoingTransfers(account), { refreshInterval: 10_000 });
}

/** Keep saved transfers reachable even when their provider stops offering new routes. */
export function useWalletTransferAvailability(manager: TransferServiceManager, send: AssetId | undefined, account: number) {
  const targets = useWalletTransferTargets(manager, send);
  const history = useWalletTransferHistory(manager, account);
  const hasSavedTransfers = !!send && isBitcoinOrEvmMainnetAsset(send) && !!history.data?.some((execution) => execution.sendAsset === send && isBitcoinOrEvmMainnetAsset(execution.receiveAsset));
  return { targets, hasSavedTransfers };
}
