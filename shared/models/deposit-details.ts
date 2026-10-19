import BigNumber from 'bignumber.js';
import type { LayerswapDetailedQuoteTier } from '../services/layerswap-api';

/** All fees in a tier describe that tier; never combine minima across paths or tiers. */
export function depositTierDetails(tier: LayerswapDetailedQuoteTier, symbol: string): string[] {
  const minutes = new BigNumber(tier.avg_completion_milliseconds).div(60_000).decimalPlaces(1, BigNumber.ROUND_UP).toFixed();
  return [
    `Deposit range: ${tier.min_amount}–${tier.max_amount} ${symbol} ($${tier.min_amount_in_usd}–$${tier.max_amount_in_usd})`,
    `Estimated time: ${minutes} min`,
    `Fee at range minimum: ${tier.fee_amount_for_min} ${symbol}; at maximum: ${tier.fee_amount_for_max} ${symbol}`,
    `Fee components: ${tier.total_percentage_fee}% + ${tier.total_fixed_fee_in_source} ${symbol} ($${tier.total_fixed_fee_in_usd} fixed)`,
    ...[...tier.path]
      .sort((a, b) => new BigNumber(a.order).comparedTo(b.order) || 0)
      .map(
        (step) =>
          `${step.provider_name}: service ${step.service_fee_in_source} ${symbol} ($${step.service_fee_in_usd}), ${step.service_fee_percentage}%; network ${step.expense_in_source} ${symbol} ($${step.expense_fee_in_usd}), ${step.expense_fee_percentage}%`
      ),
  ];
}

export function depositLimits(tiers: LayerswapDetailedQuoteTier[], symbol: string): string {
  if (!tiers.length) return '';
  const minimum = tiers.reduce((a, b) => (new BigNumber(a.min_amount).lte(b.min_amount) ? a : b));
  const maximum = tiers.reduce((a, b) => (new BigNumber(a.max_amount).gte(b.max_amount) ? a : b));
  return `Minimum deposit: ${minimum.min_amount} ${symbol} ($${minimum.min_amount_in_usd}). Maximum deposit: ${maximum.max_amount} ${symbol} ($${maximum.max_amount_in_usd}).`;
}

export interface DepositDetailRow {
  label: string;
  value: string;
  hint?: string;
}

/** Structured values let each platform use its existing transfer detail rows. */
export function depositTierRows(tier: LayerswapDetailedQuoteTier, symbol: string): DepositDetailRow[] {
  return [
    { label: 'Applies to', value: `${tier.min_amount}–${tier.max_amount} ${symbol}`, hint: `$${tier.min_amount_in_usd}–$${tier.max_amount_in_usd}` },
    { label: 'Fee at minimum', value: `${tier.fee_amount_for_min} ${symbol}` },
    { label: 'Fee at maximum', value: `${tier.fee_amount_for_max} ${symbol}` },
    { label: 'Percentage fee', value: `${tier.total_percentage_fee}%` },
    { label: 'Fixed fee', value: `${tier.total_fixed_fee_in_source} ${symbol}`, hint: `$${tier.total_fixed_fee_in_usd}` },
    ...[...tier.path]
      .sort((a, b) => new BigNumber(a.order).comparedTo(b.order) || 0)
      .flatMap((step) => [
        { label: `${step.provider_name} · service`, value: `${step.service_fee_in_source} ${symbol}`, hint: `$${step.service_fee_in_usd} + ${step.service_fee_percentage}%` },
        { label: `${step.provider_name} · network`, value: `${step.expense_in_source} ${symbol}`, hint: `$${step.expense_fee_in_usd} + ${step.expense_fee_percentage}%` },
      ]),
  ];
}

export function depositSummaryRows(tiers: LayerswapDetailedQuoteTier[], symbol: string): DepositDetailRow[] {
  if (!tiers.length) return [];
  const minimum = tiers.reduce((a, b) => (new BigNumber(a.min_amount).lte(b.min_amount) ? a : b));
  const maximum = tiers.reduce((a, b) => (new BigNumber(a.max_amount).gte(b.max_amount) ? a : b));
  return [
    { label: 'Minimum deposit', value: `${minimum.min_amount} ${symbol}`, hint: `$${minimum.min_amount_in_usd}` },
    { label: 'Maximum deposit', value: `${maximum.max_amount} ${symbol}`, hint: `$${maximum.max_amount_in_usd}` },
    { label: 'Est. arrival', value: `≈ ${new BigNumber(tiers[0].avg_completion_milliseconds).div(60_000).decimalPlaces(1, BigNumber.ROUND_UP).toFixed()} min` },
    { label: 'Provider', value: 'Layerswap' },
  ];
}

export async function shareDepositDetails(message: string): Promise<'shared' | 'copied' | 'cancelled'> {
  if (typeof navigator.share === 'function') {
    try {
      await navigator.share({ title: 'Deposit instructions', text: message });
      return 'shared';
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return 'cancelled';
    }
  }
  await navigator.clipboard.writeText(message);
  return 'copied';
}
