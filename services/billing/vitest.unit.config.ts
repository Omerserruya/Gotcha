import { defineConfig } from "vitest/config";

/**
 * Database-free unit tests only (no global setup/teardown, which sweeps rows in
 * the shared dev database). Run: npx vitest run -c vitest.unit.config.ts <file>
 */
export default defineConfig({
  test: { include: ["src/__tests__/monthly-credits.test.ts", "src/__tests__/console-billing.test.ts", "src/__tests__/pricing-boundaries.test.ts", "src/__tests__/usage-allowance-limit.test.ts", "src/__tests__/provisioning-figures.test.ts", "src/__tests__/public-pricing.test.ts", "src/__tests__/estimation-publish.test.ts"] },
});
