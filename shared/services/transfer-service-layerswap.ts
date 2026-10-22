import BigNumber from 'bignumber.js';
import { ethers } from 'ethers';
import { address as bitcoinAddress } from 'bitcoinjs-lib';

import { ASSET_IDS, AssetId } from '../types/asset';
import { getAssetInfo, isBitcoinOrEvmMainnetAsset } from '../models/asset-info';
import { AllNetworkInfos } from '../models/all-network-infos';
import { IStorage } from '../types/IStorage';
import {
  EXECUTION_DEPOSIT,
  ITransferService,
  RecoverableTransferFunding,
  isTerminalStatus,
  TimelineStep,
  TransferExecution,
  TransferPair,
  TransferPairInfo,
  TransferQuote,
  TransferQuoteChangedError,
  TransferStatus,
} from '../types/transfer';
import { SendQuoteRequest } from '../types/send-quote';
import { LayerswapDepositQuote, LayerswapDepositSession, LayerswapExecution, LayerswapSource } from '../types/layerswap';
import {
  LayerswapApi,
  LayerswapDetailedQuoteTier,
  LayerswapApiError,
  LayerswapDepositAction,
  LayerswapNetwork,
  LayerswapQuote,
  LayerswapRoute,
  LayerswapSwapResponse,
  LayerswapToken,
} from './layerswap-api';
import { withTransferLock } from './transfer-lock';

export const layerswapEnabled = (): boolean => process.env.EXPO_PUBLIC_LAYERSWAP_ENABLED === 'true' && !!process.env.EXPO_PUBLIC_LAYERSWAP_API_KEY;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const now = () => Math.floor(Date.now() / 1000);
const id = () => globalThis.crypto.randomUUID();
const HISTORY_RETENTION = 7 * 24 * 60 * 60;
const MAX_RESOLVED_HISTORY = 100;
const EXPIRED_DEPOSIT_INSTRUCTIONS = 'Deposit instructions expired. Check tracking before sending another payment.';
const recoveryDelay = (attempts: number) => Math.min(20 * 2 ** Math.min(attempts - 1, 8), 3600);
const statusOrder: Record<TransferStatus, number> = { waiting: 0, confirming: 1, pending: 2, claimable: 2, refunding: 3, completed: 4, failed: 4, refunded: 4, expired: 4 };

export function isLayerswapMainnet(network: LayerswapNetwork): boolean {
  return (network.type === 'evm' || network.type === 'bitcoin') && !/testnet|sepolia|signet|mutiny|regtest/i.test(network.name);
}

function tokenId(token: LayerswapToken): string {
  return token.contract && token.contract.toLowerCase() !== ZERO_ADDRESS && token.contract !== 'bitcoin' ? token.contract : token.asset || token.symbol;
}

