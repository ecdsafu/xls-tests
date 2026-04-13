/**
 * test_redemption.js
 *
 * Demonstrates the AssetsAvailable vs AssetsTotal divergence in XLS-65/66.
 *
 * When a loan is active, AssetsTotal includes the outstanding principal but
 * AssetsAvailable only reflects liquid holdings.  A depositor whose
 * proportional book claim exceeds AssetsAvailable cannot fully redeem until
 * the borrower repays — even though their shares are nominally worth more.
 *
 * Scenario
 * ────────
 *  Alice deposits 0.7 XRP (70%), Bob deposits 0.3 XRP (30%)  →  1 XRP total
 *  Bob borrows 0.9 XRP  →  AssetsAvailable drops to 0.1 XRP
 *
 *  Step 4 : Alice tries to redeem 0.7 XRP (her full book claim)
 *           Expected: REJECTED — only 0.1 XRP is liquid
 *
 *  Step 5 : Bob redeems 0.05 XRP (fits within the 0.1 XRP available)
 *           Expected: SUCCESS
 *
 *  Step 6 : Bob repays the 1st loan instalment (0.3 XRP)
 *           AssetsAvailable rises to ~0.35 XRP
 *
 *  Step 7 : Alice retries for 0.25 XRP
 *           Expected: SUCCESS — liquidity has been restored
 *
 * Interest rate is 0 so every periodic payment is a clean 300,000 drops
 * with no floating-point rounding to deal with.
 */

