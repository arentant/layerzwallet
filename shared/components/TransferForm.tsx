import React, { useLayoutEffect, useRef, useState } from 'react';
import BigNumber from 'bignumber.js';
import { IStorage } from '../types/IStorage';
import { IBackgroundCaller } from '../types/IBackgroundCaller';
import { AssetId } from '../types/asset';
import { getAssetInfo, isBitcoinOrEvmMainnetAsset } from '../models/asset-info';
import { AllNetworkInfos } from '../models/all-network-infos';
import { useTransferService } from '../hooks/useTransferService';
import { useWalletTransferHistory, useWalletTransferTargets } from '../hooks/useSupportedTransferPairs';
import { useLayerswapDeposit } from '../hooks/useLayerswapDeposit';
import { canResumeTransfer } from '../services/transfer-capabilities';
import { getStatusLabel, TransferExecution, TransferQuote, TransferQuoteChangedError } from '../types/transfer';
import { PreparedTransfer, TransferFlowController } from '../services/transfer-flow-controller';

interface ButtonProps {
  children: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  type?: 'button' | 'submit';
  'data-testid'?: string;
}
export interface TransferSelectProps {
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  ariaLabel: string;
  disabled?: boolean;
}
/** Use the host app's controls; this form owns no screen chrome or design system. */
export interface TransferControls {
  Button: React.ComponentType<ButtonProps>;
  ConfirmButton?: React.ComponentType<ButtonProps>;
  Input: React.ComponentType<React.InputHTMLAttributes<HTMLInputElement>>;
  Select: React.ComponentType<TransferSelectProps>;
}
interface FormProps {
  storage: IStorage;
  background: IBackgroundCaller;
  account: number;
  asset: AssetId;
  controls: TransferControls;
  requestMnemonic?: () => Promise<string>;
}
const label = (asset: AssetId) => {
  const info = getAssetInfo(asset);
  return `${info.ticker} · ${info.networkDisplayName}`;
};
const sourceKey = (source: { network: { name: string }; token: { contract?: string | null; asset?: string; symbol: string } }) =>
  `${source.network.name}:${source.token.contract || source.token.asset || source.token.symbol}`;

interface TransferReview {
  quote?: TransferQuote;
  prepared?: PreparedTransfer;
  execution?: TransferExecution;
}

