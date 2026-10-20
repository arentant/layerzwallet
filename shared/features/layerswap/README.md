# Layerswap API integration

The native transfer manager compares Layerswap quotes with existing providers. Mobile uses its existing transfer screens; extension and desktop compare native Bitcoin/EVM quotes inside their existing Swap/Home views. Receive screens offer manual incoming deposits from external wallets and exchanges, including Solana and Tron when returned by live source discovery. These sources do not become Layerz signing assets.

Layerswap is registered and retrieved through `TransferServiceManager`, like the existing providers. `useLayerswapDeposit` shares only the incoming Receive form state between mobile and web; it delegates API calls, validation, persistence, and recovery to the provider. `RecoverableTransferFunding` defines the complete capability for funding instructions, quote revalidation, persisted preparation, and signed-payment storage. The shared transfer controller owns wallet preparation and confirmation for ordinary deposits, native boarding, and staged swaps. Mobile supplies its boarding address and auto-claim choice; saved-transfer recovery on all platforms selects the complete funding capability without provider-name checks. Only unfunded waiting transfers or saved signed payments can be resumed. Outgoing wallet asset eligibility belongs to the shared asset model, and Swap entry points use the manager's supported routes rather than a Layerswap feature gate. Layerswap deposit actions stay in its own execution type. `useSupportedTransferPairs` refreshes live discovery without changing the service factory used by MCP. Route discovery refreshes separately from quote comparison. Quotes use discovered routes without waiting for catalog refresh, and previously unsupported routes do not enter the comparison. Successful discovery is retained during catalog transport failures; the quote endpoint still checks current availability.

## Configuration

