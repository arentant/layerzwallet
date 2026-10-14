import { describe, expect, it, vi } from 'vitest';
import { canResumeTransfer, getWalletTransferTargets, supportsRecoverableFunding } from '../../services/transfer-capabilities';
import { TransferServiceManager } from '../../services/transfer-service-manager';
import { EXECUTION_DEPOSIT, EXECUTION_INSTANT, ITransferService, RecoverableTransferFunding, TransferExecution, TransferPair, TransferStatus } from '../../types/transfer';

function provider(name = 'AnotherBridge'): ITransferService & RecoverableTransferFunding {
  return {
    name,
    getSupportedPairs: () => [{ sendAssetId: 'native:bitcoin', receiveAssetId: 'native:rootstock' }],
    getQuote: vi.fn(),
    executeTransfer: vi.fn(),
    commitTransfer: vi.fn(),
    getOngoingTransfers: vi.fn(async () => []),
    getTimelineSteps: () => [],
    getPreparedExecution: vi.fn(),
    preparedQuote: vi.fn(),
    fundingRequest: vi.fn(),
    revalidate: vi.fn(),
    saveSignedTransaction: vi.fn(),
  };
}

function execution(overrides: Partial<TransferExecution> = {}): TransferExecution {
  return {
    id: 'saved',
    type: EXECUTION_DEPOSIT,
    serviceName: 'AnotherBridge',
    accountNumber: 0,
    sendAsset: 'native:bitcoin',
    receiveAsset: 'native:rootstock',
    sendAmount: '0.001',
    receiveAmount: '0.00098',
    createdAt: 0,
    updatedAt: 0,
    status: 'waiting',
    ...overrides,
  } as TransferExecution;
}

describe('wallet transfer UI capabilities', () => {
  it('allows any registered provider with the complete recovery capability to resume its transfer', () => {
    const manager = new TransferServiceManager([provider()]);
    const saved = execution();
    expect(canResumeTransfer(manager.getService(saved.serviceName), saved)).toBe(true);
  });

  it('requires signed-payment persistence before selecting the recoverable confirmation flow', () => {
    const incomplete: ITransferService = { ...provider(), saveSignedTransaction: undefined };
    expect(supportsRecoverableFunding(incomplete)).toBe(false);
    expect(canResumeTransfer(incomplete, execution())).toBe(false);
    expect(supportsRecoverableFunding(undefined)).toBe(false);
  });

  it('offers retry for a saved signed payment but not for externally detected funding', () => {
    const service = provider();
    expect(canResumeTransfer(service, execution({ status: 'confirming', signedTransaction: { rawTransaction: 'bytes', transactionHash: 'hash' } }))).toBe(true);
    expect(canResumeTransfer(service, execution({ status: 'confirming' }))).toBe(false);
    expect(canResumeTransfer(service, execution({ depositTxid: 'submitted' }))).toBe(false);
  });

  it.each<TransferStatus>(['pending', 'claimable', 'refunding', 'completed', 'failed', 'refunded', 'expired'])('hides deposit recovery for %s transfers', (status) => {
    expect(canResumeTransfer(provider(), execution({ status }))).toBe(false);
  });

  it('does not resume a different provider or a staged execution through deposit funding', () => {
    expect(canResumeTransfer(provider('DifferentBridge'), execution())).toBe(false);
    expect(canResumeTransfer(provider(), execution({ type: EXECUTION_INSTANT }))).toBe(false);
  });

  it('keeps native swap entry points available from other providers when Layerswap is absent', () => {
    const manager = new TransferServiceManager([provider('ExistingBridge')]);
    expect(getWalletTransferTargets(manager.getSupportedPairs(), 'native:bitcoin')).toEqual(['native:rootstock']);
  });

  it('limits the wallet UI to distinct mainnet Bitcoin/EVM routes supported for the selected source', () => {
    const pairs: TransferPair[] = [
      { sendAssetId: 'native:bitcoin', receiveAssetId: 'native:bitcoin' },
      { sendAssetId: 'native:bitcoin', receiveAssetId: 'native:rootstock' },
      { sendAssetId: 'native:bitcoin', receiveAssetId: 'native:rootstock' },
      { sendAssetId: 'native:bitcoin', receiveAssetId: 'native:citrea_testnet' },
      { sendAssetId: 'native:bitcoin', receiveAssetId: 'native:spark' },
      { sendAssetId: 'native:rootstock', receiveAssetId: 'native:citrea' },
      { sendAssetId: 'native:citrea_testnet', receiveAssetId: 'native:bitcoin' },
      { sendAssetId: 'native:spark', receiveAssetId: 'native:bitcoin' },
    ];
    expect(getWalletTransferTargets(pairs, 'native:bitcoin')).toEqual(['native:rootstock']);
    expect(getWalletTransferTargets(pairs, 'native:rootstock')).toEqual(['native:citrea']);
    expect(getWalletTransferTargets(pairs, 'native:citrea_testnet')).toEqual([]);
    expect(getWalletTransferTargets(pairs, 'native:spark')).toEqual([]);
    expect(getWalletTransferTargets(pairs, undefined)).toEqual([]);
  });
});