export function TransferForm({ storage, background, account, asset: send, requestMnemonic, controls: { Button, ConfirmButton = Button, Input, Select } }: FormProps) {
  const manager = useTransferService(storage);
  const options = useWalletTransferTargets(manager, send);
  const controller = useRef<TransferFlowController | undefined>(undefined);
  const unlock = useRef(requestMnemonic);
  const needsAuthorization = Boolean(requestMnemonic);
  const generation = useRef(0);
  const working = useRef(false);
  const [review, setReview] = useState<TransferReview>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    unlock.current = requestMnemonic;
  }, [requestMnemonic]);
  useLayoutEffect(() => {
    let active = true;
    const pending = generation;
    controller.current = new TransferFlowController(manager, background, account, () => (active ? account : -1), needsAuthorization ? () => unlock.current!() : undefined);
    setReview({});
    setError('');
    return () => {
      active = false;
      pending.current++;
    };
  }, [manager, background, account, send, needsAuthorization]);

  const reset = () => {
    generation.current++;
    setReview({});
    setError('');
  };
  const run = async (action: () => Promise<TransferReview>) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    const current = generation.current;
    try {
      const next = await action();
      if (current === generation.current) setReview(next);
    } catch (e) {
      if (current !== generation.current) return;
      if (e instanceof TransferQuoteChangedError) setReview({ quote: e.quote, execution: e.execution });
      setError(e instanceof Error ? e.message : 'Transfer failed');
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  const flow = {
    busy,
    error,
    reset,
    fetchQuote: (source: AssetId, receive: AssetId, amount: string) => run(async () => ({ quote: await manager.getQuote(source, receive, amount) })),
    prepare: () =>
      run(async () => {
        if (!review.quote) throw new Error('Review a transfer quote first.');
        const prepared = await controller.current!.prepare(review.quote, review.execution);
        return { quote: prepared.quote, prepared, execution: prepared.execution };
      }),
    confirm: () =>
      run(async () => {
        if (!review.prepared) throw new Error('Review the transfer before confirming.');
        await controller.current!.confirm(review.prepared);
        return {};
      }),
    resume: (execution: TransferExecution) =>
      run(async () => {
        const provider = manager.getService(execution.serviceName);
        if (!canResumeTransfer(provider, execution)) throw new Error('This transfer cannot be resumed. Check its status.');
        const quote = await provider.preparedQuote(execution);
        const prepared = await controller.current!.prepare(quote, execution);
        return { quote: prepared.quote, prepared, execution: prepared.execution };
      }),
  };
  const history = useWalletTransferHistory(manager, account);
  const [receive, setReceive] = useState('');
  const [amount, setAmount] = useState('');
  const { quote, prepared } = review;
  const fee = prepared?.sendQuote;
  return (
    <section aria-label="Native swaps" style={{ textAlign: 'left', fontSize: 16 }}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (receive) void flow.fetchQuote(send, receive as AssetId, amount);
        }}
      >
        <p>Swap {label(send)}. Funds settle into this pocket.</p>
        <label>
          Amount
          <Input
            aria-label="Swap amount"
            data-testid="NativeSwapAmount"
            inputMode="decimal"
            value={amount}
            disabled={flow.busy}
            onChange={(event) => {
              setAmount(event.target.value);
              flow.reset();
            }}
            required
          />
        </label>
        <Select
          ariaLabel="Receive asset"
          value={receive}
          options={[{ value: '', label: 'Select target network' }, ...options.map((value) => ({ value, label: label(value) }))]}
          disabled={flow.busy}
          onChange={(value) => {
            setReceive(value);
            flow.reset();
          }}
        />
        <Button type="submit" disabled={flow.busy || !receive}>
          {flow.busy ? 'Working…' : 'Compare quotes'}
        </Button>
      </form>
      {flow.error ? <p role="alert">{flow.error}</p> : null}
      {quote ? (
        <section aria-label="Swap quote">
          <dl>
            <dt>Provider</dt>
            <dd>{quote.serviceName}</dd>
            <dt>You send</dt>
            <dd>
              {quote.sendAmount} {label(quote.sendAsset)}
            </dd>
            <dt>Estimated receive</dt>
            <dd>
              {quote.receiveAmount} {getAssetInfo(quote.receiveAsset).ticker}
            </dd>
            {quote.minimumReceiveAmount ? (
              <>
                <dt>Minimum receive</dt>
                <dd>
                  {quote.minimumReceiveAmount} {getAssetInfo(quote.receiveAsset).ticker}
                </dd>
              </>
            ) : null}
            <dt>Provider fee (included)</dt>
            <dd>
              {quote.fee} {quote.feeTicker}
            </dd>
            {fee && prepared ? (
              <>
                <dt>Network fee</dt>
                <dd>
                  {new BigNumber(fee.fee).div(new BigNumber(10).pow(AllNetworkInfos[getAssetInfo(prepared.execution.sendAsset).network].decimals)).toFixed()} {fee.feeTicker}
                </dd>
              </>
            ) : null}
            <dt>Estimated time</dt>
            <dd>{Math.max(1, Math.ceil(quote.estimatedTime / 60))} min</dd>
            {prepared ? (
              <>
                <dt>Destination</dt>
                <dd style={{ overflowWrap: 'anywhere' }}>{prepared.execution.settleAddress}</dd>
              </>
            ) : null}
          </dl>
          {prepared?.execution.signedTransaction ? <p>A signed deposit is saved. Retry sends the same transaction.</p> : null}
          {prepared ? (
            <ConfirmButton disabled={flow.busy} data-testid="NativeSwapConfirm" onClick={() => void flow.confirm().then(() => history.mutate())}>
              {prepared.execution.signedTransaction ? 'Retry saved deposit' : 'Confirm swap'}
            </ConfirmButton>
          ) : (
            <Button disabled={flow.busy} onClick={() => void flow.prepare()}>
              Review transfer
            </Button>
          )}
        </section>
      ) : null}
      {(history.data || [])
        .filter((execution) => execution.sendAsset === send && isBitcoinOrEvmMainnetAsset(execution.receiveAsset))
        .map((execution) => (
          <article key={execution.id} aria-label="Saved transfer">
            <p>
              {execution.sendAmount} {getAssetInfo(send).ticker} → {execution.receiveAmount} {getAssetInfo(execution.receiveAsset).ticker} · {execution.serviceName} ·{' '}
              {getStatusLabel(execution.status)}
            </p>
            {execution.failureReason ? <p>{execution.failureReason}</p> : null}
            {execution.signedTransaction ? <p style={{ overflowWrap: 'anywhere' }}>{execution.signedTransaction.transactionHash}</p> : null}
            {execution.transactionHashes?.map((hash) => (
              <p key={hash} style={{ overflowWrap: 'anywhere' }}>
                {hash}
              </p>
            ))}
            {canResumeTransfer(manager.getService(execution.serviceName), execution) ? (
              <Button
                disabled={flow.busy}
                onClick={() => {
                  setAmount(execution.sendAmount);
                  setReceive(execution.receiveAsset);
                  void flow.resume(execution);
                }}
              >
                Review saved transfer
              </Button>
            ) : null}
          </article>
        ))}
    </section>
  );
}

