import { isBitcoinOrEvmMainnetAsset } from '../models/asset-info';
import { AssetId } from '../types/asset';
import { EXECUTION_DEPOSIT, ITransferService, RecoverableTransferFunding, TransferExecution, TransferPair } from '../types/transfer';

export function supportsRecoverableFunding(service: ITransferService | undefined): service is ITransferService & RecoverableTransferFunding {
  return (
    typeof service?.getPreparedExecution === 'function' &&
    typeof service.preparedQuote === 'function' &&
    typeof service.fundingRequest === 'function' &&
    typeof service.revalidate === 'function' &&
    typeof service.saveSignedTransaction === 'function'
  );
}

export function canResumeTransfer(service: ITransferService | undefined, execution: TransferExecution): service is ITransferService & RecoverableTransferFunding {
  return (
    supportsRecoverableFunding(service) &&
    service.name === execution.serviceName &&
    execution.type === EXECUTION_DEPOSIT &&
    !execution.depositTxid &&
    (execution.status === 'waiting' || (execution.status === 'confirming' && !!execution.signedTransaction))
  );
}

/** Wallet UI eligibility is independent of which provider supplies a route. */
export function getWalletTransferTargets(pairs: TransferPair[], send: AssetId | undefined): AssetId[] {
  if (!send || !isBitcoinOrEvmMainnetAsset(send)) return [];
  return [...new Set(pairs.filter((pair) => pair.sendAssetId === send && pair.receiveAssetId !== send && isBitcoinOrEvmMainnetAsset(pair.receiveAssetId)).map((pair) => pair.receiveAssetId))];
}
