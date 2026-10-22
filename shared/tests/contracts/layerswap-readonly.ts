import { LayerswapApi, LayerswapNetwork, LayerswapToken } from '../../services/layerswap-api';
import { AllNetworkInfos } from '../../models/all-network-infos';
import { ASSET_IDS } from '../../types/asset';
import { Networks } from '../../types/networks';

const tokenId = (token: LayerswapToken) =>
  token.contract && !['bitcoin', '0x0000000000000000000000000000000000000000'].includes(token.contract.toLowerCase()) ? token.contract : token.asset || token.symbol;
const nativeToken = (token: LayerswapToken) => !token.contract || ['bitcoin', '0x0000000000000000000000000000000000000000'].includes(token.contract.toLowerCase());
const active = (token: LayerswapToken) => !token.status || token.status.toLowerCase() === 'active';
const testnet = process.env.LAYERSWAP_CONTRACT_ENV === 'testnet';

const walletNetworks = ASSET_IDS.filter((asset) => asset.startsWith('native:'))
  .map((asset) => {
    const network = asset.split(':')[1] as Networks;
    return { network, info: AllNetworkInfos[network] };
  })
  .filter(({ network, info }) => !info.isTestnet && (network === 'bitcoin' || info.isEVM));
const walletNetwork = (network: LayerswapNetwork) =>
  walletNetworks.find(({ network: name, info }) =>
    network.type === 'bitcoin' ? network.name === 'BITCOIN_MAINNET' && name === 'bitcoin' : network.type === 'evm' && network.chain_id === String(info.chainId)
  );
const eligible = (network: LayerswapNetwork) => (network.type === 'bitcoin' || network.type === 'evm') && (testnet || !/testnet|sepolia|signet|mutiny|regtest/i.test(network.name));

async function main() {
  const key = process.env.LAYERSWAP_CONTRACT_API_KEY;
  if (!key) {
    console.error('Set LAYERSWAP_CONTRACT_API_KEY to a partner key. For testnet also set LAYERSWAP_CONTRACT_ENV=testnet. No API requests were made.');
    process.exitCode = 1;
  } else {
    const api = new LayerswapApi(key);
    const networks = (await api.networks()).filter(eligible);
    const destinations = networks.filter((network) => testnet || walletNetwork(network));
    if (!destinations.length) throw new Error('No eligible Layerz destination networks returned for this key. Keep production disabled.');
    console.log(`Discovered ${networks.length} Bitcoin/EVM networks and ${destinations.length} eligible destinations.`);
    for (const manual of [false, true]) {
      let checked = false;
      for (const destination of destinations) {
        const info = walletNetwork(destination)?.info;
        const token = destination.tokens.find((candidate) => active(candidate) && nativeToken(candidate) && (!info || Number(candidate.decimals) === info.decimals));
        if (!token) continue;
        const sources = (await api.sources(destination.name, tokenId(token), manual)).filter((network) =>
          manual ? network.deposit_methods?.includes('deposit_address') && (testnet || !/testnet|sepolia|signet|mutiny|regtest/i.test(network.name)) : eligible(network)
        );
        const source = sources.find(
          (network) => network.name !== destination.name && (manual || testnet || walletNetwork(network)) && network.tokens.some((candidate) => active(candidate) && (manual || nativeToken(candidate)))
        );
        const sourceToken = source?.tokens.find((candidate) => active(candidate) && (manual || nativeToken(candidate)));
        if (!source || !sourceToken) continue;
        const route = { source_network: source.name, source_token: tokenId(sourceToken), destination_network: destination.name, destination_token: tokenId(token), use_deposit_address: manual };
        if (manual) {
          const tiers = await api.detailedQuote(route);
          if (!tiers.length || tiers.some((tier) => !tier.min_amount || !tier.max_amount || tier.avg_completion_milliseconds === undefined || !Array.isArray(tier.path)))
            throw new Error('Detailed deposit quote response is incomplete');
        }
        const limits = await api.limits(route);
        if (!(Number(limits.min_amount) > 0)) throw new Error('Cannot check a quote with a non-positive minimum amount');
        const quote = await api.quote(route, String(limits.min_amount));
        if (!quote.receive_amount || quote.min_receive_amount === undefined) throw new Error('Quote response is incomplete');
        console.log(`Read-only ${manual ? 'deposit-address' : 'wallet-transfer'} quote contract passed: ${source.name} → ${destination.name}.`);
        checked = true;
        break;
      }
      if (!checked) throw new Error(`No eligible ${manual ? 'incoming deposit' : 'Layerz-funded'} route found. Production route coverage has not been established.`);
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Layerswap contract check failed');
  process.exitCode = 1;
});
