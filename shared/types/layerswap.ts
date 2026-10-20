import type { AssetId } from './asset';
import type { LayerswapDetailedQuoteTier, LayerswapDepositAction, LayerswapNetwork, LayerswapQuote, LayerswapRoute, LayerswapToken } from '../services/layerswap-api';
import type { DepositAddressExecution, TransferStatus } from './transfer';

/** Provider-specific funding instructions stay outside the common transfer model. */
export interface LayerswapExecution extends DepositAddressExecution {
  depositActions?: LayerswapDepositAction[];
}

export interface LayerswapSource {
  network: LayerswapNetwork;
  token: LayerswapToken;
}

export interface LayerswapDepositQuote {
  id: string;
  route: LayerswapRoute;
  source: LayerswapSource;
  destinationAsset: AssetId;
  destinationAddress: string;
  amount: string;
  quote: LayerswapQuote;
  expiresAt: number;
}

export interface LayerswapDepositSession {
  /** Explorer records without a locally validated funding preparation are tracking-only. */
  historyOnly?: boolean;
  /** Missing on legacy records means fixed amount. */
  amountMode?: 'fixed' | 'variable';
  tiers?: LayerswapDetailedQuoteTier[];
  id: string;
  accountNumber: number;
  destinationAsset: AssetId;
  destinationAddress: string;
  source: LayerswapSource;
  refundAddress: string;
  amount: string;
  receiveAmount: string;
  minimumReceiveAmount: string;
  reviewedMinimumReceiveAmount?: string;
  settledAmount?: string;
  status: TransferStatus;
  actions: LayerswapDepositAction[];
  needsReview?: boolean;
  createdAt: number;
  updatedAt?: number;
  failureReason?: string;
  transactionHashes?: string[];
}
