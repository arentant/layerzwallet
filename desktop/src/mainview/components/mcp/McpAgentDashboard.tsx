import { Lock } from 'lucide-react';
import React, { useContext, useMemo } from 'react';
import { useNavigate } from 'react-router';

import { WalletToolButton } from '../home/WalletToolButton';
import { AccountNumberContext } from '@shared/hooks/AccountNumberContext';
import { NetworkContext } from '@shared/hooks/NetworkContext';
import { useAccountBalance } from '@shared/hooks/useAccountBalance';
import { useAvailableNetworks } from '@shared/hooks/useAvailableNetworks';
import { useExchangeRate } from '@shared/hooks/useExchangeRate';
import { getDecimalsByNetwork, getIsEVM, getTickerByNetwork } from '@shared/models/network-getters';
import { formatBalance, formatFiatBalance } from '@shared/modules/string-utils';
import { NETWORK_ARK, NETWORK_ARK_MUTINYNET, NETWORK_BITCOIN, NETWORK_LIQUID, NETWORK_LIQUID_TESTNET, NETWORK_SPARK, NETWORK_STACKS } from '@shared/types/networks';

import './McpAgentDashboard.css';

const noop = () => {};

/** Desktop port of mobile `McpAgentDashboard`. */
export const McpAgentDashboard: React.FC = () => {
  const navigate = useNavigate();
  const { network } = useContext(NetworkContext);
  const { accountNumber } = useContext(AccountNumberContext);
  const availableNetworks = useAvailableNetworks();
  const { accountBalance } = useAccountBalance(accountNumber, availableNetworks);
  const { exchangeRate } = useExchangeRate(NETWORK_BITCOIN, 'USD');

  const [budgetFiat, budgetSats] = useMemo<[string, string]>(() => {
    const decimals = getDecimalsByNetwork(NETWORK_BITCOIN);
    if (!accountBalance) return ['—', '— sats'];
    const nativeBtc = `${formatBalance(accountBalance, decimals, 8)} ${getTickerByNetwork(NETWORK_BITCOIN)}`;
    if (!exchangeRate) return ['—', nativeBtc];
    return [`$${formatFiatBalance(accountBalance, decimals, exchangeRate)}`, nativeBtc];
  }, [accountBalance, exchangeRate]);

  // Mirror Home's Send routing so "Pay" reaches the correct per-network flow (Lightning and USDT
  // are not available on desktop, so they are intentionally not handled here).
  const isAccountBasedNetwork = network === NETWORK_ARK || network === NETWORK_ARK_MUTINYNET || network === NETWORK_SPARK || network === NETWORK_STACKS;
  const isEvmNetwork = getIsEVM(network);
  const isBitcoinNetwork = network === NETWORK_BITCOIN;
  const isLiquidNetwork = network === NETWORK_LIQUID || network === NETWORK_LIQUID_TESTNET;
  const isSendSupported = isAccountBasedNetwork || isEvmNetwork || isBitcoinNetwork || isLiquidNetwork;

  const handleAddFunds = () => {
    navigate('/receive');
  };

  const handlePay = () => {
    if (isBitcoinNetwork) {
      navigate('/send-btc');
    } else if (isEvmNetwork) {
      navigate('/send-evm');
    } else if (isLiquidNetwork) {
      navigate('/send-liquid');
    } else {
      navigate('/send');
    }
  };

  const addFundsButton = (
    <WalletToolButton onClick={handleAddFunds} aria-label="Add funds">
      Add funds
    </WalletToolButton>
  );

  return (
    <section className="mcp-dashboard-section" aria-label="AI agent dashboard">
      <div className="mcp-dashboard-grid">
        <div className="mcp-dashboard-tools-card">
          <p className="mcp-dashboard-card-title">Tools</p>
          <div className="mcp-dashboard-tool-buttons">
            {addFundsButton}
            {isSendSupported ? (
              <WalletToolButton onClick={handlePay} aria-label="Pay">
                Pay
              </WalletToolButton>
            ) : null}
          </div>
        </div>

        <div className="mcp-dashboard-right-column">
          <button type="button" className="mcp-dashboard-budget-card" onClick={noop} aria-label="Budget">
            <p className="mcp-dashboard-card-title">Budget</p>
            <p className="mcp-dashboard-budget-amount">{budgetFiat}</p>
            <p className="mcp-dashboard-budget-sats">{budgetSats}</p>
            <div className="mcp-dashboard-budget-divider" aria-hidden />
            <div className="mcp-dashboard-spent-row">
              <span className="mcp-dashboard-spent-label">Spent</span>
              <span className="mcp-dashboard-spent-value">$0</span>
            </div>
          </button>

          <button type="button" className="mcp-dashboard-permissions-card" onClick={() => navigate('/mcp-permissions-modal')} aria-label="Permissions">
            <div className="mcp-dashboard-lock-icon" aria-hidden>
              <Lock size={15} strokeWidth={2.5} />
            </div>
            <div className="mcp-dashboard-permissions-text">
              <p className="mcp-dashboard-permissions-title">Permissions</p>
              <p className="mcp-dashboard-permissions-subtitle">6 out of 6</p>
            </div>
          </button>
        </div>
      </div>
    </section>
  );
};
