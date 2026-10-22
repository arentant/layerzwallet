import React, { useLayoutEffect, useRef, useState } from 'react';
import BigNumber from 'bignumber.js';
import { depositSummaryRows, depositTierRows, shareDepositDetails } from '../models/deposit-details';
import { SectionContainer } from './SectionContainer';
import './ReceiveFlow.css';
import { IStorage } from '../types/IStorage';
import { IBackgroundCaller } from '../types/IBackgroundCaller';
import { AssetId } from '../types/asset';
import { getAssetInfo, isBitcoinOrEvmMainnetAsset } from '../models/asset-info';
import { AllNetworkInfos } from '../models/all-network-infos';
import { useTransferService } from '../hooks/useTransferService';
import { useWalletTransferHistory, useWalletTransferTargets } from '../hooks/useSupportedTransferPairs';
import { useLayerswapDeposit } from '../hooks/useLayerswapDeposit';
import { canResumeTransfer } from '../services/transfer-capabilities';
import { isActiveStatus, getStatusLabel, TransferExecution, TransferQuote, TransferQuoteChangedError } from '../types/transfer';
import { PreparedTransfer, TransferFlowController } from '../services/transfer-flow-controller';

interface ButtonProps {
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  'aria-label'?: string;
  'aria-describedby'?: string;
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

export type DepositIconName = 'external' | 'direct' | 'back' | 'close' | 'chevron' | 'search' | 'clock' | 'check' | 'alert' | 'refresh' | 'share' | 'history';

export function DepositForm({
  storage,
  background,
  account,
  asset: destination,
  controls: { Button, Input },
  renderInstructions,
  onDirect,
  onClose,
  backRef,
  receivingLabel,
  icons = {},
  destinationIcon,
}: Omit<FormProps, 'asset'> & {
  asset?: AssetId;
  receivingLabel?: string;
  icons?: Partial<Record<DepositIconName, React.ReactNode>>;
  destinationIcon?: React.ReactNode;
  renderInstructions: (address: string) => React.ReactNode;
  onDirect: (skipMethod?: boolean) => void;
  onClose: () => void;
  backRef?: React.MutableRefObject<(() => void) | undefined>;
}) {
  const flow = useLayerswapDeposit(useTransferService(storage), background, destination, account);
  const [search, setSearch] = useState('');
  const [shareStatus, setShareStatus] = useState('');
  const session = flow.session;
  const info = destination ? getAssetInfo(destination) : undefined;
  const networks = [...new Map(flow.sources.map((source) => [source.network.name, source.network])).values()];
  const query = search.trim().toLowerCase();
  const network = networks.find((item) => item.name === flow.chain);
  const items =
    flow.stage === 'chain'
      ? networks.map((item) => ({ id: item.name, name: item.display_name, description: 'Network', logo: item.logo, search: item.name, onSelect: () => flow.selectChain(item.name) }))
      : flow.sources
          .filter((item) => item.network.name === flow.chain)
          .map((item) => ({
            id: sourceKey(item),
            name: item.token.symbol,
            description: item.token.display_asset || item.network.display_name,
            logo: item.token.logo,
            search: item.token.display_asset || '',
            onSelect: () => flow.selectToken(item),
          }));
  const visibleItems = items.filter((item) => `${item.name} ${item.description} ${item.search}`.toLowerCase().includes(query));
  const back = () => {
    setSearch('');
    setShareStatus('');
    flow.back();
  };
  useLayoutEffect(() => {
    if (backRef) backRef.current = flow.stage === 'method' ? onClose : back;
  });
  useLayoutEffect(() => {
    if (flow.stage === 'direct') onDirect(true);
  }, [flow.stage, onDirect]);
  const summaryRows = session?.tiers ? depositSummaryRows(session.tiers, session.source.token.symbol) : [];
  const deposits = flow.sessions.filter((item) => item.destinationAsset === destination && item.status !== 'expired');
  const depositGroups = [
    { title: 'Pending deposits', items: deposits.filter((item) => isActiveStatus(item.status)) },
    { title: 'Recent deposits', items: deposits.filter((item) => !isActiveStatus(item.status)) },
  ];
  const fundingVisible = session?.status === 'waiting' && !session.needsReview && !session.historyOnly;
  const title = flow.stage === 'method' ? 'Choose a funding method' : flow.stage === 'chain' ? 'Select network' : flow.stage === 'token' ? 'Select token' : 'Deposit instructions';
  if (flow.stage === 'direct') return null;
  return (
    <section aria-label="Receive funding" className="receive-flow">
      <div className="receive-nav">
        {flow.stage !== 'method' ? (
          <Button className="receive-nav-button" aria-label="Back" onClick={back}>
            {icons.back}
            <span>Back</span>
          </Button>
        ) : (
          <span />
        )}
        <Button className="receive-nav-button" aria-label="Close" onClick={onClose}>
          {icons.close}
          <span>Close</span>
        </Button>
      </div>
      <div className="receive-destination">
        <div className="receive-destination-icon">{destinationIcon || info?.ticker.charAt(0) || icons.direct}</div>
        <div className="receive-destination-copy">
          <span className="receive-muted">Receiving</span>
          <strong>{info ? `${info.ticker} on ${info.networkDisplayName}` : receivingLabel || 'Into your Layerz wallet'}</strong>
        </div>
        <span className="receive-pocket">Pocket {account + 1}</span>
      </div>
      <div className="receive-stage-heading">
        <h2>{title}</h2>
        {flow.stage === 'token' && network ? (
          <span className="receive-network-chip">
            {network.logo ? <img src={network.logo} alt="" /> : null}
            {network.display_name}
          </span>
        ) : null}
      </div>
      {flow.stage === 'method' ? (
        <SectionContainer className="receive-section" contentClassName="receive-options">
          <Button
            className="receive-choice"
            aria-label="From another network"
            aria-describedby="receive-external-description"
            disabled={!!flow.unavailableReason}
            onClick={() => flow.setStage('chain')}
          >
            <div className="receive-option-content">
              <span className="receive-method-icon">{icons.external}</span>
              <span className="receive-option-copy">
                <strong>From another network</strong>
                <span id="receive-external-description">{flow.unavailableReason || 'Bridge from a wallet or exchange'}</span>
              </span>
              <span className="receive-chevron">{icons.chevron}</span>
            </div>
          </Button>
          <Button className="receive-choice" aria-label="From the same network" onClick={() => onDirect()}>
            <div className="receive-option-content">
              <span className="receive-method-icon">{icons.direct}</span>
              <span className="receive-option-copy">
                <strong>From the same network</strong>
                <span>{info?.network === 'lightning' ? 'Use a Lightning address or invoice' : info?.network === 'USDT' ? 'Choose the receiving layer' : 'Use your existing receiving address'}</span>
              </span>
              <span className="receive-chevron">{icons.chevron}</span>
            </div>
          </Button>
        </SectionContainer>
      ) : null}
      {flow.stage === 'chain' || flow.stage === 'token' ? (
        <>
          <div className="receive-search">
            {icons.search}
            <Input
              style={{ width: '100%', margin: 0, background: 'transparent', border: 'none', color: 'white', padding: '14px 12px', boxSizing: 'border-box', outlineOffset: 2 }}
              aria-label={flow.stage === 'chain' ? 'Search networks' : 'Search tokens'}
              placeholder={flow.stage === 'chain' ? 'Search networks' : 'Search tokens'}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          <SectionContainer className="receive-section" contentClassName="receive-picker-list">
            {visibleItems.map((item) => (
              <Button
                className="receive-choice receive-asset-choice"
                key={item.id}
                aria-label={flow.stage === 'chain' ? item.name : `${item.name} · ${network?.display_name}`}
                disabled={flow.busy}
                onClick={() => {
                  setSearch('');
                  item.onSelect();
                }}
              >
                <div className="receive-option-content">
                  <span className="receive-asset-icon">{item.logo ? <img src={item.logo} alt="" /> : item.name.charAt(0)}</span>
                  <span className="receive-option-copy">
                    <strong>{item.name}</strong>
                    <span>{item.description}</span>
                  </span>
                  <span className="receive-chevron">{icons.chevron}</span>
                </div>
              </Button>
            ))}
            {!visibleItems.length ? (
              <div className="receive-empty">
                {icons.search}
                <strong>No results</strong>
                <span>Try another search.</span>
              </div>
            ) : null}
          </SectionContainer>
        </>
      ) : null}
      {flow.error ? (
        <div className="receive-notice" role="alert">
          {icons.alert}
          <span>{flow.error}</span>
          <Button className="receive-secondary" onClick={flow.retry}>
            Retry
          </Button>
        </div>
      ) : null}
      {flow.stage === 'instructions' && flow.busy && !session ? (
        <div className="receive-empty">
          <span className="receive-loading" aria-hidden="true" />
          <strong role="status">Preparing your deposit</strong>
          <span>Getting a secure address from Layerswap…</span>
        </div>
      ) : null}
      {flow.quote && !session ? (
        <SectionContainer title="Review updated deposit" className="receive-section">
          <dl className="receive-details">
            <div>
              <dt>Estimated receive</dt>
              <dd>
                {String(flow.quote.quote.receive_amount)} {info?.ticker}
              </dd>
            </div>
            <div>
              <dt>Minimum receive</dt>
              <dd>
                {String(flow.quote.quote.min_receive_amount)} {info?.ticker}
              </dd>
            </div>
            <div>
              <dt>Provider fee (included)</dt>
              <dd>
                {String(flow.quote.quote.total_fee)} {flow.quote.source.token.symbol}
              </dd>
            </div>
          </dl>
          <div className="receive-card-padding">
            <Button className="receive-primary" disabled={flow.busy} onClick={() => void flow.create()}>
              Get deposit instructions
            </Button>
          </div>
        </SectionContainer>
      ) : null}
      {session && flow.stage === 'instructions' ? (
        <section aria-label="Deposit instructions" className="receive-instructions">
          <div className="receive-route">
            <span className="receive-asset-icon">{session.source.token.logo ? <img src={session.source.token.logo} alt="" /> : session.source.token.symbol.charAt(0)}</span>
            <div className="receive-option-copy">
              <strong>
                {session.historyOnly ? 'Deposit ' : 'Send '}
                {session.amountMode === 'variable' ? '' : `exactly ${session.amount} `}
                {session.source.token.symbol} on {session.source.network.display_name}.
              </strong>
              <span>Arrives as {info?.ticker} in your pocket</span>
            </div>
            <span className={`receive-status receive-status--${session.status}`}>
              {session.status === 'completed' ? icons.check : icons.clock}
              {getStatusLabel(session.status)}
            </span>
          </div>
          <div className="receive-instructions-grid">
            <SectionContainer className="receive-section receive-payment-section" contentClassName="receive-payment">
              {fundingVisible ? (
                <>
                  <span className="receive-muted">Deposit address · {session.source.network.display_name}</span>
                  <div className="receive-address">{renderInstructions(session.actions[0].to_address!)}</div>
                  <Button
                    className="receive-secondary receive-share"
                    onClick={() => {
                      void shareDepositDetails(
                        `Send ${session.amountMode === 'variable' ? '' : session.amount + ' '}${session.source.token.symbol} on ${session.source.network.display_name} to ${session.actions[0].to_address}. Receive ${info?.ticker} on ${info?.networkDisplayName}.`
                      )
                        .then((result) => setShareStatus(result === 'copied' ? 'Payment details copied' : result === 'shared' ? 'Shared' : ''))
                        .catch(() => setShareStatus('Could not share. Copy the address above.'));
                    }}
                  >
                    {icons.share} Share deposit details
                  </Button>
                  {shareStatus ? (
                    <span className="receive-copy-status" role="status">
                      {shareStatus}
                    </span>
                  ) : null}
                </>
              ) : (
                <div className="receive-progress-icon">
                  {session.status === 'completed' ? icons.check : session.needsReview ? icons.alert : icons.clock}
                  <strong>{session.settledAmount ? `Received ${session.settledAmount} ${info?.ticker}` : getStatusLabel(session.status)}</strong>
                  <span>
                    {session.historyOnly
                      ? 'View this deposit on Layerswap for details and support.'
                      : session.needsReview
                        ? 'Funding instructions changed or require review. Do not send another payment. Check tracking for help.'
                        : 'Follow the transfer status before sending another payment.'}
                  </span>
                </div>
              )}
            </SectionContainer>
            <div className="receive-side-details">
              {summaryRows.length ? (
                <SectionContainer title="Deposit details" className="receive-section">
                  <dl className="receive-details">
                    {summaryRows.map((row) => (
                      <div key={row.label}>
                        <dt>{row.label}</dt>
                        <dd>
                          {row.value}
                          {row.hint ? <small>{row.hint}</small> : null}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </SectionContainer>
              ) : null}
              {session.amountMode !== 'variable' ? (
                <SectionContainer title="Original quote" className="receive-section">
                  <dl className="receive-details">
                    <div>
                      <dt>{session.settledAmount ? 'Received' : 'Estimated receive'}</dt>
                      <dd>
                        {session.settledAmount ?? session.receiveAmount} {info?.ticker}
                      </dd>
                    </div>
                    <div>
                      <dt>Minimum at review</dt>
                      <dd>
                        {session.reviewedMinimumReceiveAmount ?? session.minimumReceiveAmount} {info?.ticker}
                      </dd>
                    </div>
                  </dl>
                </SectionContainer>
              ) : null}
              <details className="receive-extra-details">
                <summary>Receiving address {icons.chevron}</summary>
                <p className="receive-full-address">{session.destinationAddress}</p>
              </details>
            </div>
          </div>
          {session.tiers?.length ? (
            <SectionContainer title="Fees" className="receive-section">
              <div aria-label="Initial fee estimate">
                {session.tiers.map((tier, index) => (
                  <details className="receive-fee-tier" key={index}>
                    <summary>
                      <div>
                        <strong>{index === 0 ? 'Estimate for the lowest deposit range' : 'Additional deposit range'}</strong>
                        <span>
                          {tier.min_amount}–{tier.max_amount} {session.source.token.symbol}
                        </span>
                      </div>
                      <div className="receive-fee-summary">
                        <strong>
                          {tier.total_percentage_fee}% + {tier.total_fixed_fee_in_source} {session.source.token.symbol}
                        </strong>
                        {icons.chevron}
                      </div>
                    </summary>
                    <dl className="receive-details">
                      {depositTierRows(tier, session.source.token.symbol).map((row) => (
                        <div key={row.label}>
                          <dt>{row.label}</dt>
                          <dd>
                            {row.value}
                            {row.hint ? <small>{row.hint}</small> : null}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </details>
                ))}
              </div>
              {session.amountMode === 'variable' ? (
                <div className="receive-fee-footer">
                  <span>Estimates vary by deposit amount</span>
                  <Button className="receive-text-button" disabled={flow.busy} onClick={() => void flow.refreshFees()}>
                    {icons.refresh}
                    <span>{flow.busy ? 'Refreshing…' : 'Refresh fee estimates'}</span>
                  </Button>
                </div>
              ) : null}
            </SectionContainer>
          ) : null}
          {session.failureReason ? (
            <div className="receive-notice" role="status">
              {icons.alert}
              <span>{session.failureReason}</span>
            </div>
          ) : null}
          {session.transactionHashes?.length ? (
            <details className="receive-extra-details">
              <summary>Transactions {icons.chevron}</summary>
              {session.transactionHashes.map((hash) => (
                <p className="receive-full-address" key={hash}>
                  {hash}
                </p>
              ))}
            </details>
          ) : null}
          <div className="receive-footer">
            <a href="https://layerswap.io/explorer" target="_blank" rel="noopener noreferrer" aria-label="Track deposit / get help from Layerswap">
              Track deposit {icons.chevron}
            </a>
            <Button className="receive-primary" onClick={onClose}>
              Done
            </Button>
          </div>
          <p className="receive-footnote">Your sending wallet or exchange may charge a separate withdrawal or network fee.</p>
        </section>
      ) : null}
      {flow.stage === 'method'
        ? depositGroups
            .filter((group) => group.items.length)
            .map((group) => (
              <SectionContainer key={group.title} title={group.title} className="receive-section" contentClassName="receive-options">
                {group.items.map((item) => (
                  <Button
                    className="receive-choice"
                    key={item.id}
                    aria-label={`${item.amountMode === 'variable' ? '' : item.amount + ' '}${item.source.token.symbol} · ${item.source.network.display_name} · ${item.needsReview ? 'Review updated terms' : getStatusLabel(item.status)}`}
                    disabled={flow.busy}
                    onClick={() => {
                      void flow.open(item);
                    }}
                  >
                    <div className="receive-option-content">
                      <span className="receive-method-icon">{icons.history}</span>
                      <span className="receive-option-copy">
                        <strong>
                          {item.amountMode === 'variable' ? '' : item.amount + ' '}
                          {item.source.token.symbol}
                        </strong>
                        <span>{item.source.network.display_name}</span>
                      </span>
                      <span className="receive-saved-status">{item.needsReview ? 'Review updated terms' : getStatusLabel(item.status)}</span>
                      {icons.chevron}
                    </div>
                  </Button>
                ))}
              </SectionContainer>
            ))
        : null}
    </section>
  );
}
