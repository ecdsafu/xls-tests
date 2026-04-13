/**
 * test_stress.js — XLS-65/66 multi-phase stress test
 *
 * Phases
 * ──────
 *  1  Vault creation + Alice (0.6) and Bob (0.4) deposit
 *  2  Carol borrows 0.6 XRP (Loan 1) — leaves 0.4 XRP liquid
 *  3  Dave deposits 0.3 XRP mid-loan — tests share pricing during active loan
 *  4  Dave borrows 0.6 XRP (Loan 2) — two concurrent loans, 0.1 XRP liquid
 *  5  Withdrawal stress: Alice full claim rejected, Dave small claim accepted
 *  6  Repay Loan 1 (Carol, 3 instalments of 0.2 XRP)
 *  7  Repay Loan 2 (Dave, 3 instalments of 0.2 XRP)
 *  8  Partial withdrawals by all depositors; share math verification
 *  9  Reborrow: Carol takes Loan 3 on same vault; repays fully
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

async function queryVault(client, vaultID) {
  const res = await client.request({
    command: "ledger_entry",
    index: vaultID,
    ledger_index: "validated",
  });
  return res.result.node;
}

async function tryWithdraw(client, wallet, vaultID, amountXrp, label) {
  console.log(`\n[test] ${label}: withdraw ${amountXrp} XRP`);
  try {
    const tx = {
      TransactionType: "VaultWithdraw",
      Account: wallet.address,
      VaultID: vaultID,
      Amount: xrpToDrops(amountXrp),
    };
    const prepared = await client.autofill(tx);
    const signed   = wallet.sign(prepared);
    const result   = await client.submitAndWait(signed.tx_blob);
    const outcome  = result.result.meta.TransactionResult;
    console.log(`[test] ${label}: ${outcome === "tesSUCCESS" ? "SUCCESS ✓" : "REJECTED — " + outcome}`);
    return outcome;
  } catch (err) {
    console.log(`[test] ${label}: ERROR — ${err.message}`);
    return "error";
  }
}

async function snapshot(client, vaultID, shareMptID, depositors, label) {
  const vault     = await queryVault(client, vaultID);
  const total     = vault.AssetsTotal     ?? "0";
  const available = vault.AssetsAvailable ?? "0";
  const locked    = (BigInt(total) - BigInt(available)).toString();
  const shares    = await getTotalShares(client, shareMptID);

  console.log(`\n[snap] ┌── ${label}`);
  console.log(`[snap] │  AssetsTotal     ${String(dropsToXrp(total)).padStart(8)} XRP  (${total} drops)`);
  console.log(`[snap] │  AssetsAvailable ${String(dropsToXrp(available)).padStart(8)} XRP  (${available} drops)`);
  console.log(`[snap] │  Locked          ${String(dropsToXrp(locked)).padStart(8)} XRP  (${locked} drops)`);
  console.log(`[snap] │  TotalShares     ${shares}`);

  for (const { wallet, name } of depositors) {
    const bal = await getShareBalance(client, wallet.address, shareMptID);
    if (bal === "0" || BigInt(shares) === 0n) {
      console.log(`[snap] │  ${name}: 0 shares`);
      continue;
    }
    const pct       = (Number(bal) / Number(shares) * 100).toFixed(1);
    const book      = (BigInt(bal) * BigInt(total)     / BigInt(shares)).toString();
    const liquid    = (BigInt(bal) * BigInt(available) / BigInt(shares)).toString();
    const shortfall = BigInt(book) - BigInt(liquid);
    console.log(`[snap] │  ${name}: ${bal} shares (${pct}%)  book=${dropsToXrp(book)} XRP  liquid=${dropsToXrp(liquid)} XRP${shortfall > 0n ? `  shortfall=${dropsToXrp(shortfall.toString())} XRP` : ""}`);
  }
  console.log(`[snap] └──`);
  return vault;
}

// ── main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log("=".repeat(60));
  console.log(" XLS-65/66 Stress Test");
  console.log("=".repeat(60));

  const client = await createClient();

  try {
    // ------------------------------------------------------------------ //
    // Setup: fund four wallets
    // ------------------------------------------------------------------ //
    console.log("\n--- Setup: fund wallets ---");
    const { wallet: alice } = await createAndFundWallet(client, "alice");
    const { wallet: bob   } = await createAndFundWallet(client, "bob");
    const { wallet: carol } = await createAndFundWallet(client, "carol");
    const { wallet: dave  } = await createAndFundWallet(client, "dave");

    // depositors list used in snapshots — carol/dave added as they join
    const depositors = [
      { wallet: alice, name: "Alice" },
      { wallet: bob,   name: "Bob  " },
    ];

    // ------------------------------------------------------------------ //
    // Phase 1: create vault; Alice 0.6 XRP, Bob 0.4 XRP
    // ------------------------------------------------------------------ //
    console.log("\n=== Phase 1: vault + deposits ===");
    const vaultID = await createVault(client, alice);
    await depositToVault(client, alice, vaultID, "0.6");
    await depositToVault(client, bob,   vaultID, "0.4");

    const vaultInit  = await queryVault(client, vaultID);
    const shareMptID = vaultInit.ShareMPTID;

    await snapshot(client, vaultID, shareMptID, depositors, "Phase 1 — after deposits");

    // ------------------------------------------------------------------ //
    // Phase 2: Carol borrows 0.6 XRP (Loan 1)
    //   3 payments × 200,000 drops — leaves 0.4 XRP available
    // ------------------------------------------------------------------ //
    console.log("\n=== Phase 2: Loan 1 — Carol borrows 0.6 XRP ===");
    const loanBrokerID = await createLoanBroker(client, alice, vaultID);
    await depositCover(client, alice, loanBrokerID, "0.05");

    const loan1ID = await createLoan(client, carol, alice, loanBrokerID, "0.6", {
      paymentInterval: 60,
      paymentTotal:    3,
      gracePeriod:     60,
    });
    const loan1 = await getLoan(client, loan1ID);

    await snapshot(client, vaultID, shareMptID, depositors,
      "Phase 2 — after Loan 1 (0.6 XRP out, 0.4 XRP liquid)");

    // ------------------------------------------------------------------ //
    // Phase 3: Dave deposits 0.3 XRP while Loan 1 is active
    //   Shares issued = 300,000 × TotalShares / AssetsTotal
    //   Dave pays a fair price but his liquid claim < deposit
    // ------------------------------------------------------------------ //
    console.log("\n=== Phase 3: Dave deposits 0.3 XRP mid-loan ===");
    await depositToVault(client, dave, vaultID, "0.3");
    depositors.push({ wallet: dave, name: "Dave " });

    await snapshot(client, vaultID, shareMptID, depositors,
      "Phase 3 — Dave joined mid-loan");

    // ------------------------------------------------------------------ //
    // Phase 4: Dave borrows 0.6 XRP (Loan 2) — two concurrent loans
    //   AssetsAvailable drops from 0.7 to 0.1 XRP
    // ------------------------------------------------------------------ //
    console.log("\n=== Phase 4: Loan 2 — Dave borrows 0.6 XRP ===");
    const loan2ID = await createLoan(client, dave, alice, loanBrokerID, "0.6", {
      paymentInterval: 60,
      paymentTotal:    3,
      gracePeriod:     60,
    });
    const loan2 = await getLoan(client, loan2ID);

    await snapshot(client, vaultID, shareMptID, depositors,
      "Phase 4 — two concurrent loans (0.1 XRP liquid)");

    // ------------------------------------------------------------------ //
    // Phase 5: withdrawal stress under dual loans
    // ------------------------------------------------------------------ //
    console.log("\n=== Phase 5: withdrawal stress ===");

    // Alice book claim = 600,000/1,300,000 × 1,300,000 = 600,000 drops = 0.6 XRP
    // AssetsAvailable = 100,000 → expect REJECTED
    await tryWithdraw(client, alice, vaultID, "0.6", "Alice full claim (expect REJECTED)");

    // Bob tries 0.03 XRP (30,000 drops) — fits inside 100,000 available → expect SUCCESS
    await tryWithdraw(client, bob, vaultID, "0.03", "Bob 0.03 XRP (expect SUCCESS)");

    // Alice retries 0.03 XRP — AssetsAvailable now ~70,000 → expect SUCCESS
    await tryWithdraw(client, alice, vaultID, "0.03", "Alice 0.03 XRP retry (expect SUCCESS)");

    // Attempt to drain remaining ~40,000 drops — Alice tries 0.05 XRP → expect REJECTED
    await tryWithdraw(client, alice, vaultID, "0.05", "Alice 0.05 XRP (expect REJECTED — low liquidity)");

    await snapshot(client, vaultID, shareMptID, depositors,
      "Phase 5 — after withdrawal attempts");

    // ------------------------------------------------------------------ //
    // Phase 6: repay Loan 1 (Carol, 3 × 200,000 drops)
    //   Each payment submitted before the 60-s due date.
    //   We submit immediately after setup; intermediate steps consume ~20s
    //   so we are safely within the window.
    // ------------------------------------------------------------------ //
    console.log("\n=== Phase 6: repay Loan 1 (Carol) ===");
    for (let i = 1; i <= 3; i++) {
      const loanState = await getLoan(client, loan1ID);
      console.log(`\n[test] Loan 1 payment ${i}/3 — PaymentRemaining: ${loanState.PaymentRemaining}`);
      await makePeriodicPayment(client, carol, loan1ID, loanState.PeriodicPayment);
      await snapshot(client, vaultID, shareMptID, depositors,
        `Phase 6 — after Loan 1 payment ${i}/3`);
    }

    // ------------------------------------------------------------------ //
    // Phase 7: repay Loan 2 (Dave, 3 × 200,000 drops)
    // ------------------------------------------------------------------ //
    console.log("\n=== Phase 7: repay Loan 2 (Dave) ===");
    for (let i = 1; i <= 3; i++) {
      const loanState = await getLoan(client, loan2ID);
      console.log(`\n[test] Loan 2 payment ${i}/3 — PaymentRemaining: ${loanState.PaymentRemaining}`);
      await makePeriodicPayment(client, dave, loan2ID, loanState.PeriodicPayment);
      await snapshot(client, vaultID, shareMptID, depositors,
        `Phase 7 — after Loan 2 payment ${i}/3`);
    }

    // ------------------------------------------------------------------ //
    // Phase 8: partial withdrawals — verify share math after full repayment
    // ------------------------------------------------------------------ //
    console.log("\n=== Phase 8: partial withdrawals ===");

    // Alice withdraws 0.2 XRP
    await tryWithdraw(client, alice, vaultID, "0.2", "Alice 0.2 XRP");
    // Bob withdraws 0.1 XRP
    await tryWithdraw(client, bob,   vaultID, "0.1", "Bob 0.1 XRP");
    // Dave withdraws 0.1 XRP
    await tryWithdraw(client, dave,  vaultID, "0.1", "Dave 0.1 XRP");

    await snapshot(client, vaultID, shareMptID, depositors,
      "Phase 8 — after partial withdrawals");

    // ------------------------------------------------------------------ //
    // Phase 9: reborrow — Carol takes Loan 3 on the same vault/broker
    //   Make one periodic payment, then full-repay the remainder
    // ------------------------------------------------------------------ //
    console.log("\n=== Phase 9: reborrow — Carol takes Loan 3 ===");

    const loan3ID = await createLoan(client, carol, alice, loanBrokerID, "0.4", {
      paymentInterval: 60,
      paymentTotal:    2,
      gracePeriod:     60,
    });
    const loan3 = await getLoan(client, loan3ID);

    await snapshot(client, vaultID, shareMptID, depositors,
      "Phase 9 — Loan 3 created (0.4 XRP out)");

    // Pay all instalments as periodic — TF_LOAN_FULL_PAYMENT is rejected
    // when PaymentRemaining = 1 (it's already the final scheduled payment)
    for (let i = 1; i <= 2; i++) {
      const loanState = await getLoan(client, loan3ID);
      console.log(`\n[test] Loan 3 payment ${i}/2 — PaymentRemaining: ${loanState.PaymentRemaining}`);
      await makePeriodicPayment(client, carol, loan3ID, loanState.PeriodicPayment);
      await snapshot(client, vaultID, shareMptID, depositors,
        `Phase 9 — after Loan 3 payment ${i}/2`);
    }

    await snapshot(client, vaultID, shareMptID, depositors,
      "Phase 9 — Loan 3 fully repaid (vault liquid)");

    console.log("\n" + "=".repeat(60));
    console.log(" Stress test complete.");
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
