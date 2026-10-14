import BigNumber from 'bignumber.js';
import * as BlueElectrum from '../blue_modules/BlueElectrum';
import { EvmWallet } from '../class/evm-wallet';
import { InterfaceSendQuotable, walletCanSendQuote } from '../class/wallets/interface-send-quotable';
import { getAssetInfo } from '../models/asset-info';
import { AllNetworkInfos } from '../models/all-network-infos';
import { TSupportedLazyInitWalletNetworks } from '../modules/wallet-utils';
import { IBackgroundCaller } from '../types/IBackgroundCaller';
import { SendQuote } from '../types/send-quote';
import { EXECUTION_CLAIM, EXECUTION_INSTANT, EXECUTION_SPARK_EXIT, isTerminalStatus, TransferExecution, TransferQuote, TransferQuoteChangedError } from '../types/transfer';
import { TransferServiceManager } from './transfer-service-manager';
import { withTransferLock } from './transfer-lock';

export interface PreparedTransfer {
  execution: TransferExecution;
  quote: TransferQuote;
  sendQuote?: SendQuote;
  wallet?: InterfaceSendQuotable;
}

/** UI-independent preparation and confirmation, with a snapshot of the selected pocket. */
export class TransferFlowController {
  private confirming = false;
  private active = true;
  constructor(
    private readonly manager: TransferServiceManager,
    private readonly background: IBackgroundCaller,
    private readonly account: number,
    private readonly currentAccount: () => number,
    private readonly requestMnemonic?: () => Promise<string>
  ) {}

  cancel(): void {
    this.active = false;
  }

  isActive(): boolean {
    return this.active && this.currentAccount() === this.account;
  }

  private assertAccount(): void {
    if (!this.active) throw new Error('Transfer confirmation was closed. Review the transfer before continuing.');
    if (this.currentAccount() !== this.account) throw new Error('The selected pocket changed. Review a new quote.');
  }

  async prepare(quote: TransferQuote, previous?: TransferExecution, depositDestination?: string): Promise<PreparedTransfer> {
    this.assertAccount();
    const sendInfo = getAssetInfo(quote.sendAsset);
    const receiveInfo = getAssetInfo(quote.receiveAsset);
    const destinationAddress = depositDestination || previous?.settleAddress;
    const [from, destination] = await Promise.all([
      this.background.getAddress(sendInfo.network, this.account),
      destinationAddress ? Promise.resolve(destinationAddress) : this.background.getAddress(receiveInfo.network, this.account),
    ]);
    this.assertAccount();
    let execution = previous || (await this.manager.executeTransfer(quote, this.account, destination, from));
    const provider = this.manager.getService(execution.serviceName);
    if (provider?.getPreparedExecution) execution = await provider.getPreparedExecution(execution.id, this.account);
    this.assertAccount();
    if (
      execution.accountNumber !== this.account ||
      execution.sendAsset !== quote.sendAsset ||
      execution.receiveAsset !== quote.receiveAsset ||
      (!(execution.type === EXECUTION_INSTANT && sendInfo.network === receiveInfo.network) &&
        (execution.settleAddress || (execution.type === EXECUTION_CLAIM ? execution.depositAddress : undefined)) !== destination) ||
      !new BigNumber(execution.sendAmount).eq(quote.sendAmount)
    )
      throw new Error('Prepared transfer does not match this pocket or route');
    const reviewed = provider?.preparedQuote
      ? await provider.preparedQuote(execution)
      : { ...quote, receiveAmount: execution.receiveAmount, minimumReceiveAmount: execution.minimumReceiveAmount ?? quote.minimumReceiveAmount };
    this.assertAccount();
    if (execution.signedTransaction || execution.type === EXECUTION_INSTANT || execution.type === EXECUTION_SPARK_EXIT) return { execution, quote: reviewed };
    const network = AllNetworkInfos[sendInfo.network];
    let wallet: InterfaceSendQuotable;
    if (network.isEVM) {
      const evm = new EvmWallet();
      evm.network = sendInfo.network;
      wallet = evm;
    } else {
      const candidate = await this.background.lazyInitWallet(sendInfo.network as TSupportedLazyInitWalletNetworks, this.account);
      if (!walletCanSendQuote(candidate)) throw new Error('Sending is unavailable for this network');
      wallet = candidate;
    }
    const request = provider?.fundingRequest
      ? provider.fundingRequest(execution)
      : {
          toAddress: execution.depositAddress || '',
          amount: new BigNumber(quote.sendAmount).times(new BigNumber(10).pow(sendInfo.decimals)).toFixed(0),
          tokenId: sendInfo.tokenId,
        };
    const sendQuote = await wallet.getSendQuote({ ...request, fromAddress: from });
    this.assertAccount();
    return { execution, quote: reviewed, sendQuote, wallet };
  }

  async confirm(prepared: PreparedTransfer): Promise<string> {
    if (this.confirming) throw new Error('This transfer is already being confirmed');
    this.confirming = true;
    try {
      const { execution } = prepared;
      return await withTransferLock(`layerz/confirm/${execution.serviceName}/${execution.accountNumber}/${execution.id}`, () => this.confirmLocked(prepared));
    } finally {
      this.confirming = false;
    }
  }