function sameToken(left: string, right: string, networkType: string): boolean {
  return networkType === 'evm' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isExpired(timestamp: string | null | undefined): boolean {
  return timestamp != null && (!Number.isFinite(Date.parse(timestamp)) || Date.parse(timestamp) <= Date.now());
}

/** Compare payment terms, ignoring display metadata and variable-deposit amount estimates. */
function sameFunding(left: LayerswapDepositAction[], right: LayerswapDepositAction[], variableAmount = false): boolean {
  const identity = (actions: LayerswapDepositAction[]) =>
    actions.map((action) => ({
      type: action.type,
      address: action.network?.type === 'evm' ? action.to_address?.toLowerCase() : action.to_address,
      network: action.network?.name,
      networkType: action.network?.type,
      chain: action.network?.chain_id,
      token: action.token ? (action.network?.type === 'evm' ? tokenId(action.token).toLowerCase() : tokenId(action.token)) : undefined,
      decimals: action.token ? Number(action.token.decimals) : undefined,
      amount: variableAmount ? undefined : action.amount_in_base_units,
      callData: action.call_data || '',
      expiresAt: action.expires_at || '',
    }));
  return JSON.stringify(identity(left)) === JSON.stringify(identity(right));
}

function sameAddress(left: string, right: string): boolean {
  return ethers.isAddress(left) && ethers.isAddress(right) ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function tokenActive(token: LayerswapToken): boolean {
  return !token.status || token.status.toLowerCase() === 'active';
}

export function findLayerswapAsset(asset: AssetId, networks: LayerswapNetwork[]): LayerswapSource | undefined {
  if (!isBitcoinOrEvmMainnetAsset(asset)) return;
  const info = getAssetInfo(asset);
  const chain = AllNetworkInfos[info.network];
  const network = networks.find(
    (n) => isLayerswapMainnet(n) && (info.network === 'bitcoin' ? n.type === 'bitcoin' && n.name === 'BITCOIN_MAINNET' : n.type === 'evm' && n.chain_id === String(chain.chainId))
  );
  if (!network) return;
  const token = network.tokens.find((t) => {
    if (!tokenActive(t) || Number(t.decimals) !== info.decimals) return false;
    if (info.tokenId) return t.contract?.toLowerCase() === info.tokenId.toLowerCase();
    return (
      (!t.contract || t.contract.toLowerCase() === ZERO_ADDRESS || t.contract === 'bitcoin') && (t.symbol === info.ticker || t.asset === network.token?.asset || t.symbol === network.token?.symbol)
    );
  });
  return token ? { network, token } : undefined;
}

export function layerswapStatus(status: string, deposited = false): TransferStatus {
  switch (status) {
    case 'user_transfer_pending':
      return deposited ? 'confirming' : 'waiting';
    case 'ls_transfer_pending':
      return 'pending';
    case 'pending_refund':
      return 'refunding';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'expired':
      return 'expired';
    case 'refunded':
      return 'refunded';
    default:
      throw new Error(`Unrecognized Layerswap status: ${status}`);
  }
}

export function encodeLayerswapBitcoinMemo(callData: string): string {
  const separator = callData.indexOf(';');
  const sequence = separator === -1 ? callData : callData.slice(0, separator);
  const tail = separator === -1 ? '' : callData.slice(separator);
  if (!/^\d+$/.test(sequence)) throw new Error('Invalid Layerswap Bitcoin memo');
  const bytes = Buffer.from(BigInt(sequence).toString(16) + tail, 'utf8');
  if (bytes.length > 80) throw new Error('Layerswap Bitcoin memo exceeds 80 bytes');
  return bytes.toString('hex');
}

export function layerswapDurationSeconds(duration: string): number {
  const match = /^(?:(\d+)\.)?(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(duration);
  if (!match) return 0;
  return Math.ceil(Number(match[1] || 0) * 86400 + Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4]));
}

function positiveAmount(value: string): string {
  const amount = new BigNumber(value);
  if (!amount.isFinite() || amount.lte(0)) throw new Error('Enter a positive amount');
  return amount.toFixed();
}

function sameQuoteTerms(left: LayerswapQuote, right: LayerswapQuote): boolean {
  return ['receive_amount', 'min_receive_amount', 'total_fee', 'slippage'].every((key) => new BigNumber(left[key as keyof LayerswapQuote]).eq(right[key as keyof LayerswapQuote]));
}

function validateQuote(quote: LayerswapQuote): void {
  if (!quote) throw new Error('Layerswap returned no fixed-amount quote');
  const received = new BigNumber(quote.receive_amount);
  const minimum = new BigNumber(quote.min_receive_amount);
  const fee = new BigNumber(quote.total_fee);
  const slippage = new BigNumber(quote.slippage);
  if (!received.isFinite() || received.lte(0) || !minimum.isFinite() || minimum.lt(0) || minimum.gt(received) || !fee.isFinite() || fee.lt(0) || !slippage.isFinite() || slippage.lt(0))
    throw new Error('Layerswap returned invalid quote amounts');
}

function sameNativeTerms(left: TransferQuote, right: TransferQuote): boolean {
  return (
    new BigNumber(left.receiveAmount).eq(right.receiveAmount) &&
    new BigNumber(left.minimumReceiveAmount || 0).eq(right.minimumReceiveAmount || 0) &&
    new BigNumber(left.fee).eq(right.fee) &&
    left.slippage === right.slippage
  );
}

export function validateLayerswapRefundAddress(source: LayerswapSource, address: string): void {
  if (source.network.type === 'evm') {
    if (!ethers.isAddress(address)) throw new Error('Enter a valid refund address on the source network');
  } else {
    try {
      bitcoinAddress.toOutputScript(address);
    } catch {
      throw new Error('Enter a valid Bitcoin mainnet refund address');
    }
  }
}

export class LayerswapQuoteChangedError extends TransferQuoteChangedError {
  constructor(quote: TransferQuote, execution?: TransferExecution) {
    super(quote, execution, 'The Layerswap quote changed. Review the updated amounts before continuing.');
    this.name = 'LayerswapQuoteChangedError';
  }
}

export class LayerswapDepositQuoteChangedError extends Error {
  constructor(public readonly quote: LayerswapDepositQuote) {
    super('The deposit quote changed. Review the updated amounts before requesting instructions.');
    this.name = 'LayerswapDepositQuoteChangedError';
  }
}

class LayerswapDepositValidationError extends Error {}

function validateDepositData<T>(validate: () => T): T {
  try {
    return validate();
  } catch (error) {
    throw new LayerswapDepositValidationError(error instanceof Error ? error.message : 'Invalid Layerswap deposit data');
  }
}

interface StoredOperation {
  amountMode?: 'fixed' | 'variable';
  tiers?: LayerswapDetailedQuoteTier[];
  referenceId: string;
  route: LayerswapRoute;
  amount: string;
  destinationAddress: string;
  refundAddress: string;
  accountNumber: number;
  sendAsset?: AssetId;
  receiveAsset: AssetId;
  quoteId: string;
  response?: LayerswapSwapResponse;
  execution?: LayerswapExecution;
  session?: LayerswapDepositSession;
  reviewedQuote?: TransferQuote;
  reviewedDepositQuote?: LayerswapDepositQuote;
  source?: LayerswapSource;
  createdAt?: number;
  resolvedAt?: number;
  creationRejected?: string;
  recoveryAttempts?: number;
  nextRecoveryAt?: number;
  /** Local record version used to reject delayed incoming poll writes. */
  revision?: number;
}

export class LayerswapTransferService implements ITransferService, RecoverableTransferFunding {
  readonly name = 'Layerswap';
  private networks: LayerswapNetwork[] = [];
  private depositTargets = new Map<AssetId, LayerswapSource>();
  private pairs: TransferPair[] = [];
  private refreshedAt = 0;
  private discovery?: Promise<void>;
  private polls = new Map<string, { next: number; failures: number; promise?: Promise<LayerswapSwapResponse> }>();

  constructor(
    private readonly storage: IStorage,
    public readonly api: LayerswapApi,
    public readonly newTransfersEnabled = true
  ) {}

  getSupportedPairs(): TransferPair[] {
    return this.newTransfersEnabled ? this.pairs : [];
  }

  private assertNewTransfersEnabled(): void {
    if (!this.newTransfersEnabled) throw new Error('New Layerswap transfers are currently disabled. Saved transfers can still be tracked and resumed.');
  }

  async refreshCapabilities(): Promise<void> {
    if (!this.newTransfersEnabled) return;
    if (Date.now() - this.refreshedAt < 60_000) return;
    if (this.discovery) return this.discovery;
    this.discovery = (async () => {
      const networks = await this.api.networks();
      const assets = ASSET_IDS.map((asset) => ({ asset, mapping: findLayerswapAsset(asset, networks) })).filter((a) => a.mapping !== undefined);
      const discovered = await Promise.allSettled(
        assets.map(async ({ asset: receiveAssetId, mapping }) => {
          const sources = await this.api.sources(mapping!.network.name, tokenId(mapping!.token), false);
          return assets.filter((a) => a.asset !== receiveAssetId && findLayerswapAsset(a.asset, sources)).map((a) => ({ sendAssetId: a.asset, receiveAssetId }));
        })
      );
      this.networks = networks;
      const availableAssets = new Set(assets.map(({ asset }) => asset));
      this.pairs = discovered.flatMap((result, index) =>
        result.status === 'fulfilled' ? result.value : this.pairs.filter((pair) => pair.receiveAssetId === assets[index].asset && availableAssets.has(pair.sendAssetId))
      );
      this.refreshedAt = Date.now();
    })().finally(() => {
      this.discovery = undefined;
    });
    return this.discovery;
  }

  private route(send: AssetId, receive: AssetId, manual = false): LayerswapRoute {
    const source = findLayerswapAsset(send, this.networks);
    const destination = findLayerswapAsset(receive, this.networks);
    if (!source || !destination) throw new Error('This asset is unavailable through Layerswap');
    return {
      source_network: source.network.name,
      source_token: tokenId(source.token),
      destination_network: destination.network.name,
      destination_token: tokenId(destination.token),
      use_deposit_address: manual,
    };
  }

  private quoteModel(sendAsset: AssetId, receiveAsset: AssetId, amount: string, quote: LayerswapQuote, quoteId: string = id()): TransferQuote {
    const send = getAssetInfo(sendAsset);
    const receive = getAssetInfo(receiveAsset);
    const received = String(quote.receive_amount);
    const minimum = String(quote.min_receive_amount);
    validateQuote(quote);
    return {
      id: quoteId,
      sendAsset,
      receiveAsset,
      sendAmount: amount,
      receiveAmount: received,
      minimumReceiveAmount: minimum,
      slippage: String(quote.slippage),
      fee: String(quote.total_fee),
      feeTicker: send.ticker,
      feeBaseUnits: new BigNumber(quote.total_fee).times(new BigNumber(10).pow(send.decimals)).integerValue(BigNumber.ROUND_CEIL).toFixed(0),
      rate: `1 ${send.ticker} ≈ ${new BigNumber(received).div(amount).toFixed()} ${receive.ticker}`,
      estimatedTime: layerswapDurationSeconds(quote.avg_completion_time),
      expiresAt: now() + 60,
      serviceName: this.name,
    };
  }

  async getPairInfo(send: AssetId, receive: AssetId): Promise<TransferPairInfo> {
    this.assertNewTransfersEnabled();
    if (!this.refreshedAt) await this.refreshCapabilities();
    const limits = await this.api.limits(this.route(send, receive));
    const quote = await this.api.quote(this.route(send, receive), String(limits.min_amount));
    return { min: String(limits.min_amount), max: String(limits.max_amount), rate: new BigNumber(quote.receive_amount).div(String(limits.min_amount)).toFixed() };
  }

  async getQuote(send: AssetId, receive: AssetId, amount: string): Promise<TransferQuote> {
    this.assertNewTransfersEnabled();
    if (!this.refreshedAt) await this.refreshCapabilities();
    if (!this.pairs.some((p) => p.sendAssetId === send && p.receiveAssetId === receive)) throw new Error('No Layerswap route is available');
    const normalized = positiveAmount(amount);
    if (!new BigNumber(normalized).times(new BigNumber(10).pow(getAssetInfo(send).decimals)).isInteger()) throw new Error('Amount has too many decimal places');
    return this.quoteModel(send, receive, normalized, await this.api.quote(this.route(send, receive), normalized));
  }

  private key(account: number): string {
    return `@layerz/layerswap/mainnet/${account}`;
  }

  private async records(account: number): Promise<StoredOperation[]> {
    const raw = await this.storage.getItem(this.key(account));
    const records = raw ? (JSON.parse(raw) as StoredOperation[]) : [];
    for (const record of records) {
      // Older clients persisted local expiry even while the provider was still waiting for funding.
      if (record.session?.status === 'expired' && record.response?.swap.status === 'user_transfer_pending') {
        record.session.status = this.depositStatus(record.response);
        record.session.needsReview = record.session.status === 'waiting';
        delete record.resolvedAt;
      }
    }
    return records;
  }

  private save(operation: StoredOperation, expectedRevision?: number): Promise<void> {
    return withTransferLock(
      `layerz/storage/${this.key(operation.accountNumber)}`,
      async () => {
        const records = await this.records(operation.accountNumber);
        const index = records.findIndex((r) => r.referenceId === operation.referenceId);
        const previous = index < 0 ? undefined : records[index];
        if (expectedRevision !== undefined && (!previous || (previous.revision || 0) !== expectedRevision)) {
          // Return the current persisted session instead of publishing a stale poll to the UI.
          if (previous) Object.assign(operation, previous);
          return;
        }
        if (!previous) records.push(operation);
        else {
          // A delayed status poll must never erase a concurrently persisted signed payment.
          if (operation.execution && previous.execution) {
            const saved = previous.execution.signedTransaction;
            const proposed = operation.execution.signedTransaction;
            if (saved && proposed && (saved.rawTransaction !== proposed.rawTransaction || saved.transactionHash !== proposed.transactionHash))
              throw new Error('A different signed deposit is already saved. Reopen the saved transfer.');
            operation.execution.signedTransaction = previous.execution.signedTransaction || operation.execution.signedTransaction;
            operation.execution.depositTxid = previous.execution.depositTxid || operation.execution.depositTxid;
            if (isTerminalStatus(previous.execution.status) || statusOrder[previous.execution.status] > statusOrder[operation.execution.status]) operation.execution.status = previous.execution.status;
          } else if (previous.execution) operation.execution = previous.execution;
          if (previous.session && (!operation.session || isTerminalStatus(previous.session.status) || statusOrder[previous.session.status] > statusOrder[operation.session.status])) {
            operation.session = previous.session;
            operation.response = previous.response;
            operation.reviewedDepositQuote = previous.reviewedDepositQuote;
          }
          operation.createdAt = previous.createdAt || operation.createdAt;
          operation.resolvedAt = previous.resolvedAt || operation.resolvedAt;
          operation.creationRejected = previous.creationRejected || operation.creationRejected;
          records[index] = operation;
        }
        operation.revision = (previous?.revision || 0) + 1;
        operation.createdAt ||= now();
        if (operation.creationRejected || (operation.execution && isTerminalStatus(operation.execution.status)) || (operation.session && isTerminalStatus(operation.session.status)))
          operation.resolvedAt ||= now();
        await this.storage.setItem(this.key(operation.accountNumber), JSON.stringify(records));
      },
      true
    );
  }

  private async pruneHistory(account: number): Promise<void> {
    await withTransferLock(
      `layerz/storage/${this.key(account)}`,
      async () => {
        const records = await this.records(account);
        const resolved = (record: StoredOperation) =>
          !!record.creationRejected || (record.execution ? isTerminalStatus(record.execution.status) : record.session ? isTerminalStatus(record.session.status) : false);
        const resolvedAt = (record: StoredOperation) => record.resolvedAt || record.execution?.updatedAt || record.session?.updatedAt || record.session?.createdAt || record.createdAt || now();
        const retained = new Set(
          records
            .filter(resolved)
            .filter((record) => now() - resolvedAt(record) <= HISTORY_RETENTION)
            .sort((a, b) => resolvedAt(b) - resolvedAt(a))
            .slice(0, MAX_RESOLVED_HISTORY)
        );
        const next = records.filter((record) => !resolved(record) || retained.has(record));
        if (next.length !== records.length) {
          await this.storage.setItem(this.key(account), JSON.stringify(next));
          const ids = new Set(next.map((record) => record.response?.swap.id));
          for (const swapId of this.polls.keys()) if (!ids.has(swapId)) this.polls.delete(swapId);
        }
      },
      true
    );
  }

  private async createOrRecover(operation: StoredOperation): Promise<LayerswapSwapResponse> {
    if (operation.response) return operation.response;
    return withTransferLock(
      `layerz/create/${this.key(operation.accountNumber)}/${operation.referenceId}`,
      async () => {
        const existing = (await this.records(operation.accountNumber)).find((r) => r.referenceId === operation.referenceId);
        if (existing) {
          if (existing.creationRejected) throw new Error(`${existing.creationRejected} Request a new quote to try again.`);
          if (existing.response) return existing.response;
          // A previous POST may have succeeded even if its response was lost.
          for (let page = 0; page < 20; page++) {
            const swaps = await this.api.list(operation.destinationAddress, page);
            const found = swaps.find((s) => s.metadata?.reference_id === operation.referenceId);
            if (found) return this.api.swap(found.id);
            if (!swaps.length) break;
          }
          throw new Error('The previous swap creation could not be confirmed. Keep this session and retry recovery later; no second swap was created.');
        }
        this.assertNewTransfersEnabled();
        await this.save(operation);
        try {
          const response =
            operation.amountMode === 'variable'
              ? await this.api.createDeposit(operation.route, operation.destinationAddress, operation.referenceId)
              : await this.api.create(operation.route, operation.amount, operation.destinationAddress, operation.refundAddress, operation.referenceId);
          this.assertResponse(operation, response);
          operation.response = response;
          await this.save(operation);
          return response;
        } catch (error) {
          if (error instanceof LayerswapApiError && error.statusCode >= 400 && error.statusCode < 500 && ![408, 429].includes(error.statusCode)) operation.creationRejected = error.message;
          if (error instanceof LayerswapApiError && error.statusCode === 429) {
            operation.recoveryAttempts = 1;
            operation.nextRecoveryAt = now() + Math.max(recoveryDelay(1), error.retryAfterSeconds || 0);
          }
          // Ambiguous results keep their journal and are reconciled by GET only.
          await this.save(operation);
          throw error;
        }
      },
      true
    );
  }

  private assertResponse(operation: StoredOperation, response: LayerswapSwapResponse): void {
    if (operation.amountMode !== 'variable') validateQuote(response.quote!);
    const swap = response.swap;
    if (
      !swap.id ||
      !sameAddress(swap.destination_address, operation.destinationAddress) ||
      (swap.source_address && operation.route.source_address && !sameAddress(swap.source_address, operation.route.source_address)) ||
      swap.source_network.name !== operation.route.source_network ||
      (operation.source != null && swap.source_network.type !== operation.source.network.type) ||
      swap.destination_network.name !== operation.route.destination_network ||
      !sameToken(tokenId(swap.source_token), operation.route.source_token, swap.source_network.type) ||
      !sameToken(tokenId(swap.destination_token), operation.route.destination_token, swap.destination_network.type)
    )
      throw new Error('Layerswap returned a swap that does not match the approved route');
  }

  async executeTransfer(quote: TransferQuote, accountNumber: number, settleAddress: string, fromAddress?: string): Promise<LayerswapExecution> {
    if (!fromAddress) throw new Error('A source address is required for Layerswap');
    const records = await this.records(accountNumber);
    let operation = records.find((r) => r.quoteId === quote.id);
    if (
      operation &&
      (operation.sendAsset !== quote.sendAsset ||
        operation.receiveAsset !== quote.receiveAsset ||
        !sameAddress(operation.destinationAddress, settleAddress) ||
        !sameAddress(operation.route.source_address || '', fromAddress) ||
        !new BigNumber(operation.amount).eq(quote.sendAmount))
    )
      throw new Error('Prepared swap does not match the approved pocket, route, or amount');
    if (!operation) {
      this.assertNewTransfersEnabled();
      if (quote.expiresAt <= now()) throw new Error('Quote expired. Request a new quote.');
      const fresh = await this.getQuote(quote.sendAsset, quote.receiveAsset, quote.sendAmount);
      if (!sameNativeTerms(fresh, quote)) throw new LayerswapQuoteChangedError(fresh);
      operation = {
        referenceId: quote.id,
        quoteId: quote.id,
        accountNumber,
        sendAsset: quote.sendAsset,
        receiveAsset: quote.receiveAsset,
        amount: quote.sendAmount,
        destinationAddress: settleAddress,
        refundAddress: fromAddress,
        reviewedQuote: quote,
        route: { ...this.route(quote.sendAsset, quote.receiveAsset), source_address: fromAddress, destination_address: settleAddress },
      };
    }
    const response = await this.createOrRecover(operation);
    this.assertResponse(operation, response);
    const actions = response.deposit_actions || (await this.api.actions(response.swap.id, fromAddress));
    const execution: LayerswapExecution = operation.execution || {
      type: EXECUTION_DEPOSIT,
      id: response.swap.id,
      providerId: response.swap.id,
      serviceName: this.name,
      status: layerswapStatus(response.swap.status),
      accountNumber,
      sendAsset: quote.sendAsset,
      receiveAsset: quote.receiveAsset,
      sendAmount: operation.amount,
      receiveAmount: String(response.quote?.receive_amount ?? ''),
      minimumReceiveAmount: String(response.quote?.min_receive_amount ?? ''),
      settleAddress,
      depositActions: actions,
      depositAddress: actions.find((a) => a.type === 'transfer' || a.type === 'manual_transfer')?.to_address || undefined,
      createdAt: Math.floor(Date.parse(response.swap.created_date) / 1000),
      updatedAt: now(),
    };
    operation.response = response;
    operation.execution = execution;
    await this.save(operation);
    this.fundingRequest(execution);
    const actual = this.quoteModel(quote.sendAsset, quote.receiveAsset, operation.amount, response.quote!, quote.id);
    if (!sameNativeTerms(actual, quote)) throw new LayerswapQuoteChangedError(actual, execution);
    return execution;
  }

  fundingRequest(execution: TransferExecution): SendQuoteRequest {
    const actions = (execution as LayerswapExecution).depositActions || [];
    if (actions.length !== 1 || !['transfer', 'manual_transfer'].includes(actions[0].type || '')) throw new Error('This Layerswap funding action is not supported. Choose another route.');
    const action = actions[0];
    if ((action.step != null && action.step !== 'deposit') || (action.status != null && action.status !== 'action_required'))
      throw new Error('Layerswap funding instructions no longer require a deposit');
    if (isExpired(action.expires_at)) throw new Error('Layerswap funding instructions expired. Request a new quote.');
    const info = getAssetInfo(execution.sendAsset);
    const matched = action.network && action.token && findLayerswapAsset(execution.sendAsset, [{ ...action.network, tokens: [action.token] }]);
    if (!matched || !action.to_address || !action.amount_in_base_units || !/^\d+$/.test(action.amount_in_base_units)) throw new Error('Invalid Layerswap funding instructions');
    const amount = new BigNumber(execution.sendAmount).times(new BigNumber(10).pow(info.decimals));
    if (!amount.isInteger() || !amount.eq(action.amount_in_base_units)) throw new Error('Layerswap funding amount does not match the reviewed amount');
    const request: SendQuoteRequest = { toAddress: action.to_address, amount: action.amount_in_base_units, tokenId: info.tokenId };
    if (info.network === 'bitcoin') {
      bitcoinAddress.toOutputScript(action.to_address);
      if (action.type === 'transfer') {
        if (!action.call_data) throw new Error('Layerswap Bitcoin memo is missing');
        request.opReturnHex = encodeLayerswapBitcoinMemo(action.call_data);
      } else if (action.call_data) throw new Error('Invalid manual Bitcoin deposit');
    } else {
      if (!ethers.isAddress(action.to_address)) throw new Error('Invalid Layerswap EVM recipient');
      if (action.call_data && !/^0x(?:[0-9a-fA-F]{2})*$/.test(action.call_data)) throw new Error('Invalid Layerswap EVM data');
      if (info.tokenId && action.call_data) throw new Error('Prepared token calls are not supported by this release');
      request.evmData = action.call_data || undefined;
    }
    return request;
  }

  async revalidate(execution: TransferExecution, reviewedQuote?: TransferQuote): Promise<void> {
    if (execution.signedTransaction) return;
    const response = await this.api.swap(execution.id);
    const record = (await this.records(execution.accountNumber)).find((r) => r.execution?.id === execution.id);
    if (!record) throw new Error('Layerswap preparation is missing');
    this.assertResponse(record, response);
    if (response.swap.status !== 'user_transfer_pending') throw new Error('This swap is already funded or no longer accepts a deposit');
    if (isExpired(response.swap.close_date)) throw new Error('Layerswap funding instructions expired. Request a new quote.');
    const actions = response.deposit_actions || (await this.api.actions(execution.id, record.route.source_address));
    this.fundingRequest({ ...execution, depositActions: actions } as LayerswapExecution);
    if (
      !sameFunding(actions, (execution as LayerswapExecution).depositActions || []) ||
      !sameNativeTerms(
        this.quoteModel(execution.sendAsset, execution.receiveAsset, execution.sendAmount, response.quote!, record.quoteId),
        reviewedQuote || record.reviewedQuote || (await this.preparedQuote(execution))
      )
    ) {
      (execution as LayerswapExecution).depositActions = actions;
      execution.receiveAmount = String(response.quote?.receive_amount ?? '');
      execution.minimumReceiveAmount = String(response.quote?.min_receive_amount ?? '');
      record.response = response;
      record.execution = execution as LayerswapExecution;
      await this.save(record);
      const updated = this.quoteModel(execution.sendAsset, execution.receiveAsset, execution.sendAmount, response.quote!, record.quoteId);
      throw new LayerswapQuoteChangedError(updated, execution);
    }
    this.fundingRequest(execution);
    record.reviewedQuote = reviewedQuote || record.reviewedQuote;
    await this.save(record);
  }

  async commitTransfer(execution: TransferExecution): Promise<void> {
    const record = (await this.records(execution.accountNumber)).find((r) => r.execution?.id === execution.id);
    if (!record) throw new Error('Layerswap preparation is missing');
    record.execution = execution as LayerswapExecution;
    await this.save(record);
  }

  async getPreparedExecution(executionId: string, account: number): Promise<LayerswapExecution> {
    const record = (await this.records(account)).find((r) => r.execution?.id === executionId);
    if (!record?.execution) throw new Error('Layerswap preparation is missing');
    return record.execution;
  }

  async saveSignedTransaction(execution: TransferExecution, signed: NonNullable<TransferExecution['signedTransaction']>): Promise<void> {
    const saved = await this.getPreparedExecution(execution.id, execution.accountNumber);
    if (saved.depositTxid || isTerminalStatus(saved.status)) throw new Error('This transfer no longer accepts a deposit. Check its status.');
    if (saved.status !== 'waiting' && !(saved.status === 'confirming' && saved.signedTransaction)) throw new Error('This transfer is already funded. Check its status.');
    if (saved.signedTransaction && (saved.signedTransaction.rawTransaction !== signed.rawTransaction || saved.signedTransaction.transactionHash !== signed.transactionHash)) {
      Object.assign(execution, saved);
      throw new Error('A different signed deposit is already saved. Reopen the saved transfer.');
    }
    const previous = execution.signedTransaction;
    execution.signedTransaction = signed;
    try {
      await this.commitTransfer(execution);
      if (execution.status !== 'waiting' && execution.status !== 'confirming') throw new Error('This transfer is already funded. Check its status.');
    } catch (error) {
      execution.signedTransaction = previous;
      throw error;
    }
  }

  async preparedQuote(execution: TransferExecution): Promise<TransferQuote> {
    const record = (await this.records(execution.accountNumber)).find((r) => r.execution?.id === execution.id);
    if (!record?.response) throw new Error('Layerswap preparation is missing');
    return this.quoteModel(execution.sendAsset, execution.receiveAsset, execution.sendAmount, record.response.quote!, record.quoteId);
  }

  private async poll(swapId: string): Promise<LayerswapSwapResponse | undefined> {
    const state = this.polls.get(swapId) || { next: 0, failures: 0 };
    if (state.promise) return state.promise;
    if (Date.now() < state.next) return;
    const promise = this.api.swap(swapId);
    state.promise = promise;
    this.polls.set(swapId, state);
    try {
      const response = await promise;
      state.failures = 0;
      state.next = Date.now() + 10_000;
      return response;
    } catch (error) {
      state.failures++;
      state.next = Date.now() + Math.max(Math.min(10_000 * 2 ** state.failures, 120_000), error instanceof LayerswapApiError ? (error.retryAfterSeconds || 0) * 1000 : 0);
      throw error;
    } finally {
      state.promise = undefined;
    }
  }

  async refreshTransferStatus(executionId: string, account: number): Promise<TransferExecution> {
    const record = (await this.records(account)).find((r) => r.execution?.id === executionId);
    if (!record?.execution) throw new Error('Layerswap transfer not found');
    const execution = record.execution;
    if (!isTerminalStatus(execution.status)) {
      const response = await this.poll(execution.id);
      if (response) {
        this.assertResponse(record, response);
        record.response = response;
        execution.status = layerswapStatus(response.swap.status, !!execution.signedTransaction || !!execution.depositTxid);
        execution.receiveAmount = String(response.quote?.receive_amount ?? '');
        execution.failureReason = response.swap.fail_reason || execution.failureReason;
        execution.transactionHashes = [...new Set([...(execution.transactionHashes || []), ...(response.swap.transactions?.map((t) => t.transaction_hash).filter(Boolean) || [])])];
        execution.updatedAt = now();
        await this.save(record);
      }
    }
    return execution;
  }

  async getOngoingTransfers(account: number): Promise<TransferExecution[]> {
    await this.pruneHistory(account);
    await this.recoverPreparations(account);
    const records = await this.records(account);
    return Promise.all(
      records
        .filter((r) => r.execution)
        .map(async (r) => {
          try {
            return await this.refreshTransferStatus(r.execution!.id, account);
          } catch {
            return r.execution!;
          }
        })
    );
  }

  getTimelineSteps(execution: TransferExecution): TimelineStep[] {
    const finished = execution.status === 'completed';
    const failed = ['failed', 'expired', 'refunded'].includes(execution.status);
    return [
      { title: 'Deposit', description: execution.depositTxid || 'Confirm the deposit in Layerz', status: execution.depositTxid || finished ? 'completed' : failed ? 'error' : 'active' },
      {
        title: execution.status === 'refunding' || execution.status === 'refunded' ? 'Refund' : 'Settlement',
        description: execution.failureReason || 'Layerswap processes the transfer',
        status: finished ? 'completed' : failed ? 'error' : execution.status === 'waiting' ? 'upcoming' : 'active',
      },
    ];
  }

  getTrackingUrl(execution: TransferExecution): string {
    return `https://layerswap.io/app?swapId=${encodeURIComponent(execution.id)}`;
  }

  async depositSources(destination: AssetId): Promise<LayerswapSource[]> {
    if (!this.newTransfersEnabled) return [];
    // External manual discovery is independent of outgoing signing capabilities.
    const target = findLayerswapAsset(destination, await this.api.networks());
    if (!target) {
      this.depositTargets.delete(destination);
      return [];
    }
    this.depositTargets.set(destination, target);
    const sources = await this.api.sources(target.network.name, tokenId(target.token), true);
    return sources
      .filter((network) => network.deposit_methods?.includes('deposit_address') && !/testnet|sepolia|signet|mutiny|regtest/i.test(network.name))
      .flatMap((network) => network.tokens.filter(tokenActive).map((token) => ({ network, token })));
  }

  private async manualRoute(source: LayerswapSource, destination: AssetId, destinationAddress: string): Promise<LayerswapRoute> {
    const sources = await this.depositSources(destination);
    if (!sources.some((item) => item.network.name === source.network.name && sameToken(tokenId(item.token), tokenId(source.token), item.network.type)))
      throw new Error('This deposit route is unavailable');
    const target = this.depositTargets.get(destination);
    if (!target) throw new Error('This destination is unsupported');
    return {
      source_network: source.network.name,
      source_token: tokenId(source.token),
      destination_network: target.network.name,
      destination_token: tokenId(target.token),
      destination_address: destinationAddress,
      use_deposit_address: true,
    };
  }

  async depositDetails(source: LayerswapSource, destination: AssetId, destinationAddress: string): Promise<LayerswapDetailedQuoteTier[]> {
    const route = await this.manualRoute(source, destination, destinationAddress);
    return this.validateTiers(await this.api.detailedQuote(route));
  }

  private validateTiers(tiers: LayerswapDetailedQuoteTier[]): LayerswapDetailedQuoteTier[] {
    if (
      !tiers.length ||
      tiers.some((tier) => {
        const fields = [
          'min_amount',
          'max_amount',
          'min_amount_in_usd',
          'max_amount_in_usd',
          'fee_amount_for_min',
          'fee_amount_for_max',
          'total_percentage_fee',
          'total_fixed_fee_in_usd',
          'total_fixed_fee_in_source',
          'avg_completion_milliseconds',
        ] as const;
        return (
          !Array.isArray(tier.path) ||
          tier.path.some(
            (step) =>
              !step.provider_name ||
              (
                [
                  'id',
                  'order',
                  'service_fee_in_source',
                  'service_fee_in_usd',
                  'service_fee_percentage',
                  'expense_in_source',
                  'expense_fee_in_usd',
                  'expense_fee_percentage',
                  'fee_in_source',
                  'fee_in_usd',
                  'avg_completion_milliseconds',
                ] as const
              ).some((key) => !new BigNumber(step[key]).isFinite() || new BigNumber(step[key]).lt(0))
          ) ||
          fields.some((key) => !new BigNumber(tier[key]).isFinite() || new BigNumber(tier[key]).lt(0)) ||
          new BigNumber(tier.min_amount).gt(tier.max_amount)
        );
      })
    )
      throw new Error('Layerswap returned invalid deposit limits or fees');
    return [...tiers].sort((a, b) => new BigNumber(a.min_amount).comparedTo(b.min_amount) || 0);
  }

  async createVariableDeposit(source: LayerswapSource, destination: AssetId, destinationAddress: string, account: number): Promise<LayerswapDepositSession> {
    // Lock the route before checking journals, including across different Receive instances.
    return withTransferLock(
      `layerz/manual/${this.key(account)}/${destination}/${ethers.isAddress(destinationAddress) ? destinationAddress.toLowerCase() : destinationAddress}/${source.network.name}/${source.network.type === 'evm' ? tokenId(source.token).toLowerCase() : tokenId(source.token)}`,
      async () => {
        const existing = (await this.records(account)).find(
          (r) =>
            r.amountMode === 'variable' &&
            !r.creationRejected &&
            r.receiveAsset === destination &&
            sameAddress(r.destinationAddress, destinationAddress) &&
            r.route.source_network === source.network.name &&
            sameToken(r.route.source_token, tokenId(source.token), source.network.type) &&
            (!r.session || !isTerminalStatus(r.session.status))
        );
        if (existing?.session) return existing.session;
        let operation = existing;
        if (!operation) {
          this.assertNewTransfersEnabled();
          const route = await this.manualRoute(source, destination, destinationAddress);
          const tiers = this.validateTiers(await this.api.detailedQuote(route));
          const reference = id();
          operation = {
            amountMode: 'variable',
            referenceId: reference,
            quoteId: reference,
            route,
            amount: '',
            refundAddress: '',
            destinationAddress,
            accountNumber: account,
            receiveAsset: destination,
            source,
            tiers,
          };
        }
        const response = await this.createOrRecover(operation);
        this.assertResponse(operation, response);
        const actions = response.deposit_actions || (await this.api.actions(response.swap.id));
        this.validateManualActions(operation, actions);
        operation.response = response;
        operation.session = this.depositSession(operation, response, actions, false);
        await this.save(operation);
        return operation.session;
      },
      true
    );
  }

  async refreshDepositDetails(session: LayerswapDepositSession): Promise<LayerswapDetailedQuoteTier[]> {
    const record = (await this.records(session.accountNumber)).find((r) => r.session?.id === session.id);
    if (!record || record.amountMode !== 'variable') throw new Error('This deposit uses a fixed quote');
    // Estimate refreshes never replace funding instructions or require another payment review.
    const tiers = this.validateTiers(await this.api.detailedQuote(record.route));
    record.tiers = tiers;
    record.session!.tiers = tiers;
    await this.save(record, record.revision || 0);
    return tiers;
  }

  async depositQuote(source: LayerswapSource, destination: AssetId, destinationAddress: string, amount: string): Promise<LayerswapDepositQuote> {
    this.assertNewTransfersEnabled();
    await this.refreshCapabilities();
    const target = findLayerswapAsset(destination, this.networks);
    if (!target || !isLayerswapMainnet(source.network)) throw new Error('This deposit route is unavailable');
    const normalized = positiveAmount(amount);
    if (!new BigNumber(normalized).times(new BigNumber(10).pow(Number(source.token.decimals))).isInteger()) throw new Error('Amount has too many decimal places');
    const route: LayerswapRoute = {
      source_network: source.network.name,
      source_token: tokenId(source.token),
      destination_network: target.network.name,
      destination_token: tokenId(target.token),
      destination_address: destinationAddress,
      use_deposit_address: true,
    };
    const limits = await this.api.limits(route);
    if (new BigNumber(normalized).lt(limits.min_amount) || new BigNumber(normalized).gt(limits.max_amount))
      throw new Error(`Enter an amount between ${limits.min_amount} and ${limits.max_amount} ${source.token.symbol}`);
    const quote = await this.api.quote(route, normalized);
    validateQuote(quote);
    return { id: id(), route, source, destinationAsset: destination, destinationAddress, amount: normalized, quote, expiresAt: now() + 60 };
  }

  async createDeposit(quote: LayerswapDepositQuote, account: number, refundAddress: string): Promise<LayerswapDepositSession> {
    validateLayerswapRefundAddress(quote.source, refundAddress);
    const existing = (await this.records(account)).find((r) => r.quoteId === quote.id);
    if (
      existing &&
      (existing.sendAsset ||
        !sameAddress(existing.destinationAddress, quote.destinationAddress) ||
        !sameAddress(existing.refundAddress, refundAddress) ||
        existing.receiveAsset !== quote.destinationAsset ||
        existing.route.source_network !== quote.route.source_network ||
        existing.route.source_token !== quote.route.source_token ||
        !new BigNumber(existing.amount).eq(quote.amount))
    )
      throw new Error('This deposit was already prepared with different instructions. Reopen the saved deposit.');
    if (existing?.session && !existing.session.needsReview) return existing.session;
    if (quote.expiresAt <= now()) throw new Error('Deposit quote expired. Review a new quote.');
    if (!existing) {
      this.assertNewTransfersEnabled();
      const fresh = await this.api.quote(quote.route, quote.amount);
      validateQuote(fresh);
      if (!sameQuoteTerms(fresh, quote.quote)) throw new LayerswapDepositQuoteChangedError({ ...quote, quote: fresh, expiresAt: now() + 60 });
    }
    const operation: StoredOperation = existing || {
      referenceId: quote.id,
      quoteId: quote.id,
      route: quote.route,
      amount: quote.amount,
      destinationAddress: quote.destinationAddress,
      refundAddress,
      accountNumber: account,
      receiveAsset: quote.destinationAsset,
      source: quote.source,
      reviewedDepositQuote: quote,
    };
    const response = existing?.response ? await this.api.swap(existing.response.swap.id) : await this.createOrRecover(operation);
    this.assertResponse(operation, response);
    operation.response = response;
    await this.save(operation);
    const actions = response.deposit_actions || (await this.api.actions(response.swap.id));
    this.validateManualActions(operation, actions);
    const changed = !sameQuoteTerms(response.quote!, quote.quote);
    const session = this.depositSession(operation, response, actions, changed);
    operation.session = session;
    if (!changed) operation.reviewedDepositQuote = quote;
    await this.save(operation);
    if (changed) throw new LayerswapDepositQuoteChangedError({ ...quote, quote: response.quote!, expiresAt: now() + 60 });
    return operation.session!;
  }

  private validateManualActions(operation: StoredOperation, actions: LayerswapDepositAction[]): void {
    if (
      actions.length !== 1 ||
      actions[0].type !== 'manual_transfer' ||
      (actions[0].step != null && actions[0].step !== 'deposit') ||
      (actions[0].status != null && actions[0].status !== 'action_required') ||
      isExpired(actions[0].expires_at) ||
      actions[0].call_data ||
      !actions[0].to_address ||
      (operation.amountMode !== 'variable' && (!actions[0].amount_in_base_units || !/^\d+$/.test(actions[0].amount_in_base_units))) ||
      // Amountless deposits may still include a provider estimate. It is not a payment requirement.
      (operation.amountMode === 'variable' && actions[0].amount_in_base_units != null && !/^\d+$/.test(actions[0].amount_in_base_units))
    )
      throw new Error('This route does not provide compatible wallet/exchange deposit instructions');
    const action = actions[0];
    const source = operation.source!;
    if (
      action.network?.name !== source.network.name ||
      action.network.type !== source.network.type ||
      (source.network.type === 'evm' && action.network.chain_id !== source.network.chain_id) ||
      !action.token ||
      !sameToken(tokenId(action.token), tokenId(source.token), source.network.type) ||
      Number(action.token.decimals) !== Number(source.token.decimals)
    )
      throw new Error('Deposit instructions do not match the selected source');
    if (operation.amountMode !== 'variable' && !new BigNumber(action.amount_in_base_units!).eq(new BigNumber(operation.amount).times(new BigNumber(10).pow(Number(source.token.decimals)))))
      throw new Error('Deposit instructions do not match the reviewed amount');
    if (source.network.type === 'evm' || source.network.type === 'bitcoin') validateLayerswapRefundAddress(source, action.to_address!);
    else if (!/^[A-Za-z0-9:_-]{20,128}$/.test(action.to_address!)) throw new Error('Invalid external deposit address');
  }

  private depositStatus(response: LayerswapSwapResponse): TransferStatus {
    const funded = response.swap.transactions?.some((t) => t.type === 'input' && t.status !== 'failed' && !!t.transaction_hash && (t.amount == null || new BigNumber(t.amount).gt(0)));
    // Only the provider can resolve a swap; local expiry must not stop tracking delayed funding.
    return layerswapStatus(response.swap.status, !!funded);
  }

  private depositSession(operation: StoredOperation, response: LayerswapSwapResponse, actions: LayerswapDepositAction[], needsReview: boolean): LayerswapDepositSession {
    if (operation.amountMode !== 'variable') validateQuote(response.quote!);
    const status = this.depositStatus(response);
    const expired = status === 'waiting' && isExpired(response.swap.close_date);
    return {
      amountMode: operation.amountMode,
      tiers: operation.tiers,
      id: response.swap.id,
      accountNumber: operation.accountNumber,
      destinationAsset: operation.receiveAsset,
      destinationAddress: operation.destinationAddress,
      source: operation.source!,
      refundAddress: operation.refundAddress,
      amount: operation.amount,
      receiveAmount: String(response.quote?.receive_amount ?? ''),
      minimumReceiveAmount: String(response.quote?.min_receive_amount ?? ''),
      status,
      reviewedMinimumReceiveAmount: String((needsReview ? operation.reviewedDepositQuote?.quote : response.quote)?.min_receive_amount ?? response.quote?.min_receive_amount ?? ''),
      actions,
      needsReview: needsReview || expired,
      failureReason: expired ? EXPIRED_DEPOSIT_INSTRUCTIONS : undefined,
      createdAt: Math.floor(Date.parse(response.swap.created_date) / 1000),
      updatedAt: now(),
    };
  }

  async preparedDepositQuote(session: LayerswapDepositSession): Promise<LayerswapDepositQuote> {
    const record = (await this.records(session.accountNumber)).find((r) => r.session?.id === session.id);
    if (!record?.response || !record.source) throw new Error('Deposit preparation is missing');
    return {
      id: record.quoteId,
      route: record.route,
      source: record.source,
      destinationAsset: record.receiveAsset,
      destinationAddress: record.destinationAddress,
      amount: record.amount,
      quote: record.response.quote!,
      expiresAt: now() + 60,
    };
  }

  /** Discover incoming history by receiving address, including deposits from another device. */
  async depositHistory(account: number, destination: AssetId, address: string): Promise<LayerswapDepositSession[]> {
    if (!isBitcoinOrEvmMainnetAsset(destination) || !address.trim()) return [];
    const [rows, saved] = await Promise.all([this.api.explorer(address), this.depositSessions(account)]);
    const sessions = new Map<string, LayerswapDepositSession>();
    // Keep newly created pending deposits reachable while explorer indexing catches up.
    for (const session of saved) {
      if (session.destinationAsset === destination && sameAddress(session.destinationAddress, address) && !isTerminalStatus(session.status)) sessions.set(session.id, session);
    }
    for (const response of rows) {
      const { swap } = response;
      if (!swap || !sameAddress(swap.destination_address, address)) continue;
      const target = findLayerswapAsset(destination, [{ ...swap.destination_network, tokens: [swap.destination_token] }]);
      if (!target) continue;
      const local = saved.find(
        (session) =>
          session.id === swap.id &&
          session.destinationAsset === destination &&
          sameAddress(session.destinationAddress, address) &&
          session.source.network.name === swap.source_network.name &&
          session.source.network.type === swap.source_network.type &&
          String(session.source.network.chain_id) === String(swap.source_network.chain_id) &&
          sameToken(tokenId(session.source.token), tokenId(swap.source_token), swap.source_network.type) &&
          Number(session.source.token.decimals) === Number(swap.source_token.decimals)
      );
      const status = this.depositStatus(response);
      const payouts = swap.transactions?.filter(
        (transaction) =>
          transaction.type === 'output' &&
          transaction.status === 'completed' &&
          (!transaction.to || sameAddress(transaction.to, address)) &&
          transaction.network?.name === swap.destination_network.name &&
          transaction.token &&
          sameToken(tokenId(transaction.token), tokenId(swap.destination_token), swap.destination_network.type) &&
          new BigNumber(transaction.amount ?? NaN).isFinite() &&
          new BigNumber(transaction.amount!).gte(0)
      );
      sessions.set(swap.id, {
        ...local,
        historyOnly: !local,
        amountMode: local ? local.amountMode : 'variable',
        id: swap.id,
        accountNumber: account,
        destinationAsset: destination,
        destinationAddress: address,
        source: { network: swap.source_network, token: swap.source_token },
        refundAddress: local?.refundAddress || '',
        amount: String(local?.amount ?? swap.requested_amount ?? ''),
        receiveAmount: String(response.quote?.receive_amount ?? local?.receiveAmount ?? ''),
        minimumReceiveAmount: String(response.quote?.min_receive_amount ?? local?.minimumReceiveAmount ?? ''),
        settledAmount: status === 'completed' && payouts?.length ? payouts.reduce((sum, transaction) => sum.plus(transaction.amount!), new BigNumber(0)).toFixed() : local?.settledAmount,
        status,
        // Explorer history is never a source of instructions to send funds.
        actions: local?.actions || [],
        needsReview: local?.needsReview || (status === 'waiting' && !!local && local.status !== 'waiting'),
        failureReason: swap.fail_reason || (status !== 'waiting' && local?.failureReason === EXPIRED_DEPOSIT_INSTRUCTIONS ? undefined : local?.failureReason),
        createdAt: Math.floor(Date.parse(swap.created_date) / 1000),
        updatedAt: now(),
        transactionHashes: [...new Set([...(local?.transactionHashes || []), ...(swap.transactions?.map((transaction) => transaction.transaction_hash).filter(Boolean) || [])])],
      });
    }
    return [...sessions.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  async depositSessions(account: number): Promise<LayerswapDepositSession[]> {
    await this.pruneHistory(account);
    await this.recoverPreparations(account);
    const records = await this.records(account);
    return Promise.all(
      records
        .filter((r) => r.session)
        .map(async (r) => {
          const session = r.session!;
          let revision = r.revision || 0;
          const expiredAt = [r.response?.swap.close_date, ...session.actions.map((action) => action.expires_at)];
          if (session.status === 'waiting' && expiredAt.some(isExpired)) {
            session.needsReview = true;
            session.failureReason = EXPIRED_DEPOSIT_INSTRUCTIONS;
            await this.save(r, revision);
            revision = r.revision || 0;
          }
          if (!isTerminalStatus(session.status)) {
            try {
              const response = await this.poll(session.id);
              if (response) {
                const status = validateDepositData(() => {
                  this.assertResponse(r, response);
                  if (r.amountMode !== 'variable') validateQuote(response.quote!);
                  return this.depositStatus(response);
                });
                if (status === 'waiting') {
                  const actions = response.deposit_actions || (await this.api.actions(session.id));
                  validateDepositData(() => this.validateManualActions(r, actions));
                  const expired = isExpired(response.swap.close_date);
                  session.needsReview =
                    !!session.needsReview ||
                    expired ||
                    !sameFunding(session.actions, actions, r.amountMode === 'variable') ||
                    (r.amountMode !== 'variable' && (!r.reviewedDepositQuote || !sameQuoteTerms(r.reviewedDepositQuote.quote, response.quote!)));
                  if (expired) session.failureReason = EXPIRED_DEPOSIT_INSTRUCTIONS;
                  session.actions = actions;
                } else session.needsReview = false;
                session.reviewedMinimumReceiveAmount ??= String(r.reviewedDepositQuote?.quote.min_receive_amount ?? session.minimumReceiveAmount);
                session.receiveAmount = String(response.quote?.receive_amount ?? '');
                session.minimumReceiveAmount = String(response.quote?.min_receive_amount ?? '');
                const payouts = response.swap.transactions?.filter(
                  (t) =>
                    t.type === 'output' &&
                    t.status === 'completed' &&
                    (!t.to || sameAddress(t.to, r.destinationAddress)) &&
                    t.network?.name === r.route.destination_network &&
                    t.token &&
                    tokenId(t.token).toLowerCase() === r.route.destination_token.toLowerCase() &&
                    new BigNumber(t.amount ?? NaN).isFinite() &&
                    new BigNumber(t.amount!).gte(0)
                );
                if (status === 'completed' && payouts?.length) session.settledAmount = payouts.reduce((sum, t) => sum.plus(t.amount!), new BigNumber(0)).toFixed();
                r.response = response;
                session.status = status;
                session.updatedAt = now();
                session.failureReason = response.swap.fail_reason || (status !== 'waiting' && session.failureReason === EXPIRED_DEPOSIT_INSTRUCTIONS ? undefined : session.failureReason);
                session.transactionHashes = [...new Set([...(session.transactionHashes || []), ...(response.swap.transactions?.map((t) => t.transaction_hash).filter(Boolean) || [])])];
                await this.save(r, revision);
              }
            } catch (error) {
              if (error instanceof LayerswapDepositValidationError) {
                // Cached instructions remain hidden until a fresh validation and explicit review.
                session.needsReview = true;
                await this.save(r, revision).catch(() => {});
              }
              /* Retain the session during transport/storage failures. */
            }
          }
          return r.session!;
        })
    );
  }

  /** Recover creation journals even when navigation/restart lost the in-memory quote. No POST here. */
  private async recoverPreparations(account: number): Promise<void> {
    return withTransferLock(`layerz/recover/${this.key(account)}`, () => this.recoverPreparationsLocked(account), true);
  }

  private async recoverPreparationsLocked(account: number): Promise<void> {
    const records = await this.records(account);
    await Promise.all(
      records
        .filter((r) => !r.execution && !r.session && !r.creationRejected && now() >= (r.nextRecoveryAt || 0))
        .map(async (record) => {
          try {
            if (record.sendAsset && record.reviewedQuote && record.route.source_address) {
              await this.executeTransfer(record.reviewedQuote, account, record.destinationAddress, record.route.source_address);
            } else if (record.source) {
              const response = await this.createOrRecover(record);
              this.assertResponse(record, response);
              const actions = response.deposit_actions || (await this.api.actions(response.swap.id));
              this.validateManualActions(record, actions);
              record.response = response;
              record.session = this.depositSession(
                record,
                response,
                actions,
                record.amountMode !== 'variable' && (!record.reviewedDepositQuote || !sameQuoteTerms(record.reviewedDepositQuote.quote, response.quote!))
              );
              await this.save(record);
            }
          } catch (error) {
            const latest = (await this.records(account)).find((r) => r.referenceId === record.referenceId);
            if (latest && !latest.execution && !latest.session && !latest.creationRejected) {
              latest.recoveryAttempts = (latest.recoveryAttempts || 0) + 1;
              latest.nextRecoveryAt = now() + Math.max(recoveryDelay(latest.recoveryAttempts), error instanceof LayerswapApiError ? error.retryAfterSeconds || 0 : 0);
              await this.save(latest);
            }
            // Never re-POST an ambiguous creation, even after its recovery cooldown.
          }
        })
    );
  }
}
