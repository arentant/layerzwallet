import { describe, expect, it, vi } from 'vitest';
import { TransferFlowController, PreparedTransfer } from '../../services/transfer-flow-controller';
import { TransferServiceManager } from '../../services/transfer-service-manager';
import { IBackgroundCaller } from '../../types/IBackgroundCaller';
import { SendExecutionOptions } from '../../types/send-quote';
import { EXECUTION_CLAIM, EXECUTION_INSTANT, ITransferService, RecoverableTransferFunding, TransferQuoteChangedError } from '../../types/transfer';
import { NativeDepositTransferService } from '../../services/transfer-service-native-deposit';
import { IStorage } from '../../types/IStorage';
import { canResumeTransfer, supportsRecoverableFunding } from '../../services/transfer-capabilities';

const { broadcast, connect } = vi.hoisted(() => ({ broadcast: vi.fn(), connect: vi.fn() }));
vi.mock('../../blue_modules/BlueElectrum', () => ({ mainConnected: true, broadcastV2: broadcast, connectMain: connect }));

function fixture() {
  const provider: ITransferService & RecoverableTransferFunding = {
    name: 'FixtureBridge',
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
  vi.spyOn(provider, 'revalidate').mockResolvedValue();
  const commit = vi.spyOn(provider, 'commitTransfer').mockResolvedValue();
  const manager = new TransferServiceManager([provider]);
  let account = 0;
  const background = { getMasterSeed: vi.fn(async () => 'test-seed') } as unknown as IBackgroundCaller;
  const controller = new TransferFlowController(manager, background, 0, () => account);
  const prepared: PreparedTransfer = {
    quote: {
      id: 'quote',
      serviceName: provider.name,
      sendAsset: 'native:bitcoin',
      receiveAsset: 'native:rootstock',
      sendAmount: '0.001',
      receiveAmount: '0.00099',
      fee: '0.00001',
      feeTicker: 'BTC',
      rate: '1',
      estimatedTime: 100,
      expiresAt: Math.floor(Date.now() / 1000) + 60,
    },
    execution: {
      type: 'deposit-address',
      id: 'swap',
      serviceName: provider.name,
      accountNumber: 0,
      sendAsset: 'native:bitcoin',
      receiveAsset: 'native:rootstock',
      sendAmount: '0.001',
      receiveAmount: '0.00099',
      status: 'waiting',
      createdAt: 0,
      updatedAt: 0,
    },
    sendQuote: { request: { toAddress: 'recipient', amount: '100000' }, fee: '100', feeTicker: 'BTC', _prepared: {} },
    wallet: {
      getSendQuote: vi.fn(),
      executeSendQuote: vi.fn(async (_q, _seed, _account, options?: SendExecutionOptions) => {
        await options?.beforeBroadcast?.({ rawTransaction: 'exact-signed-bytes', transactionHash: 'known-hash' });
        return 'known-hash';
      }),
    },
  };
  vi.spyOn(provider, 'getPreparedExecution').mockImplementation(async () => structuredClone(prepared.execution) as Awaited<ReturnType<typeof provider.getPreparedExecution>>);
  vi.spyOn(provider, 'fundingRequest').mockImplementation(() => prepared.sendQuote!.request);
  vi.spyOn(provider, 'preparedQuote').mockImplementation(async () => prepared.quote);
  vi.spyOn(provider, 'saveSignedTransaction').mockImplementation(async (execution, signed) => {
    execution.signedTransaction = signed;
    await provider.commitTransfer(execution);
  });
  return {
    controller,
    prepared,
    provider,
    commit,
    background,
    manager,
    changeAccount: () => {
      account = 1;
    },
  };
}

describe('native transfer confirmation', () => {
  it('prepares and funds an ordinary deposit provider through the shared controller', async () => {
    const { prepared, background } = fixture();
    const execution = { ...prepared.execution, serviceName: 'SideShift', settleAddress: 'destination', depositAddress: 'deposit' };
    const provider: ITransferService = {
      name: 'SideShift',
      getSupportedPairs: () => [],
      getQuote: vi.fn(),
      executeTransfer: vi.fn(async () => execution),
      commitTransfer: vi.fn(async () => {}),
      getOngoingTransfers: vi.fn(async () => []),
      getTimelineSteps: () => [],
    };
    background.getAddress = vi.fn(async (network) => (network === 'bitcoin' ? 'source' : 'destination'));
    background.lazyInitWallet = vi.fn(async () => prepared.wallet!) as unknown as IBackgroundCaller['lazyInitWallet'];
    vi.mocked(prepared.wallet!.getSendQuote).mockImplementation(async (request) => ({ ...prepared.sendQuote!, request }));
    const controller = new TransferFlowController(new TransferServiceManager([provider]), background, 0, () => 0);
    const result = await controller.prepare({ ...prepared.quote, serviceName: provider.name });
    expect(provider.executeTransfer).toHaveBeenCalledWith(expect.objectContaining({ serviceName: 'SideShift' }), 0, 'destination', 'source');
    expect(result.sendQuote?.request).toEqual({ toAddress: 'deposit', amount: '100000', fromAddress: 'source', tokenId: undefined });
    expect(await controller.confirm(result)).toBe('known-hash');
    expect(result.execution).toMatchObject({ depositTxid: 'known-hash', status: 'confirming' });
    expect(provider.commitTransfer).toHaveBeenCalledTimes(2);
    expect(prepared.wallet!.executeSendQuote).toHaveBeenCalledOnce();
  });

  it.each([true, false])('preserves native boarding and the auto-claim choice (%s) through shared funding', async (autoClaim) => {
    const { prepared, background } = fixture();
    const records = new Map<string, string>();
    const storage: IStorage = {
      getItem: async (key) => records.get(key) || '',
      setItem: async (key, value) => {
        records.set(key, value);
      },
    };
    const provider = new NativeDepositTransferService(storage);
    const commit = vi.spyOn(provider, 'commitTransfer');
    background.getAddress = vi.fn(async () => 'source');
    background.lazyInitWallet = vi.fn(async () => prepared.wallet!) as unknown as IBackgroundCaller['lazyInitWallet'];
    vi.mocked(prepared.wallet!.getSendQuote).mockImplementation(async (request) => ({ ...prepared.sendQuote!, request }));
    const controller = new TransferFlowController(new TransferServiceManager([provider]), background, 0, () => 0);
    const result = await controller.prepare({ ...prepared.quote, serviceName: 'Native', receiveAsset: 'native:spark', expiresAt: 0 }, undefined, 'boarding-address');
    expect(result.execution.type).toBe(EXECUTION_CLAIM);
    if (result.execution.type !== EXECUTION_CLAIM) throw new Error('Expected native claim');
    result.execution.autoClaim = autoClaim;
    expect(result.sendQuote?.request.toAddress).toBe('boarding-address');
    expect(background.getAddress).toHaveBeenCalledOnce();
    expect(background.getAddress).toHaveBeenCalledWith('bitcoin', 0);
    expect(await controller.confirm(result)).toBe('known-hash');
    expect(commit).toHaveBeenLastCalledWith(expect.objectContaining({ type: EXECUTION_CLAIM, autoClaim, depositTxid: 'known-hash' }));
  });

  it('prepares an in-place instant swap without requiring an external settlement address', async () => {
    const { prepared, background } = fixture();
    const quote = { ...prepared.quote, serviceName: 'Flashnet', sendAsset: 'native:spark' as const, receiveAsset: 'token:spark:usdb' as const };
    const execution = { ...prepared.execution, type: EXECUTION_INSTANT, serviceName: quote.serviceName, sendAsset: quote.sendAsset, receiveAsset: quote.receiveAsset };
    const provider = { name: 'Flashnet', executeTransfer: vi.fn(async () => execution) } as unknown as ITransferService;
    background.getAddress = vi.fn(async () => 'spark-address');
    background.lazyInitWallet = vi.fn();
    const controller = new TransferFlowController(new TransferServiceManager([provider]), background, 0, () => 0);
    expect((await controller.prepare(quote)).execution.type).toBe(EXECUTION_INSTANT);
    expect(background.lazyInitWallet).not.toHaveBeenCalled();
  });

  it('selects and prepares a recoverable provider without a provider-name or class check', async () => {
    const { provider, prepared, controller, background } = fixture();
    prepared.execution.settleAddress = 'destination';
    expect(supportsRecoverableFunding(provider)).toBe(true);
    expect(canResumeTransfer(provider, prepared.execution)).toBe(true);
    background.getAddress = vi.fn(async () => 'destination');
    background.lazyInitWallet = vi.fn(async () => prepared.wallet!) as unknown as IBackgroundCaller['lazyInitWallet'];
    vi.mocked(provider.executeTransfer).mockResolvedValue(prepared.execution);
    vi.mocked(prepared.wallet!.getSendQuote).mockResolvedValue(prepared.sendQuote!);

    const result = await controller.prepare(prepared.quote);
    expect(result.quote.serviceName).toBe('FixtureBridge');
    expect(provider.getPreparedExecution).toHaveBeenCalledWith('swap', 0);
    expect(prepared.wallet!.getSendQuote).toHaveBeenCalledWith({ ...prepared.sendQuote!.request, fromAddress: 'destination' });
    expect(prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
    expect(await controller.confirm(result)).toBe('known-hash');
  });

  it('persists signed bytes before completion and only signs after explicit confirmation', async () => {
    const { controller, prepared, commit } = fixture();
    expect(prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
    expect(await controller.confirm(prepared)).toBe('known-hash');
    expect(commit.mock.calls.some(([execution]) => execution.signedTransaction?.rawTransaction === 'exact-signed-bytes')).toBe(true);
    expect(prepared.execution.depositTxid).toBe('known-hash');
    await expect(controller.confirm(prepared)).rejects.toThrow('already been submitted');
    expect(prepared.wallet!.executeSendQuote).toHaveBeenCalledTimes(1);
  });

  it('rejects pocket switches before requesting the seed or signing', async () => {
    const { controller, prepared, background, changeAccount } = fixture();
    changeAccount();
    await expect(controller.confirm(prepared)).rejects.toThrow('pocket changed');
    expect(background.getMasterSeed).not.toHaveBeenCalled();
    expect(prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
  });

  it('stops signing if the form closes or pocket changes while the password dialog is open', async () => {
    const { manager, background, prepared } = fixture();
    let active = true;
    const unlock = async () => {
      active = false;
      return 'authorized-seed';
    };
    const controller = new TransferFlowController(manager, background, 0, () => (active ? 0 : -1), unlock);
    await expect(controller.confirm(prepared)).rejects.toThrow('pocket changed');
    expect(prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
  });

  it('stops signing if the pocket changes during quote revalidation', async () => {
    const { controller, prepared, provider, changeAccount } = fixture();
    vi.mocked(provider.revalidate).mockImplementationOnce(async () => changeAccount());
    await expect(controller.confirm(prepared)).rejects.toThrow('pocket changed');
    expect(prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
  });

  it('rejects duplicate simultaneous confirmations', async () => {
    const { controller, prepared } = fixture();
    const first = controller.confirm(prepared);
    await expect(controller.confirm(prepared)).rejects.toThrow('already being confirmed');
    await first;
  });

  it('rejects confirmations from another controller for the same execution', async () => {
    const { controller, prepared, manager, background } = fixture();
    let release!: () => void;
    vi.mocked(background.getMasterSeed).mockImplementationOnce(
      () =>
        new Promise((done) => {
          release = () => done('test-seed');
        })
    );
    const first = controller.confirm(prepared);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const second = new TransferFlowController(manager, background, 0, () => 0);
    await expect(second.confirm({ ...prepared, execution: structuredClone(prepared.execution) })).rejects.toThrow('already being confirmed');
    release();
    await first;
    expect(prepared.wallet!.executeSendQuote).toHaveBeenCalledTimes(1);
  });

  it('reloads saved signed bytes instead of signing a stale prepared payment', async () => {
    const { controller, prepared, provider, background } = fixture();
    vi.mocked(provider.getPreparedExecution).mockResolvedValue({
      ...prepared.execution,
      type: 'deposit-address',
      signedTransaction: { rawTransaction: 'first-payment', transactionHash: 'first-hash' },
    });
    broadcast.mockClear();
    expect(await controller.confirm(prepared)).toBe('first-hash');
    expect(broadcast).toHaveBeenCalledWith('first-payment');
    expect(background.getMasterSeed).not.toHaveBeenCalled();
    expect(prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
  });

  it('rejects stale confirmation after another view has submitted the transfer', async () => {
    const { controller, prepared, provider } = fixture();
    vi.mocked(provider.getPreparedExecution).mockResolvedValue({ ...prepared.execution, type: 'deposit-address', depositTxid: 'already-sent' });
    await expect(controller.confirm(prepared)).rejects.toThrow('already been submitted');
    expect(prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
  });

  it('rejects signing when the provider already detected funding without a local hash', async () => {
    const { controller, prepared, provider } = fixture();
    vi.mocked(provider.getPreparedExecution).mockResolvedValue({ ...prepared.execution, type: 'deposit-address', status: 'pending' });
    await expect(controller.confirm(prepared)).rejects.toThrow('already funded');
    expect(prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
  });

  it('rejects a conflicting signature before the wallet can broadcast it', async () => {
    const { controller, prepared, provider } = fixture();
    const submit = vi.fn();
    vi.mocked(prepared.wallet!.executeSendQuote).mockImplementationOnce(async (_q, _seed, _account, options) => {
      await options!.beforeBroadcast!({ rawTransaction: 'second-payment', transactionHash: 'second-hash' });
      submit();
      return 'second-hash';
    });
    vi.mocked(provider.saveSignedTransaction).mockImplementationOnce(async (execution) => {
      execution.signedTransaction = { rawTransaction: 'first-payment', transactionHash: 'first-hash' };
    });
    await expect(controller.confirm(prepared)).rejects.toThrow('different signed deposit');
    expect(submit).not.toHaveBeenCalled();
    expect(prepared.execution.depositTxid).toBeUndefined();
  });

  it('requires review when persisted funding instructions no longer match the prepared wallet transaction', async () => {
    const { controller, prepared, provider } = fixture();
    vi.mocked(provider.fundingRequest).mockReturnValue({ ...prepared.sendQuote!.request, toAddress: 'changed-recipient' });
    await expect(controller.confirm(prepared)).rejects.toBeInstanceOf(TransferQuoteChangedError);
    expect(prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
  });

  it('cancels signing when mobile closes during seed retrieval or revalidation', async () => {
    const { controller, prepared, background } = fixture();
    vi.mocked(background.getMasterSeed).mockImplementationOnce(async () => {
      controller.cancel();
      return 'test-seed';
    });
    await expect(controller.confirm(prepared)).rejects.toThrow('confirmation was closed');
    expect(controller.isActive()).toBe(false);
    expect(prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
    const next = fixture();
    vi.mocked(next.provider.revalidate).mockImplementationOnce(async () => next.controller.cancel());
    await expect(next.controller.confirm(next.prepared)).rejects.toThrow('confirmation was closed');
    expect(next.prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
  });

  it('retries only the same signed bytes after an uncertain broadcast, without signing again', async () => {
    const { controller, prepared } = fixture();
    vi.mocked(prepared.wallet!.executeSendQuote).mockImplementationOnce(async (_q, _seed, _account, options) => {
      await options?.beforeBroadcast?.({ rawTransaction: 'exact-signed-bytes', transactionHash: 'known-hash' });
      throw new Error('broadcast timeout');
    });
    await expect(controller.confirm(prepared)).rejects.toThrow('broadcast timeout');
    broadcast.mockResolvedValueOnce('ok');
    expect(await controller.confirm(prepared)).toBe('known-hash');
    expect(broadcast).toHaveBeenCalledWith('exact-signed-bytes');
    expect(prepared.wallet!.executeSendQuote).toHaveBeenCalledTimes(1);
  });

  it('does not sign when quote revalidation fails or wallet rejects', async () => {
    const { controller, prepared, provider } = fixture();
    vi.mocked(provider.revalidate).mockRejectedValueOnce(new Error('quote changed'));
    await expect(controller.confirm(prepared)).rejects.toThrow('quote changed');
    expect(prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
    vi.mocked(prepared.wallet!.executeSendQuote).mockRejectedValueOnce(new Error('wallet rejected'));
    await expect(controller.confirm(prepared)).rejects.toThrow('wallet rejected');
    expect(prepared.execution.signedTransaction).toBeUndefined();
  });

  it('requires durable storage before an explicit retry broadcasts saved bytes', async () => {
    const { controller, prepared, commit } = fixture();
    prepared.execution.signedTransaction = { rawTransaction: 'saved-bytes', transactionHash: 'saved-hash' };
    broadcast.mockClear();
    commit.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(controller.confirm(prepared)).rejects.toThrow('storage unavailable');
    expect(broadcast).not.toHaveBeenCalled();
    expect(prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
  });

  it('uses the platform password dialog and stops when authorization is cancelled', async () => {
    const { manager, background, prepared } = fixture();
    const unlock = vi.fn().mockRejectedValueOnce(new Error('User cancelled password entry')).mockResolvedValue('authorized-seed');
    const controller = new TransferFlowController(manager, background, 0, () => 0, unlock);
    await expect(controller.confirm(prepared)).rejects.toThrow('User cancelled password entry');
    expect(background.getMasterSeed).not.toHaveBeenCalled();
    expect(prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
    await controller.confirm(prepared);
    expect(prepared.wallet!.executeSendQuote).toHaveBeenCalledWith(prepared.sendQuote, 'authorized-seed', 0, expect.any(Object));
  });

  it('requires another review if the quote expires while the password dialog is open', async () => {
    const { manager, background, prepared } = fixture();
    const initialTime = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(initialTime);
    const unlock = async () => {
      clock.mockReturnValue(initialTime + 61_000);
      return 'authorized-seed';
    };
    try {
      const controller = new TransferFlowController(manager, background, 0, () => 0, unlock);
      await expect(controller.confirm(prepared)).rejects.toThrow('Quote expired');
      expect(prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('does not sign if the quote expires during provider revalidation', async () => {
    const { controller, prepared, provider } = fixture();
    const initialTime = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(initialTime);
    vi.mocked(provider.revalidate).mockImplementationOnce(async () => {
      clock.mockReturnValue(initialTime + 61_000);
    });
    try {
      await expect(controller.confirm(prepared)).rejects.toThrow('Quote expired');
      expect(prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('runs staged providers through the existing executeInstantSwap path', async () => {
    const { manager, background, prepared } = fixture();
    prepared.execution = { ...prepared.execution, type: EXECUTION_INSTANT, serviceName: 'Atomiq' };
    prepared.quote.serviceName = 'Atomiq';
    const submit = vi.spyOn(manager, 'executeInstantSwap').mockResolvedValue({ ...prepared.execution, status: 'confirming', depositTxid: 'atomiq-deposit' });
    vi.spyOn(manager, 'commitTransfer').mockResolvedValue();
    const unlock = vi.fn(async () => 'authorized-seed');
    const controller = new TransferFlowController(manager, background, 0, () => 0, unlock);
    expect(await controller.confirm(prepared)).toBe('atomiq-deposit');
    expect(unlock).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith(prepared.execution.id);
    expect(prepared.wallet!.executeSendQuote).not.toHaveBeenCalled();
  });

  it('prepares staged providers without constructing a deposit-address payment', async () => {
    const { prepared, background } = fixture();
    const execution = { ...prepared.execution, type: EXECUTION_INSTANT, serviceName: 'Atomiq', settleAddress: 'destination' };
    const provider = { name: 'Atomiq', executeTransfer: vi.fn(async () => execution) } as unknown as ITransferService;
    const manager = new TransferServiceManager([provider]);
    background.getAddress = vi.fn(async () => 'destination');
    background.lazyInitWallet = vi.fn();
    const controller = new TransferFlowController(manager, background, 0, () => 0);
    const result = await controller.prepare({ ...prepared.quote, serviceName: 'Atomiq' });
    expect(result.execution.type).toBe(EXECUTION_INSTANT);
    expect(result.sendQuote).toBeUndefined();
    expect(background.lazyInitWallet).not.toHaveBeenCalled();
  });
});
