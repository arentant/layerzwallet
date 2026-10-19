import { describe, expect, it, vi } from 'vitest';
import { depositLimits, depositTierDetails, shareDepositDetails } from '../../models/deposit-details';

describe('deposit payment sharing', () => {
  it('copies payment details when native sharing is unavailable', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      expect(await shareDepositDetails('Send BTC to deposit-address')).toBe('copied');
      expect(writeText).toHaveBeenCalledWith('Send BTC to deposit-address');
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('uses Web Share and treats cancellation as cancellation', async () => {
    const writeText = vi.fn();
    const share = vi.fn(async () => {});
    vi.stubGlobal('navigator', { share, clipboard: { writeText } });
    try {
      expect(await shareDepositDetails('payment')).toBe('shared');
      share.mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'));
      expect(await shareDepositDetails('payment')).toBe('cancelled');
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('detailed deposit units', () => {
  it('formats source and USD decimals unchanged and converts milliseconds to minutes', () => {
    const tier = {
      min_amount: '0.000000000000000001',
      max_amount: '1',
      min_amount_in_usd: '0.000000001',
      max_amount_in_usd: '100000',
      fee_amount_for_min: '0.000000000000000001',
      fee_amount_for_max: '0.001',
      total_percentage_fee: '0.1',
      total_fixed_fee_in_usd: '0.1',
      total_fixed_fee_in_source: '0.000001',
      avg_completion_milliseconds: '150000',
      path: [],
    };
    expect(depositTierDetails(tier, 'ETH')).toContain('Estimated time: 2.5 min');
    expect(depositTierDetails(tier, 'ETH')).toContain('Deposit range: 0.000000000000000001–1 ETH ($0.000000001–$100000)');
    expect(depositLimits([tier, { ...tier, min_amount: '1', max_amount: '10', max_amount_in_usd: '1000000' }], 'ETH')).toBe(
      'Minimum deposit: 0.000000000000000001 ETH ($0.000000001). Maximum deposit: 10 ETH ($1000000).'
    );
  });
});
