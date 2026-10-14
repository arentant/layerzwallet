import { useEffect, useRef, useState } from 'react';
import useSWR from 'swr';
import { getAssetInfo, isBitcoinOrEvmMainnetAsset } from '../models/asset-info';
import { AssetId } from '../types/asset';
import { IBackgroundCaller } from '../types/IBackgroundCaller';
import { LayerswapDepositQuote, LayerswapDepositSession, LayerswapSource } from '../types/layerswap';
import { LayerswapDepositQuoteChangedError, LayerswapTransferService } from '../services/transfer-service-layerswap';
import { TransferServiceManager } from '../services/transfer-service-manager';

interface DepositReview {
  quote?: LayerswapDepositQuote;
  session?: LayerswapDepositSession;
}

function getLayerswapService(manager: TransferServiceManager) {
  const provider = manager.getService('Layerswap');
  return provider instanceof LayerswapTransferService ? provider : undefined;
}

export function useLayerswapDepositSessions(manager: TransferServiceManager, account: number) {
  const service = getLayerswapService(manager);
  return useSWR(service ? ['layerswap-deposits', account] : null, () => service!.depositSessions(account), { refreshInterval: 10_000, revalidateOnFocus: true });
}

export function useLayerswapDepositAvailability(manager: TransferServiceManager, destination: AssetId | undefined, account: number) {
  const history = useLayerswapDepositSessions(manager, account);
  return !!destination && isBitcoinOrEvmMainnetAsset(destination) && (getLayerswapService(manager)?.newTransfersEnabled || !!history.data?.some((session) => session.destinationAsset === destination));
}

/** Receive-only UI state shared by mobile and web. Creation, validation and recovery live in the provider. */
export function useLayerswapDeposit(manager: TransferServiceManager, background: IBackgroundCaller, destination: AssetId, account: number) {
  const service = getLayerswapService(manager);
  const generation = useRef(0);
  const working = useRef(false);
  const [review, setReview] = useState<DepositReview>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const catalog = useSWR(
    service?.newTransfersEnabled ? ['layerswap-deposit-sources', destination, account] : null,
    async () => {
      const [sources, address] = await Promise.all([service!.depositSources(destination), background.getAddress(getAssetInfo(destination).network, account)]);
      return { sources, address };
    },
    { refreshInterval: 60_000 }
  );
  const history = useLayerswapDepositSessions(manager, account);

  const reset = () => {
    generation.current++;
    setReview({});
    setError('');
  };
  useEffect(() => {
    const pending = generation;
    pending.current++;
    setReview({});
    setError('');
    return () => {
      pending.current++;
    };
  }, [destination, account, service]);

  const run = async (action: () => Promise<DepositReview>) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    const current = generation.current;
    try {
      const next = await action();
      if (current === generation.current) setReview(next);
    } catch (e) {
      if (current === generation.current) {
        if (e instanceof LayerswapDepositQuoteChangedError) setReview({ quote: e.quote });
        setError(e instanceof Error ? e.message : 'Deposit failed');
      }
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  const fetchQuote = (source: LayerswapSource, amount: string) =>
    run(async () => {
      if (!service || !catalog.data) throw new Error('Deposit routes are still loading. Try again.');
      return { quote: await service.depositQuote(source, destination, catalog.data.address, amount) };
    });

  const create = (refundAddress: string) =>
    run(async () => {
      if (!service || !review.quote) throw new Error('Review a deposit quote first.');
      const session = await service.createDeposit(review.quote, account, refundAddress);
      void history.mutate().catch(() => {});
      return { session };
    });

  const open = (next: LayerswapDepositSession) =>
    run(async () => {
      if (!service || next.accountNumber !== account || next.destinationAsset !== destination) throw new Error('This deposit belongs to another pocket or asset.');
      return next.needsReview ? { quote: await service.preparedDepositQuote(next) } : { session: next };
    });
  return {
    canCreate: !!service?.newTransfersEnabled,
    sources: catalog.data?.sources || [],
    loading: catalog.isLoading,
    error: error || (catalog.error instanceof Error ? catalog.error.message : '') || (history.error instanceof Error ? history.error.message : ''),
    busy,
    quote: review.quote,
    session: review.session ? history.data?.find((s) => s.id === review.session!.id) || review.session : undefined,
    sessions: history.data || [],
    fetchQuote,
    create,
    reset,
    open,
  };
}