  private async confirmLocked(prepared: PreparedTransfer): Promise<string> {
    this.assertAccount();
    const { execution, wallet, sendQuote, quote } = prepared;
    if (execution.accountNumber !== this.account) throw new Error('Transfer belongs to another pocket');
    const provider = this.manager.getService(execution.serviceName);
    const assertQuoteValid = () => {
      // Native boarding deposits do not depend on a provider exchange quote.
      if (execution.type !== EXECUTION_CLAIM && quote.expiresAt <= Math.floor(Date.now() / 1000)) throw new Error('Quote expired. Review a new quote.');
    };
    const reload = async () => {
      if (provider?.getPreparedExecution) {
        const saved = await provider.getPreparedExecution(execution.id, this.account);
        if (
          saved.serviceName !== execution.serviceName ||
          saved.sendAsset !== quote.sendAsset ||
          saved.receiveAsset !== quote.receiveAsset ||
          saved.settleAddress !== execution.settleAddress ||
          !new BigNumber(saved.sendAmount).eq(quote.sendAmount)
        )
          throw new Error('Saved transfer does not match the reviewed route');
        Object.assign(execution, saved);
        execution.signedTransaction = saved.signedTransaction;
        execution.depositTxid = saved.depositTxid;
      }
      this.assertAccount();
      if (execution.depositTxid) throw new Error('This transfer has already been submitted. Check its status.');
      if (isTerminalStatus(execution.status)) throw new Error('This transfer no longer accepts a deposit. Check its status.');
      if (provider?.getPreparedExecution && execution.status !== 'waiting' && !(execution.status === 'confirming' && execution.signedTransaction))
        throw new Error('This transfer is already funded. Check its status.');
    };
    await reload();
    if (execution.type === EXECUTION_INSTANT || execution.type === EXECUTION_SPARK_EXIT) {
      assertQuoteValid();
      if (this.requestMnemonic) await this.requestMnemonic();
      this.assertAccount();
      assertQuoteValid();
      const submitted = await this.manager.executeInstantSwap(execution.id);
      Object.assign(execution, submitted);
      await this.manager.commitTransfer(execution);
      return execution.depositTxid || execution.providerId || execution.id;
    }
    if (!execution.signedTransaction) {
      assertQuoteValid();
      if (!wallet || !sendQuote) throw new Error('Transfer is not ready for confirmation');
      const mnemonic = this.requestMnemonic ? await this.requestMnemonic() : await this.background.getMasterSeed();
      this.assertAccount();
      assertQuoteValid();
      await provider?.revalidate?.(execution, quote);
      this.assertAccount();
      await this.manager.commitTransfer(execution);
      await reload();
      if (!execution.signedTransaction) {
        if (provider?.fundingRequest) {
          const request = provider.fundingRequest(execution);
          const fields = ['toAddress', 'amount', 'tokenId', 'evmData', 'opReturnHex', 'memo'] as const;
          if (fields.some((field) => request[field] !== sendQuote.request[field]))
            throw new TransferQuoteChangedError(provider.preparedQuote ? await provider.preparedQuote(execution) : quote, execution);
        }
        this.assertAccount();
        assertQuoteValid();
        const txid = await wallet.executeSendQuote(
          sendQuote,
          mnemonic,
          this.account,
          provider?.saveSignedTransaction
            ? {
                beforeBroadcast: async (signed) => {
                  this.assertAccount();
                  await provider.saveSignedTransaction!(execution, signed);
                  if (execution.signedTransaction?.rawTransaction !== signed.rawTransaction || execution.signedTransaction.transactionHash !== signed.transactionHash)
                    throw new Error('A different signed deposit is already saved. Reopen the saved transfer.');
                  this.assertAccount();
                },
              }
            : undefined
        );
        // beforeBroadcast asynchronously populates this field; refresh TypeScript's narrowed view.
        execution.depositTxid = (execution as TransferExecution).signedTransaction?.transactionHash || txid;
      }
    }
    if (!execution.depositTxid && execution.signedTransaction) {
      // Only an explicit confirmation retries the exact signed bytes. Never sign another payment.
      await this.manager.commitTransfer(execution);
      this.assertAccount();
      const network = getAssetInfo(execution.sendAsset).network;
      if (network === 'bitcoin') {
        if (!BlueElectrum.mainConnected) await BlueElectrum.connectMain();
        this.assertAccount();
        await BlueElectrum.broadcastV2(execution.signedTransaction.rawTransaction);
      } else {
        await new EvmWallet().broadcastTransaction(network, execution.signedTransaction.rawTransaction);
      }
      execution.depositTxid = execution.signedTransaction.transactionHash;
    }
    execution.status = 'confirming';
    await this.manager.commitTransfer(execution);
    if (!execution.depositTxid) throw new Error('The funding transaction was not submitted');
    return execution.depositTxid;
  }
}
