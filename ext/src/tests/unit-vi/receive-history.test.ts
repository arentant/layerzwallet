import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DepositForm, TransferControls } from '@shared/components/TransferForm';
import { useLayerswapDeposit } from '@shared/hooks/useLayerswapDeposit';
import type { LayerswapDepositSession } from '@shared/types/layerswap';

vi.mock('@shared/hooks/useLayerswapDeposit', () => ({ useLayerswapDeposit: vi.fn() }));
vi.mock('@shared/hooks/useTransferService', () => ({ useTransferService: vi.fn() }));

const controls: TransferControls = {
  Button: (props) => createElement('button', props),
  Input: (props) => createElement('input', props),
  Select: () => null,
};
const session: LayerswapDepositSession = {
  historyOnly: true,
  amountMode: 'variable',
  id: 'restored',
  accountNumber: 0,
  destinationAsset: 'native:rootstock',
  destinationAddress: 'recipient',
  source: { network: { name: 'BITCOIN_MAINNET', display_name: 'Bitcoin', type: 'bitcoin', tokens: [] }, token: { symbol: 'BTC', decimals: 8 } },
  refundAddress: '',
  amount: '',
  receiveAmount: '',
  minimumReceiveAmount: '',
  status: 'waiting',
  actions: [],
  createdAt: 0,
};

function render(stage: 'method' | 'instructions', sessions: LayerswapDepositSession[]) {
  vi.mocked(useLayerswapDeposit).mockReturnValue({
    stage,
    session: stage === 'instructions' ? sessions[0] : undefined,
    sessions,
    sources: [],
    chain: '',
    error: '',
    busy: false,
  } as unknown as ReturnType<typeof useLayerswapDeposit>);
  const instructions = vi.fn(() => createElement('p', null, 'Payment QR code'));
  const html = renderToStaticMarkup(
    createElement(DepositForm, {
      storage: { getItem: async () => '', setItem: async () => {} },
      background: {} as Parameters<typeof DepositForm>[0]['background'],
      account: 0,
      asset: 'native:rootstock',
      controls,
      onDirect: vi.fn(),
      onClose: vi.fn(),
      renderInstructions: instructions,
    })
  );
  return { html, instructions };
}

beforeEach(() => vi.clearAllMocks());

describe('Receive explorer history presentation', () => {
  it('offers tracking without exposing funding instructions for explorer-only waiting records', () => {
    const { html, instructions } = render('instructions', [session]);
    expect(instructions).not.toHaveBeenCalled();
    expect(html).toContain('View this deposit on Layerswap for details and support.');
    expect(html).toContain('href="https://layerswap.io/explorer"');
    expect(html).not.toContain('Share deposit details');
  });

  it('shows completed and failed explorer records in recent deposits', () => {
    const { html } = render('method', [
      { ...session, id: 'completed', status: 'completed' },
      { ...session, id: 'failed', status: 'failed' },
    ]);
    expect(html).toContain('Recent deposits');
    expect(html).toContain('Completed');
    expect(html).toContain('Failed');
    expect(html).not.toContain('Pending deposits');
  });
});
