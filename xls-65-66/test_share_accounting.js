/**
 * test_share_accounting.js
 *
 * Verifies per-depositor share accounting when one depositor makes a partial
 * withdrawal while a loan is active.
 *
 * Key question
 * ────────────
 * When a VaultWithdraw is submitted, does the ledger burn shares priced at
 * AssetsTotal (book value) or AssetsAvailable (liquid value)?
 *
 *   AssetsTotal pricing:
 *     shares_burned = amount × TotalShares / AssetsTotal
 *     → withdrawer retains proportional illiquid claim; no wealth transfer
 *
 *   AssetsAvailable pricing:
 *     shares_burned = amount × TotalShares / AssetsAvailable
 *     → withdrawer forfeits illiquid claim; remaining depositor gains
 *
 * These diverge only when AssetsAvailable < AssetsTotal (i.e. a loan is active).
 *
 * Scenario
 * ────────
 *   Alice deposits 0.6 XRP (60%), Bob deposits 0.4 XRP (40%)
 *   → TotalShares = 1,000,000, AssetsTotal = AssetsAvailable = 1,000,000 drops
 *
 *   Carol borrows 0.8 XRP
 *   → AssetsAvailable = 200,000 drops, AssetsTotal = 1,000,000 drops
 *
 *   Alice's proportional liquid = 60% × 200,000 = 120,000 drops (0.12 XRP)
 *   Alice withdraws 0.1 XRP (within her 0.12 XRP limit):
 *
 *     If AssetsTotal pricing: burns 100,000/1,000,000 shares → Alice keeps 500,000
 *     If AssetsAvailable pricing: burns 500,000/1,000,000 shares → Alice keeps 100,000
 *
 *   After Alice's withdrawal, record:
 *     - Exact shares burned (reveals pricing model)
 *     - Alice's remaining book claim (should be 0.5 XRP under AssetsTotal pricing)
 *     - Bob's book claim (should be unchanged at 0.4 XRP if no wealth transfer)
 *
 *   Carol repays the loan in full, then both depositors withdraw their
 *   remaining positions. Final tally reveals total received per depositor.
 *
 * Expected result under AssetsTotal pricing (no wealth transfer):
 *   Alice total : 0.1 + 0.5 = 0.6 XRP  (equals original deposit)
 *   Bob total   : 0.4 XRP               (equals original deposit)
 *
 * Expected result under AssetsAvailable pricing (wealth transfer):
 *   Alice total : 0.1 + ~0.02 = ~0.12 XRP  (large loss: paid "liquidity tax")
 *   Bob total   : ~0.72 XRP                 (windfall gain at Alice's expense)
 */

import { xrpToDrops, dropsToXrp } from "xrpl";
import { createClient } from "./src/client.js";
import { createAndFundWallet } from "./src/wallet.js";
import {
  createVault,
  depositToVault,
  withdrawFromVault,
  getShareBalance,
  getTotalShares,
} from "./src/vault.js";
import {
  createLoanBroker,
  depositCover,
  createLoan,
  getLoan,
  makePeriodicPayment,
} from "./src/lending.js";

// ── helpers ────────────────────────────────────────────────────────────────

async function queryVault(client, vaultID) {
  const res = await client.request({
    command: "ledger_entry",
    index: vaultID,
    ledger_index: "validated",
  });
  return res.result.node;
}

async function snapshot(client, vaultID, shareMptID, depositors, label) {
  const vault       = await queryVault(client, vaultID);
  const total       = vault.AssetsTotal     ?? "0";
  const available   = vault.AssetsAvailable ?? "0";
  const locked      = (BigInt(total) - BigInt(available)).toString();
  const totalShares = await getTotalShares(client, shareMptID);

  console.log(`\n[snap] ┌── ${label}`);
  console.log(`[snap] │  AssetsTotal     : ${dropsToXrp(total)} XRP  (${total} drops)`);
  console.log(`[snap] │  AssetsAvailable : ${dropsToXrp(available)} XRP  (${available} drops)`);
  console.log(`[snap] │  Locked          : ${dropsToXrp(locked)} XRP  (${locked} drops)`);
  console.log(`[snap] │  TotalShares     : ${totalShares}`);

  for (const { wallet, name } of depositors) {
    const shares = await getShareBalance(client, wallet.address, shareMptID);
    if (shares === "0" || BigInt(totalShares) === 0n) {
      console.log(`[snap] │  ${name}: 0 shares`);
      continue;
    }
    const pct     = (Number(shares) / Number(totalShares) * 100).toFixed(2);
    const book    = (BigInt(shares) * BigInt(total)     / BigInt(totalShares)).toString();
    const liquid  = (BigInt(shares) * BigInt(available) / BigInt(totalShares)).toString();
    const locked2 = (BigInt(book) - BigInt(liquid)).toString();
    console.log(`[snap] │  ${name}: ${shares} shares (${pct}%)`);
    console.log(`[snap] │    book : ${dropsToXrp(book)} XRP   liquid : ${dropsToXrp(liquid)} XRP   locked : ${dropsToXrp(locked2)} XRP`);
  }
  console.log(`[snap] └──`);
  return vault;
}