import { xrpToDrops, dropsToXrp } from "xrpl";
import { createClient } from "./src/client.js";
import { createAndFundWallet } from "./src/wallet.js";
import {
  createVault,
  depositToVault,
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

/** Query raw vault ledger entry without side-effect logging. */
async function queryVault(client, vaultID) {
  const res = await client.request({
    command: "ledger_entry",
    index: vaultID,
    ledger_index: "validated",
  });
  return res.result.node;
}

/**
 * Attempt a VaultWithdraw.  Returns the transaction result code string
 * ("tesSUCCESS", "tecINSUFFICIENT_FUNDS", etc.) without throwing.
 */
async function tryWithdraw(client, wallet, vaultID, amountXrp, label) {
  const drops = xrpToDrops(amountXrp);
  console.log(`\n[test] ${label}`);
  console.log(`[test]   account : ${wallet.address}`);
  console.log(`[test]   amount  : ${amountXrp} XRP (${drops} drops)`);

  try {
    const tx = {
      TransactionType: "VaultWithdraw",
      Account: wallet.address,
      VaultID: vaultID,
      Amount: drops,
    };
    const prepared = await client.autofill(tx);
    const signed   = wallet.sign(prepared);
    const result   = await client.submitAndWait(signed.tx_blob);
    const outcome  = result.result.meta.TransactionResult;

    if (outcome === "tesSUCCESS") {
      console.log(`[test]   result  : SUCCESS ✓`);
    } else {
      console.log(`[test]   result  : REJECTED — ${outcome}`);
    }
    return outcome;
  } catch (err) {
    console.log(`[test]   result  : ERROR — ${err.message}`);
    return "error";
  }
}

/**
 * Print a structured vault snapshot with per-depositor book value and
 * liquid (immediately redeemable) value side by side.
 */
async function logVaultSnapshot(client, vaultID, shareMptID, depositors, label) {
  const vault     = await queryVault(client, vaultID);
  const total     = vault.AssetsTotal     ?? "0";
  const available = vault.AssetsAvailable ?? "0";
  const locked    = (BigInt(total) - BigInt(available)).toString();

  const totalShares = await getTotalShares(client, shareMptID);

  console.log(`\n[test] ┌─────────────────────────────────────────────────`);
  console.log(`[test] │  Vault state: ${label}`);
  console.log(`[test] ├─────────────────────────────────────────────────`);
  console.log(`[test] │  AssetsTotal     : ${String(dropsToXrp(total)).padStart(10)} XRP  (${total} drops)`);
  console.log(`[test] │  AssetsAvailable : ${String(dropsToXrp(available)).padStart(10)} XRP  (${available} drops)  ← redeemable now`);
  console.log(`[test] │  Locked in loan  : ${String(dropsToXrp(locked)).padStart(10)} XRP  (${locked} drops)  ← illiquid`);
  console.log(`[test] │  Total shares    : ${totalShares}`);
  console.log(`[test] ├─────────────────────────────────────────────────`);

  for (const { wallet, name } of depositors) {
    const shares = await getShareBalance(client, wallet.address, shareMptID);

    if (shares === "0" || BigInt(totalShares) === 0n) {
      console.log(`[test] │  ${name}: 0 shares`);
      continue;
    }

    const pct           = (Number(shares) / Number(totalShares) * 100).toFixed(1);
    const bookDrops     = (BigInt(shares) * BigInt(total)     / BigInt(totalShares)).toString();
    const liquidDrops   = (BigInt(shares) * BigInt(available) / BigInt(totalShares)).toString();
    const shortfall     = BigInt(bookDrops) - BigInt(liquidDrops);

    console.log(`[test] │  ${name}: ${shares} shares (${pct}%)`);
    console.log(`[test] │    book value  : ${dropsToXrp(bookDrops)} XRP  — full proportional claim`);
    console.log(`[test] │    liquid now  : ${dropsToXrp(liquidDrops)} XRP  — redeemable immediately`);
    if (shortfall > 0n) {
      console.log(`[test] │    shortfall   : ${dropsToXrp(shortfall.toString())} XRP  — locked until borrower repays`);
    }
  }

  console.log(`[test] └─────────────────────────────────────────────────`);
}

// ── main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log("=".repeat(60));
  console.log(" XRPL Redemption Test: AssetsAvailable vs AssetsTotal");
  console.log("=".repeat(60));

  const client = await createClient();

  try {
    // ------------------------------------------------------------------ //
    // Step 1: Fund wallets
    // ------------------------------------------------------------------ //
    console.log("\n--- Step 1: Fund wallets ---");
    const { wallet: alice } = await createAndFundWallet(client, "alice");
    const { wallet: bob   } = await createAndFundWallet(client, "bob");

    const depositors = [
      { wallet: alice, name: "Alice (depositor A, 70%)" },
      { wallet: bob,   name: "Bob   (depositor B, 30%)" },
    ];

    // ------------------------------------------------------------------ //
    // Step 2: Create vault; Alice deposits 0.7 XRP, Bob deposits 0.3 XRP
    // ------------------------------------------------------------------ //
    console.log("\n--- Step 2: Create vault and deposit ---");
    const vaultID = await createVault(client, alice);

    await depositToVault(client, alice, vaultID, "0.7");
    await depositToVault(client, bob,   vaultID, "0.3");

    const vaultInit  = await queryVault(client, vaultID);
    const shareMptID = vaultInit.ShareMPTID;

    await logVaultSnapshot(client, vaultID, shareMptID, depositors,
      "after deposits — fully liquid");

    // ------------------------------------------------------------------ //
    // Step 3: Bob borrows 0.9 XRP through a LoanBroker
    //
    // After the loan:
    //   AssetsTotal     = 1,000,000 drops  (no interest at rate 0)
    //   AssetsAvailable =   100,000 drops  (only 0.1 XRP remains liquid)
    //
    // With IR = 0 each periodic payment is exactly 300,000 drops (no float).
    // ------------------------------------------------------------------ //
    console.log("\n--- Step 3: Issue 0.9 XRP loan (leaves only 0.1 XRP liquid) ---");

    const loanBrokerID = await createLoanBroker(client, alice, vaultID);
    await depositCover(client, alice, loanBrokerID, "0.05");

    // 900,000 drops / 3 payments = 300,000 drops each — exact integer
    const loanID = await createLoan(client, bob, alice, loanBrokerID, "0.9", {
      paymentInterval: 60,
      paymentTotal:    3,
      gracePeriod:     60,
      // interestRate defaults to 0 — keeps maths clean
    });
    const loan = await getLoan(client, loanID);

    await logVaultSnapshot(client, vaultID, shareMptID, depositors,
      "after loan — 0.9 XRP illiquid, 0.1 XRP available");

    // ------------------------------------------------------------------ //
    // Step 4: Alice tries to redeem her full book claim (0.7 XRP)
    //
    // Her book value is 70% × 1.0 XRP = 0.7 XRP, but only 0.1 XRP is
    // liquid.  The ledger should reject the withdrawal.
    // ------------------------------------------------------------------ //
    console.log("\n--- Step 4: Alice attempts full redemption (0.7 XRP) ---");
    console.log("[test] Alice book value = 0.7 XRP, AssetsAvailable = 0.1 XRP");
    console.log("[test] Expected: REJECTED (insufficient liquidity)");
    await tryWithdraw(client, alice, vaultID, "0.7", "Alice — full book claim");

    // ------------------------------------------------------------------ //
    // Step 5: Bob redeems 0.05 XRP — fits within AssetsAvailable
    //
    // 0.05 XRP < 0.1 XRP available → should succeed.
    // After this: AssetsAvailable ≈ 0.05 XRP
    // ------------------------------------------------------------------ //
    console.log("\n--- Step 5: Bob withdraws 0.05 XRP (fits in 0.1 XRP available) ---");
    console.log("[test] Expected: SUCCESS");
    await tryWithdraw(client, bob, vaultID, "0.05", "Bob — small withdrawal");

    await logVaultSnapshot(client, vaultID, shareMptID, depositors,
      "after Bob partial withdrawal — AssetsAvailable now ~0.05 XRP");

    // ------------------------------------------------------------------ //
    // Step 6: Bob makes the 1st scheduled loan repayment (0.3 XRP)
    //
    // This is submitted before the 60-s due date so no late-payment flag
    // is needed.  Each payment returns 300,000 drops of principal to the
    // vault, raising AssetsAvailable from ~0.05 XRP to ~0.35 XRP.
    // ------------------------------------------------------------------ //
    console.log("\n--- Step 6: Bob repays 1st instalment (0.3 XRP) ---");
    console.log(`[test] PeriodicPayment = ${loan.PeriodicPayment} drops`);
    await makePeriodicPayment(client, bob, loanID, loan.PeriodicPayment);

    await logVaultSnapshot(client, vaultID, shareMptID, depositors,
      "after 1st repayment — AssetsAvailable restored to ~0.35 XRP");

    // ------------------------------------------------------------------ //
    // Step 7: Alice retries with 0.25 XRP — should succeed now
    //
    // AssetsAvailable ≈ 0.35 XRP after the repayment, so 0.25 XRP fits.
    // ------------------------------------------------------------------ //
    console.log("\n--- Step 7: Alice retries for 0.25 XRP (now fits) ---");
    console.log("[test] Expected: SUCCESS — liquidity restored by repayment");
    await tryWithdraw(client, alice, vaultID, "0.25", "Alice — partial retry");

    await logVaultSnapshot(client, vaultID, shareMptID, depositors,
      "final state");

    console.log("\n" + "=".repeat(60));
    console.log(" Redemption test complete.");
    console.log("=".repeat(60));

  } finally {
    await client.disconnect();
    console.log("\n[client] Disconnected.");
  }
}

main().catch((err) => {
  console.error("\n[fatal]", err.message ?? err);
  process.exit(1);
});