Supply a **mainnet client-distributable partner key** from the [Layerswap dashboard](https://layerswap.io/dashboard):

```sh
export EXPO_PUBLIC_LAYERSWAP_API_KEY='your-client-integration-key'
export EXPO_PUBLIC_LAYERSWAP_ENABLED=true
```

The flag defaults to `false` and gates new quotes, route discovery, and swap creation. The provider remains registered when the flag is off so saved outgoing transfers, incoming sessions, and interrupted creation journals can still be tracked and recovered. Swap and Receive entry points stay available for saved sessions even without new routes. Removing the key leaves local records visible, but live API tracking and unsigned-deposit revalidation still require a valid key. Both values are compiled into client apps; do not use a private server credential. Mobile reads Expo environment variables, desktop loads its Vite environment, and extension reads shell exports. Restart/rebuild after changing values. Configure the same variables for the mobile EAS production environment. GitHub desktop/extension builds use the `EXPO_PUBLIC_LAYERSWAP_API_KEY` secret and `EXPO_PUBLIC_LAYERSWAP_ENABLED` repository variable.

Layerz wallet assets are restricted to the existing mainnet Bitcoin/EVM asset catalog. Rootstock and Citrea are enabled only when Layerswap reports live routes; no route is assumed from network support alone. Testnet keys must only be used with the isolated read-only contract checker, not production wallet builds.

Open **Transfer** on mobile or **Swap** from Home on extension/desktop to compare native quotes. The extension's **Other swap routes** action retains its existing partner flows. For incoming funds, open **Receive → From another network → network → token → instructions**; this stays within Receive and uses the selected asset and pocket. Extension/desktop signing uses the same wallet-password dialog as other sends.

## Funding and recovery

Outgoing quotes use wallet-transfer funding. The adapter preserves the API's deposit actions, validates their chain/asset/amount, and forwards Bitcoin OP_RETURN bytes or EVM calldata into the native send quote. Provider fees are included in the estimated receive amount; the sender's network fee is displayed separately. A changed quote requires another review and confirmation.

Every Receive entry point opens exactly two methods: From another network and From the same network. Same-network receiving retains the existing address, invoice, or receiving-layer choice. Unsupported destinations keep the external method visible with an explanation; discovery failures offer Retry, and saved deposits remain accessible with rollout disabled. Incoming deposits stay within the existing Receive route and use its QR/address/copy/share controls. New sessions use `amountMode: variable` and a dedicated amountless POST that omits amount, source address and refund address. A returned `amount_in_base_units` does not impose a required payment amount on these sessions; updates to that amount do not hide the deposit address. The receiving pocket, asset and address stay fixed. Missing `amountMode` on saved records means legacy fixed-amount instructions, including their original refund address and review requirements. The user sends from their external wallet or exchange; Layerz does not need a source balance or an exchange login. QR codes appear only for valid waiting deposits.

Creation intent is saved before the POST. An interrupted POST is reconciled by destination address and `reference_id`, without creating another swap. Native preparation and incoming sessions persist per pocket under `@layerz/layerswap/mainnet/<account>`. Signed raw transaction bytes and their deterministic hash are saved **before** broadcast; an explicit retry submits the same bytes. Polling preserves these fields even when a status request finishes after signing.

Confirmation and storage locks coordinate separate controllers and extension windows (Web Locks in browser runtimes, shared module locks in native runtimes). Confirmation reloads persisted funding state before signing and rejects conflicting signed bytes. Closing the mobile confirmation sheet invalidates its controller before navigation, stopping pending authorization and signing; transactions already broadcast remain tracked.

Selecting a source token creates or reopens its route session under a cross-window lock. `/detailed_quote` retains decimal strings, source-token and USD units, millisecond durations, and ordered provider paths. The initial summary uses the lowest-amount tier and names its applicable range; remaining tiers expand separately. Fee refresh failures retain valid funding instructions. Expired, changed or incompatible instructions suspend the QR, while detected funding switches to progress. Legacy polling retains fixed quote reviews and the reviewed minimum. Completed sessions display the matching destination payout when available.

Definitive creation rejections require a new quote and are excluded from recovery. Ambiguous journals are reconciled immediately, then unsuccessful recovery backs off from 20 seconds up to one hour, respecting `Retry-After` and persisting the cooldown across restarts. No recovery repeats the creation POST. Resolved entries are retained for seven days, with at most 100 per pocket; active transfers and ambiguous journals are preserved.

Receive history queries `GET /api/v2/explorer/{searchParam}` with the selected pocket’s receiving address as the encoded path parameter, refreshing every 10 seconds. Results are filtered to that address and the selected destination network/token, so history also works after restoring the wallet on another device. Explorer-only deposits expose tracking and transaction details; payment instructions remain limited to locally validated preparations. Newly created pending deposits remain visible locally while explorer indexing catches up.

`pending_refund` remains active until `refunded`. API failures back off polling while retaining the record. MCP quote selection excludes Layerswap until its execution tools gain deposit-action support.

## Validation and release

From `ext/`, run `npm run unit:layerswap` for the API/provider, transfer-controller, manager, Bitcoin signing, EVM quote, entry-point and sharing regressions. This configuration excludes global Spark/Breez initialization; Bitcoin tests stub only unrelated wallet SDKs. Factory registration stays in a separate integration test with real provider registration and isolated wallet initialization. Type-check all three apps. Build the extension and desktop, and check desktop native routes on macOS, Linux, and Windows runners.

The extension `layerswap.spec.ts` uses mocked API/RPC responses and never funds a real swap. Build with `EXPO_PUBLIC_LAYERSWAP_ENABLED=true` and a dummy client key before running it. Run `maestro test mobile/tests/maestro/layerswap-smoke.yml` for an opt-in smoke check on a configured development build; it stops before creation/payment and does not clear wallet data.

The desktop browser flow renders the built desktop app with a mocked Electrobun storage boundary. Install desktop dependencies with Bun and build with the fixture flag/key, then from `ext/` run `LAYERSWAP_DESKTOP_URL=http://127.0.0.1:4173 npm run e2e -- --config playwright.desktop.config.ts`. The preview uses Node, matching Vite's runtime. Both browser flows cover method/chain/token/instructions, direct receive, search, copy/share fallback, fee refresh, restart recovery, completion and refunds; CI runs them with dummy keys. Provider tests separately cover legacy quote reviews and ambiguous creation recovery. Native macOS/Linux/Windows acceptance still uses each platform's packaged app.

Native iOS/Android visual acceptance must cover every stage, long source lists and small screens using a configured development build. A browser screenshot does not replace native acceptance.

For read-only live API checks, from `ext/`:

```sh
LAYERSWAP_CONTRACT_API_KEY='key-for-the-chosen-environment' npm run layerswap:contract
```

The checker requires an eligible Layerz destination and verifies both wallet-transfer and deposit-address routes within live limits. It never creates a swap, lists user transfers, or signs/broadcasts anything. For a separate testnet check, set `LAYERSWAP_CONTRACT_ENV=testnet` and supply a testnet key; that mode checks the API contract without assuming mainnet wallet route coverage. If the production Bitcoin/EVM catalog has no supported routes, leave the rollout flag disabled.

Funded acceptance requires an explicit tester confirmation. Verify incoming funding, outgoing funding, application/popup restart, quote updates, pending refunds, and final transaction hashes before enabling production. Automated fixtures do not establish liquidity or route availability in production.

References: [v2 API](https://docs.layerswap.io/api/overview), [deposit actions](https://docs.layerswap.io/api/funding/transfer), [Bitcoin funding](https://docs.layerswap.io/api/funding/networks/bitcoin), [tracking](https://docs.layerswap.io/api/track-swaps), [detailed quotes](https://docs.layerswap.io/api-reference/swaps/get-detailed-quote), [amountless creation](https://docs.layerswap.io/api-reference/swaps/create-swap).