export function DepositForm({
  storage,
  background,
  account,
  asset: destination,
  controls: { Button, Input, Select },
  renderInstructions,
}: FormProps & { renderInstructions: (address: string) => React.ReactNode }) {
  const flow = useLayerswapDeposit(useTransferService(storage), background, destination, account);
  const [selected, setSelected] = useState('');
  const [amount, setAmount] = useState('');
  const [refund, setRefund] = useState('');
  const source = flow.sources.find((item) => sourceKey(item) === selected);
  const session = flow.session;
  const info = getAssetInfo(destination);
  return (
    <section aria-label="Receive from another network" style={{ textAlign: 'left', fontSize: 16 }}>
      <p>Receive {label(destination)} in this pocket.</p>
      {flow.canCreate ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (source) void flow.fetchQuote(source, amount);
          }}
        >
          <Select
            ariaLabel="Deposit source"
            value={selected}
            options={[
              { value: '', label: flow.loading ? 'Loading routes…' : 'Select network and token' },
              ...flow.sources.map((item) => ({ value: sourceKey(item), label: `${item.token.symbol} · ${item.network.display_name}` })),
            ]}
            disabled={flow.busy}
            onChange={(value) => {
              setSelected(value);
              setRefund('');
              flow.reset();
            }}
          />
          <label>
            Amount
            <Input
              aria-label="Amount"
              inputMode="decimal"
              value={amount}
              disabled={flow.busy}
              onChange={(event) => {
                setAmount(event.target.value);
                flow.reset();
              }}
              required
            />
          </label>
          <label>
            Refund address on the source network
            <Input aria-label="Refund address on the source network" value={refund} disabled={flow.busy} onChange={(event) => setRefund(event.target.value)} required />
          </label>
          <p>Use a refund address you control on the source network. Your sending wallet or exchange may charge a separate network or withdrawal fee.</p>
          <Button type="submit" disabled={flow.busy || !source}>
            Review deposit
          </Button>
        </form>
      ) : (
        <p>New deposits are unavailable. Select a saved deposit below.</p>
      )}
      {flow.error ? <p role="alert">{flow.error}</p> : null}
      {flow.quote && !session ? (
        <section aria-label="Deposit quote">
          <p>
            Estimated receive: {String(flow.quote.quote.receive_amount)} {info.ticker}
          </p>
          <p>
            Minimum receive: {String(flow.quote.quote.min_receive_amount)} {info.ticker}
          </p>
          <p>
            Provider fee (included): {String(flow.quote.quote.total_fee)} {flow.quote.source.token.symbol}
          </p>
          <Button disabled={flow.busy || !refund} onClick={() => void flow.create(refund)}>
            Get deposit instructions
          </Button>
        </section>
      ) : null}
      {session ? (
        <section aria-label="Deposit instructions">
          <p>{getStatusLabel(session.status)}</p>
          <p>
            {session.settledAmount ? 'Received' : 'Estimated receive'}: {session.settledAmount ?? session.receiveAmount} {info.ticker}. Minimum at review:{' '}
            {session.reviewedMinimumReceiveAmount ?? session.minimumReceiveAmount} {info.ticker}.
          </p>
          <p>
            Send exactly {session.amount} {session.source.token.symbol} on {session.source.network.display_name}.
          </p>
          {session.status === 'waiting' && !session.needsReview ? renderInstructions(session.actions[0].to_address!) : <p>Follow the transfer status before sending another payment.</p>}
          {session.failureReason ? <p>{session.failureReason}</p> : null}
          {session.transactionHashes?.map((hash) => (
            <p key={hash} style={{ overflowWrap: 'anywhere' }}>
              {hash}
            </p>
          ))}
        </section>
      ) : null}
      {flow.sessions
        .filter((item) => item.destinationAsset === destination)
        .map((item) => (
          <Button
            key={item.id}
            disabled={flow.busy}
            onClick={() => {
              setSelected(sourceKey(item.source));
              setAmount(item.amount);
              setRefund(item.refundAddress);
              void flow.open(item);
            }}
          >
            {item.amount} {item.source.token.symbol} · {item.needsReview ? 'Review updated terms' : getStatusLabel(item.status)}
          </Button>
        ))}
    </section>
  );
}
