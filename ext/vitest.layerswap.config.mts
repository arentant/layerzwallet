import base from './vitest.config.mts';
import { defineConfig } from 'vitest/config';

// Provider tests must not initialize unrelated Spark/Breez wallet SDKs.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    setupFiles: ['../shared/tests/setup-vi.js', '../shared/tests/layerswap-setup.ts'],
    include: [
      '../shared/tests/unit-vi/layerswap*.test.ts',
      '../shared/tests/unit-vi/transfer-service-layerswap.test.ts',
      '../shared/tests/unit-vi/deposit-details.test.ts',
      '../shared/tests/unit-vi/transfer-flow-controller.test.ts',
      '../shared/tests/unit-vi/transfer-capabilities.test.ts',
      '../shared/tests/unit-vi/transfer-lock.test.ts',
      '../shared/tests/unit-vi/transfer-service-manager.test.ts',
      '../shared/tests/unit-vi/transfer-service-native-deposit.test.ts',
      '../shared/tests/unit-vi/bitcoin-send-quote-signing.test.ts',
      '../shared/tests/unit-vi/evm-wallet-send-quote.test.ts',
      './src/tests/unit-vi/transfer-entry-points.test.ts',
      './src/tests/unit-vi/receive-history.test.ts',
      '../shared/tests/integration-vi/layerswap-registration.test.ts',
    ],
    dangerouslyIgnoreUnhandledErrors: false,
  },
});