// ── main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log("=".repeat(70));
  console.log(" XLS-65/66 Share Accounting Test");
  console.log(" Q: are shares burned at AssetsTotal or AssetsAvailable price?");
  console.log("=".repeat(70));

  const client = await createClient();

  try {
    // ------------------------------------------------------------------ //
    // Setup: fund three wallets
    // ------------------------------------------------------------------ //
    console.log("\n--- Setup: fund wallets ---");
    const { wallet: alice } = await createAndFundWallet(client, "alice");
    const { wallet: bob   } = await createAndFundWallet(client, "bob");
    const { wallet: carol } = await createAndFundWallet(client, "carol");

    const depositors = [
      { wallet: alice, name: "Alice" },
      { wallet: bob,   name: "Bob  " },
    ];

    // ------------------------------------------------------------------ //
    // Step 1: Alice deposits 0.6 XRP, Bob deposits 0.4 XRP
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 1: deposits ===");
    const vaultID = await createVault(client, alice);
    await depositToVault(client, alice, vaultID, "0.6");
    await depositToVault(client, bob,   vaultID, "0.4");

    const vaultInit  = await queryVault(client, vaultID);
    const shareMptID = vaultInit.ShareMPTID;

    await snapshot(client, vaultID, shareMptID, depositors,
      "Step 1 — after deposits, fully liquid");

    // ------------------------------------------------------------------ //
    // Step 2: Carol borrows 0.8 XRP
    //   AssetsAvailable drops to 0.2 XRP; AssetsTotal stays at 1.0 XRP
    //   Alice proportional liquid = 60% × 200,000 = 120,000 drops (0.12 XRP)
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 2: Carol borrows 0.8 XRP ===");
    const loanBrokerID = await createLoanBroker(client, alice, vaultID);
    await depositCover(client, alice, loanBrokerID, "0.05");

    // 4 × 200,000 drops = 800,000 drops principal; interest rate 0 for clean math
    const loanID = await createLoan(client, carol, alice, loanBrokerID, "0.8", {
      paymentInterval: 60,
      paymentTotal:    4,
      gracePeriod:     60,
    });

    await snapshot(client, vaultID, shareMptID, depositors,
      "Step 2 — after loan (AssetsAvailable = 0.2 XRP, AssetsTotal = 1.0 XRP)");

    // ------------------------------------------------------------------ //
    // Step 3: Record precise pre-withdrawal state
    // ------------------------------------------------------------------ //
    const vaultPre        = await queryVault(client, vaultID);
    const assetsTotalPre  = BigInt(vaultPre.AssetsTotal     ?? "0");
    const assetsAvailPre  = BigInt(vaultPre.AssetsAvailable ?? "0");
    const totalSharesPre  = BigInt(await getTotalShares(client, shareMptID));
    const aliceSharesPre  = BigInt(await getShareBalance(client, alice.address, shareMptID));
    const bobSharesPre    = BigInt(await getShareBalance(client, bob.address,   shareMptID));
    const aliceLiquidPre  = aliceSharesPre * assetsAvailPre / totalSharesPre;

    const withdrawDrops = BigInt(xrpToDrops("0.1")); // 100,000 drops

    // Pre-compute expected shares burned under each model
    const expectedBurnAtTotal = withdrawDrops * totalSharesPre / assetsTotalPre;
    const expectedBurnAtAvail = withdrawDrops * totalSharesPre / assetsAvailPre;

    console.log(`\n[test] Pre-withdrawal state`);
    console.log(`[test]   Alice shares           : ${aliceSharesPre}`);
    console.log(`[test]   Bob shares             : ${bobSharesPre}`);
    console.log(`[test]   TotalShares            : ${totalSharesPre}`);
    console.log(`[test]   AssetsTotal            : ${assetsTotalPre} drops`);
    console.log(`[test]   AssetsAvailable        : ${assetsAvailPre} drops`);
    console.log(`[test]   Alice proportional liq : ${aliceLiquidPre} drops (${dropsToXrp(aliceLiquidPre.toString())} XRP)`);
    console.log(`\n[test] Alice withdrawing ${withdrawDrops} drops (0.1 XRP):`);
    console.log(`[test]   Predicted burn if priced at AssetsTotal    : ${expectedBurnAtTotal} shares`);
    console.log(`[test]   Predicted burn if priced at AssetsAvailable: ${expectedBurnAtAvail} shares`);
    console.log(`[test]   (these differ because AssetsAvailable < AssetsTotal)`);

    // ------------------------------------------------------------------ //
    // Step 4: Alice withdraws 0.1 XRP (within her 0.12 XRP liquid limit)
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 4: Alice withdraws 0.1 XRP while loan is active ===");
    await withdrawFromVault(client, alice, vaultID, "0.1");

    // ------------------------------------------------------------------ //
    // Step 5: Measure the actual shares burned and compare to predictions
    // ------------------------------------------------------------------ //
    const aliceSharesPost = BigInt(await getShareBalance(client, alice.address, shareMptID));
    const bobSharesPost   = BigInt(await getShareBalance(client, bob.address,   shareMptID));
    const totalSharesPost = BigInt(await getTotalShares(client, shareMptID));
    const vaultPost       = await queryVault(client, vaultID);
    const assetsTotalPost = BigInt(vaultPost.AssetsTotal     ?? "0");
    const assetsAvailPost = BigInt(vaultPost.AssetsAvailable ?? "0");

    const actualBurned = aliceSharesPre - aliceSharesPost;
    const bobUnchanged = bobSharesPost === bobSharesPre;

    const aliceBookPost  = aliceSharesPost * assetsTotalPost / totalSharesPost;
    const bobBookPost    = bobSharesPost   * assetsTotalPost / totalSharesPost;
    const aliceLiqPost   = aliceSharesPost * assetsAvailPost / totalSharesPost;
    const bobLiqPost     = bobSharesPost   * assetsAvailPost / totalSharesPost;

    console.log(`\n[test] ── Share burn result ──────────────────────────────────`);
    console.log(`[test]   Actual shares burned          : ${actualBurned}`);
    console.log(`[test]   Expected (AssetsTotal price)  : ${expectedBurnAtTotal}  → match: ${actualBurned === expectedBurnAtTotal ? "YES ✓" : "no"}`);
    console.log(`[test]   Expected (AssetsAvail price)  : ${expectedBurnAtAvail}  → match: ${actualBurned === expectedBurnAtAvail ? "YES ✓" : "no"}`);

    console.log(`\n[test] ── Bob unchanged? ─────────────────────────────────────`);
    console.log(`[test]   Bob shares pre  : ${bobSharesPre}`);
    console.log(`[test]   Bob shares post : ${bobSharesPost}  → unchanged: ${bobUnchanged ? "YES ✓" : "NO — unexpected"}`);

    console.log(`\n[test] ── Post-withdrawal positions ──────────────────────────`);
    console.log(`[test]   Alice: ${aliceSharesPost} shares`);
    console.log(`[test]     book  : ${aliceBookPost} drops (${dropsToXrp(aliceBookPost.toString())} XRP)`);
    console.log(`[test]     liquid: ${aliceLiqPost} drops (${dropsToXrp(aliceLiqPost.toString())} XRP)`);
    console.log(`[test]   Bob: ${bobSharesPost} shares`);
    console.log(`[test]     book  : ${bobBookPost} drops (${dropsToXrp(bobBookPost.toString())} XRP)`);
    console.log(`[test]     liquid: ${bobLiqPost} drops (${dropsToXrp(bobLiqPost.toString())} XRP)`);
    console.log(`[test]   Combined book: ${aliceBookPost + bobBookPost} drops (AssetsTotal: ${assetsTotalPost})`);

    // Under AssetsTotal pricing:
    //   Alice total (withdrawn + remaining book) = 100,000 + 500,000 = 600,000 drops = 0.6 XRP ✓
    //   Bob book unchanged at 400,000 drops = 0.4 XRP ✓
    console.log(`\n[test] ── Wealth accounting (withdrawn + remaining book) ─────`);
    const aliceTotalBook = withdrawDrops + aliceBookPost;
    console.log(`[test]   Alice: ${withdrawDrops} (withdrawn) + ${aliceBookPost} (book) = ${aliceTotalBook} drops`);
    console.log(`[test]         deposited 600,000 drops — difference: ${aliceTotalBook - 600000n} drops (should be 0)`);
    console.log(`[test]   Bob  : ${bobBookPost} drops book — deposited 400,000 drops — difference: ${bobBookPost - 400000n} drops (should be 0)`);

    await snapshot(client, vaultID, shareMptID, depositors,
      "Step 5 — after Alice partial withdrawal");

    // ------------------------------------------------------------------ //
    // Step 6: Carol repays all 4 instalments
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 6: Carol repays all 4 instalments ===");
    for (let i = 1; i <= 4; i++) {
      const loanState = await getLoan(client, loanID);
      console.log(`\n[test] Payment ${i}/4 — PaymentRemaining: ${loanState.PaymentRemaining}`);
      await makePeriodicPayment(client, carol, loanID, loanState.PeriodicPayment);
    }

    await snapshot(client, vaultID, shareMptID, depositors,
      "Step 6 — after full repayment (vault fully liquid)");

    // ------------------------------------------------------------------ //
    // Step 7: Both depositors withdraw their full remaining positions
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 7: full remaining withdrawals ===");

    const vaultFinal      = await queryVault(client, vaultID);
    const totalSharesFinal = BigInt(await getTotalShares(client, shareMptID));
    const assetsAvailFinal = BigInt(vaultFinal.AssetsAvailable ?? "0");

    const aliceSharesFinal = BigInt(await getShareBalance(client, alice.address, shareMptID));
    const bobSharesFinal   = BigInt(await getShareBalance(client, bob.address,   shareMptID));

    const aliceFinalDrops = aliceSharesFinal * assetsAvailFinal / totalSharesFinal;
    const bobFinalDrops   = bobSharesFinal   * assetsAvailFinal / totalSharesFinal;

    console.log(`[test] Alice withdrawing ${aliceFinalDrops} drops (${dropsToXrp(aliceFinalDrops.toString())} XRP)`);
    await withdrawFromVault(client, alice, vaultID, dropsToXrp(aliceFinalDrops.toString()));

    console.log(`[test] Bob withdrawing ${bobFinalDrops} drops (${dropsToXrp(bobFinalDrops.toString())} XRP)`);
    await withdrawFromVault(client, bob,   vaultID, dropsToXrp(bobFinalDrops.toString()));

    // ------------------------------------------------------------------ //
    // Final tally
    // ------------------------------------------------------------------ //
    const aliceTotalReceived = withdrawDrops + aliceFinalDrops;
    const bobTotalReceived   = bobFinalDrops;

    console.log(`\n[test] ══════════════════════════════════════════════════════`);
    console.log(`[test]  FINAL TALLY`);
    console.log(`[test] ──────────────────────────────────────────────────────`);
    console.log(`[test]  Alice  deposited        :   600,000 drops`);
    console.log(`[test]  Alice  mid-loan withdraw: + ${withdrawDrops} drops`);
    console.log(`[test]  Alice  final withdraw   : + ${aliceFinalDrops} drops`);
    console.log(`[test]  Alice  TOTAL received   :   ${aliceTotalReceived} drops  (${dropsToXrp(aliceTotalReceived.toString())} XRP)`);
    console.log(`[test] ──────────────────────────────────────────────────────`);
    console.log(`[test]  Bob    deposited        :   400,000 drops`);
    console.log(`[test]  Bob    TOTAL received   :   ${bobTotalReceived} drops  (${dropsToXrp(bobTotalReceived.toString())} XRP)`);
    console.log(`[test] ──────────────────────────────────────────────────────`);
    console.log(`[test]  Combined received       :   ${aliceTotalReceived + bobTotalReceived} drops`);
    console.log(`[test]  Total deposited         :   1,000,000 drops`);
    console.log(`[test]  Gap (tx fees)           :   ${1000000n - (aliceTotalReceived + bobTotalReceived)} drops`);
    console.log(`[test] ══════════════════════════════════════════════════════`);

    console.log("\n" + "=".repeat(70));
    console.log(" Share accounting test complete.");
    console.log("=".repeat(70));

  } finally {
    await client.disconnect();
    console.log("\n[client] Disconnected.");
  }
}

main().catch((err) => {
  console.error("\n[fatal]", err.message ?? err);
  process.exit(1);
});
