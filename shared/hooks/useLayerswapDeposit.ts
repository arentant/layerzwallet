import { useLayoutEffect, useRef, useState } from 'react';
import useSWR from 'swr';
import { getAssetInfo, isBitcoinOrEvmMainnetAsset } from '../models/asset-info';
import { AssetId } from '../types/asset';
import { IBackgroundCaller } from '../types/IBackgroundCaller';
import { LayerswapDepositQuote, LayerswapDepositSession, LayerswapSource } from '../types/layerswap';
import { LayerswapDepositQuoteChangedError, LayerswapTransferService } from '../services/transfer-service-layerswap';
import { TransferServiceManager } from '../services/transfer-service-manager';

interface DepositReview {
  legacySession?: LayerswapDepositSession;
  quote?: LayerswapDepositQuote;
  session?: LayerswapDepositSession;
}

function getLayerswapService(manager: TransferServiceManager) {
  const provider = manager.getService('Layerswap');
  return provider instanceof LayerswapTransferService ? provider : undefined;
}

export function useLayerswapDepositSessions(manager: TransferServiceManager, background: IBackgroundCaller, destination: AssetId | undefined, account: number) {
  const service = getLayerswapService(manager);
  return useSWR(
    service && destination && isBitcoinOrEvmMainnetAsset(destination) ? ['layerswap-explorer-deposits', destination, account] : null,
    async () => {
      const address = await background.getAddress(getAssetInfo(destination!).network, account);
      return service!.depositHistory(account, destination!, address);
    },
    { refreshInterval: 10_000, revalidateOnFocus: true }
  );
}

export function useLayerswapDepositAvailability(manager: TransferServiceManager, destination: AssetId | undefined, account: number, background: IBackgroundCaller) {
  const history = useLayerswapDepositSessions(manager, background, destination, account);
  return !!destination && isBitcoinOrEvmMainnetAsset(destination) && (getLayerswapService(manager)?.newTransfersEnabled || !!history.data?.some((session) => session.destinationAsset === destination));
}

/** Receive-only UI state shared by mobile and web. Creation, validation and recovery live in the provider. */
export function useLayerswapDeposit(manager: TransferServiceManager, background: IBackgroundCaller, destination: AssetId | undefined, account: number) {
  const service = getLayerswapService(manager);
  const generation = useRef(0);
  const working = useRef(false);
  const lockedAddress = useRef<string | undefined>(undefined);
  const selectedSource = useRef<LayerswapSource | undefined>(undefined);
  const [stage, setStage] = useState<'method' | 'chain' | 'token' | 'instructions' | 'direct'>('method');
  const [chain, setChain] = useState('');
  const [review, setReview] = useState<DepositReview>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const catalog = useSWR(
    service?.newTransfersEnabled && destination && isBitcoinOrEvmMainnetAsset(destination) ? ['layerswap-deposit-sources', destination, account] : null,
    async () => {
      const [sources, address] = await Promise.all([service!.depositSources(destination!), background.getAddress(getAssetInfo(destination!).network, account)]);
      return { sources, address };
    },
    { refreshInterval: 60_000 }
  );
  const history = useLayerswapDepositSessions(manager, background, destination, account);

  const reset = () => {
    generation.current++;
    setReview({});
    selectedSource.current = undefined;
    setError('');
  };
  useLayoutEffect(() => {
    const pending = generation;
    pending.current++;
    lockedAddress.current = undefined;
    selectedSource.current = undefined;
    setReview({});
    setStage('method');
    setChain('');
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
        if (e instanceof LayerswapDepositQuoteChangedError) setReview((previous) => ({ ...previous, quote: e.quote }));
        setError(e instanceof Error ? e.message : 'Deposit failed');
      }
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  const create = () =>
    run(async () => {
      if (!service || !review.quote || !review.legacySession) throw new Error('Open the pending deposit to review its updated details.');
      const session = await service.createDeposit(review.quote, account, review.legacySession.refundAddress);
      void history.mutate().catch(() => {});
      return { session };
    });

  const open = (next: LayerswapDepositSession) =>
    run(async () => {
      if (!service || next.accountNumber !== account || next.destinationAsset !== destination) throw new Error('This deposit belongs to another pocket or asset.');
      setChain(next.source.network.name);
      setStage('instructions');
      return !next.historyOnly && next.needsReview && next.amountMode !== 'variable' ? { quote: await service.preparedDepositQuote(next), legacySession: next } : { session: next };
    });
  const selectToken = (source: LayerswapSource) => {
    if (working.current) return;
    selectedSource.current = source;
    setStage('instructions');
    void run(async () => {
      if (!service || !catalog.data || !destination) throw new Error('Deposit routes are still loading. Try again.');
      const session = await service.createVariableDeposit(source, destination, lockedAddress.current || catalog.data.address, account);
      void history.mutate().catch(() => {});
      return { session };
    });
  };
  const session = review.session ? history.data?.find((s) => s.id === review.session!.id) || review.session : undefined;
  const refreshFees = () =>
    run(async () => {
      if (!service || !session) throw new Error('Open a saved deposit first.');
      const tiers = await service.refreshDepositDetails(session);
      void history.mutate().catch(() => {});
      return { session: { ...session, tiers } };
    });
  const unavailableReason = !service?.newTransfersEnabled
    ? 'New deposits are currently unavailable.'
    : !destination || !isBitcoinOrEvmMainnetAsset(destination)
      ? 'No external deposit route is available for this receiving asset.'
      : catalog.isLoading
        ? 'Loading available networks…'
        : catalog.error && !catalog.data
          ? 'Could not discover deposit routes. Retry to check availability.'
          : !catalog.data?.sources.length
            ? 'No live route supports this destination.'
            : '';
  const sameNetworkOnly = !service?.newTransfersEnabled || !destination || !isBitcoinOrEvmMainnetAsset(destination) || catalog.data?.sources.length === 0;
  useLayoutEffect(() => {
    if (stage === 'method' && sameNetworkOnly) setStage('direct');
  }, [stage, sameNetworkOnly]);
  const back = () => {
    reset();
    setStage(stage === 'instructions' ? 'token' : stage === 'token' ? 'chain' : 'method');
  };
  return {
    stage: stage === 'method' && sameNetworkOnly ? 'direct' : stage,
    sameNetworkOnly,
    chain,
    setStage,
    selectChain: (name: string) => {
      reset();
      lockedAddress.current ||= catalog.data?.address;
      setChain(name);
      setStage('token');
    },
    selectToken,
    back,
    refreshFees,
    unavailableReason,
    retry: () => {
      if (error && session?.amountMode === 'variable') void refreshFees();
      else if (error && selectedSource.current) selectToken(selectedSource.current);
      else if (catalog.error) void catalog.mutate().catch(() => {});
      else if (history.error) void history.mutate().catch(() => {});
      else void catalog.mutate().catch(() => {});
    },
    canCreate: !!service?.newTransfersEnabled,
    sources: catalog.data?.sources || [],
    loading: catalog.isLoading,
    error:
      error ||
      (catalog.error ? (catalog.data ? 'Could not refresh networks. You can still choose from the available networks below.' : 'Could not load deposit networks. Please try again.') : '') ||
      (stage === 'method' && history.error ? 'Could not load deposit history from Layerswap. Please try again.' : ''),
    busy,
    quote: review.quote,
    session,
    sessions: history.data || [],
    create,
    reset,
    open,
  };
}
