/**
 * test_overdue_loan.js
 *
 * Security test: what happens when a loan payment is missed entirely —
 * both the payment window and the grace period expire with no payment?
 *
 * Key questions
 * ─────────────
 *   1. Can the borrower still pay after the grace period? With what flag?
 *   2. Does the ledger auto-default / close the loan?
 *   3. Are vault assets permanently locked (AssetsAvailable never recovers)?
 *   4. Can depositors still withdraw their liquid portion after default?
 *   5. Is there any liquidation or recovery mechanism?
 *
 * Timing
 * ──────
 *   PaymentInterval : 60 s  (minimum allowed)
 *   GracePeriod     : 60 s
 *   Payment window  : T+0 → T+120 (loan creation to grace expiry)
 *   Test waits      : 130 s after loan creation before attempting payment
 *
 * ⚠  This test takes ~2.5 minutes to run due to the intentional wait.
 *
 * Sequence
 * ────────
 *   1. Alice and Bob deposit into vault (1.0 XRP total)
 *   2. Carol borrows 0.6 XRP (3 × 0.2 XRP instalments)
 *   3. Wait 130 s — both payment window and grace period expire
 *   4. Attempt plain LoanPay (no flags)         → record result
 *   5. Attempt LoanPay with TF_LOAN_LATE_PAYMENT → record result
 *   6. Query vault and loan state — are assets still locked?
 *   7. Alice attempts to withdraw her liquid portion — is it blocked?
 *   8. If a payment did succeed in step 4/5, complete repayment and verify recovery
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

const TF_LOAN_LATE_PAYMENT = 0x00040000;
const TF_LOAN_FULL_PAYMENT = 0x00020000;

// ── helpers ────────────────────────────────────────────────────────────────

async function queryVault(client, vaultID) {
  const res = await client.request({
    command: "ledger_entry",
    index: vaultID,
    ledger_index: "validated",
  });
  return res.result.node;
}

async function vaultSnapshot(client, vaultID, shareMptID, depositors, label) {
  const vault     = await queryVault(client, vaultID);
  const total     = vault.AssetsTotal     ?? "0";
  const available = vault.AssetsAvailable ?? "0";
  const locked    = (BigInt(total) - BigInt(available)).toString();
  const totalSh   = await getTotalShares(client, shareMptID);

  console.log(`\n[snap] ┌── ${label}`);
  console.log(`[snap] │  AssetsTotal     : ${dropsToXrp(total)} XRP  (${total} drops)`);
  console.log(`[snap] │  AssetsAvailable : ${dropsToXrp(available)} XRP  (${available} drops)`);
  console.log(`[snap] │  Locked          : ${dropsToXrp(locked)} XRP  (${locked} drops)`);

  for (const { wallet, name } of depositors) {
    const sh  = await getShareBalance(client, wallet.address, shareMptID);
    const liq = BigInt(totalSh) > 0n
      ? (BigInt(sh) * BigInt(available) / BigInt(totalSh)).toString()
      : "0";
    console.log(`[snap] │  ${name}: ${sh} shares  liquid=${dropsToXrp(liq)} XRP`);
  }
  console.log(`[snap] └──`);
  return vault;
}

/** Attempt a LoanPay with optional flags; return result code without throwing. */
async function tryLoanPay(client, wallet, loanID, amountDrops, flags, label) {
  console.log(`\n[test] ${label}`);
  const tx = {
    TransactionType: "LoanPay",
    Account: wallet.address,
    LoanID: loanID,
    Amount: amountDrops.toString(),
    ...(flags ? { Flags: flags } : {}),
  };
  try {
    const prepared = await client.autofill(tx);
    const signed   = wallet.sign(prepared);
    const result   = await client.submitAndWait(signed.tx_blob);
    const outcome  = result.result.meta.TransactionResult;
    console.log(`[test]   result : ${outcome === "tesSUCCESS" ? "SUCCESS ✓" : "REJECTED — " + outcome}`);
    console.log(`[test]   hash   : ${result.result.hash}`);
    return outcome;
  } catch (err) {
    console.log(`[test]   result : ERROR — ${err.message}`);
    return "error";
  }
}

/** Attempt a VaultWithdraw; return result code without throwing. */
async function tryWithdraw(client, wallet, vaultID, amountXrp, label) {
  console.log(`\n[test] ${label}`);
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
    console.log(`[test]   result : ${outcome === "tesSUCCESS" ? "SUCCESS ✓" : "REJECTED — " + outcome}`);
    return outcome;
  } catch (err) {
    console.log(`[test]   result : ERROR — ${err.message}`);
    return "error";
  }
}

// ── main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log("=".repeat(60));
  console.log(" Security Test: Overdue Loan Behaviour");
  console.log(" (PaymentInterval=60s, GracePeriod=60s, wait=130s)");
  console.log("=".repeat(60));

  const client = await createClient();

  try {
    // ------------------------------------------------------------------ //
    // Setup
    // ------------------------------------------------------------------ //
    console.log("\n--- Setup ---");
    const { wallet: alice } = await createAndFundWallet(client, "alice");
    const { wallet: bob   } = await createAndFundWallet(client, "bob");
    const { wallet: carol } = await createAndFundWallet(client, "carol");

    const depositors = [
      { wallet: alice, name: "Alice" },
      { wallet: bob,   name: "Bob  " },
    ];

    // ------------------------------------------------------------------ //
    // Step 1: vault setup
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 1: vault + deposits ===");
    const vaultID = await createVault(client, alice);
    await depositToVault(client, alice, vaultID, "0.6");
    await depositToVault(client, bob,   vaultID, "0.4");

    const vaultInit  = await queryVault(client, vaultID);
    const shareMptID = vaultInit.ShareMPTID;

    // ------------------------------------------------------------------ //
    // Step 2: Carol borrows 0.6 XRP
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 2: Carol borrows 0.6 XRP ===");
    const loanBrokerID = await createLoanBroker(client, alice, vaultID);
    await depositCover(client, alice, loanBrokerID, "0.05");

    const loanID = await createLoan(client, carol, alice, loanBrokerID, "0.6", {
      paymentInterval: 60,
      paymentTotal:    3,
      gracePeriod:     60,
    });

    await vaultSnapshot(client, vaultID, shareMptID, depositors,
      "after loan creation");

    const loan0 = await getLoan(client, loanID);
    console.log(`\n[test] Loan created. Payment window: T+0 to T+120 (60s interval + 60s grace)`);
    console.log(`[test] Waiting 130 s for both to expire...`);

    // ------------------------------------------------------------------ //
    // Step 3: wait for payment window + grace period to expire
    // ------------------------------------------------------------------ //
    const WAIT_MS = 130_000;
    const start = Date.now();
    while (Date.now() - start < WAIT_MS) {
      const elapsed = Math.floor((Date.now() - start) / 1000);
      process.stdout.write(`\r[test] ${elapsed}s / 130s elapsed...`);
      await new Promise((r) => setTimeout(r, 2000));
    }
    process.stdout.write("\n");
    console.log("[test] Grace period should now be expired.");

    // ------------------------------------------------------------------ //
    // Step 4: attempt plain LoanPay (no flags) after grace expiry
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 4: plain LoanPay after grace period expiry ===");
    console.log("[test] No flags — testing if ledger accepts an overdue plain payment");
    const r1 = await tryLoanPay(
      client, carol, loanID,
      BigInt(Math.ceil(Number(loan0.PeriodicPayment))),
      null,
      "Carol → LoanPay (no flags) after grace expiry"
    );

    // ------------------------------------------------------------------ //
    // Step 5: attempt LoanPay with TF_LOAN_LATE_PAYMENT after grace expiry
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 5: LoanPay with TF_LOAN_LATE_PAYMENT after grace expiry ===");
    console.log("[test] Testing if the late-payment flag unlocks an overdue payment");
    const r2 = await tryLoanPay(
      client, carol, loanID,
      BigInt(Math.ceil(Number(loan0.PeriodicPayment))),
      TF_LOAN_LATE_PAYMENT,
      "Carol → LoanPay (TF_LOAN_LATE_PAYMENT) after grace expiry"
    );

    // ------------------------------------------------------------------ //
    // Step 6: query vault and loan state
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 6: vault and loan state after overdue period ===");
    await vaultSnapshot(client, vaultID, shareMptID, depositors,
      "after overdue period + payment attempts");

    let loanStillOpen = true;
    try {
      const loanState = await getLoan(client, loanID);
      console.log(`\n[test] Loan still open — PrincipalOutstanding: ${loanState.PrincipalOutstanding} drops`);
      console.log(`[test]   PaymentRemaining : ${loanState.PaymentRemaining}`);
    } catch (err) {
      loanStillOpen = false;
      console.log(`\n[test] Loan entry not found — may have been auto-closed/defaulted: ${err.message}`);
    }

    // ------------------------------------------------------------------ //
    // Step 7: Alice attempts to withdraw her liquid portion
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 7: Alice attempts withdrawal of liquid portion ===");
    const vaultNow   = await queryVault(client, vaultID);
    const totalSh    = BigInt(await getTotalShares(client, shareMptID));
    const aliceSh    = BigInt(await getShareBalance(client, alice.address, shareMptID));
    const avail      = BigInt(vaultNow.AssetsAvailable ?? "0");
    const aliceLiquid = totalSh > 0n ? aliceSh * avail / totalSh : 0n;

    console.log(`[test] Alice's proportional liquid: ${aliceLiquid} drops (${dropsToXrp(aliceLiquid.toString())} XRP)`);

    if (aliceLiquid > 0n) {
      await tryWithdraw(client, alice, vaultID,
        dropsToXrp(aliceLiquid.toString()),
        `Alice → withdraw ${dropsToXrp(aliceLiquid.toString())} XRP (proportional liquid)`);
    } else {
      console.log("[test] Alice has 0 liquid — no withdrawal attempted");
    }

    // ------------------------------------------------------------------ //
    // Step 8: if a payment attempt succeeded, complete repayment
    // ------------------------------------------------------------------ //
    if ((r1 === "tesSUCCESS" || r2 === "tesSUCCESS") && loanStillOpen) {
      console.log("\n=== Step 8: complete loan repayment after successful overdue payment ===");
      try {
        for (let i = 0; i < 5; i++) {
          const ls = await getLoan(client, loanID);
          if (!ls || Number(ls.PaymentRemaining) === 0) break;
          console.log(`[test] Payment remaining: ${ls.PaymentRemaining}`);
          await makePeriodicPayment(client, carol, loanID, ls.PeriodicPayment);
        }
        await vaultSnapshot(client, vaultID, shareMptID, depositors,
          "after full repayment");
      } catch (err) {
        console.log(`[test] Repayment attempt: ${err.message}`);
      }
    }

    // ------------------------------------------------------------------ //
    // Summary
    // ------------------------------------------------------------------ //
    console.log("\n" + "=".repeat(60));
    console.log(" Results");
    console.log("=".repeat(60));
    console.log(` Plain LoanPay after grace expiry          : ${r1}`);
    console.log(` LoanPay (TF_LOAN_LATE_PAYMENT) after grace: ${r2}`);
    console.log(` Loan still open after attempts            : ${loanStillOpen}`);

    const vaultFinal = await queryVault(client, vaultID);
    const locked = BigInt(vaultFinal.AssetsTotal ?? "0") - BigInt(vaultFinal.AssetsAvailable ?? "0");
    console.log(` Vault locked amount after test            : ${locked} drops (${dropsToXrp(locked.toString())} XRP)`);

    if (locked > 0n && r1 !== "tesSUCCESS" && r2 !== "tesSUCCESS") {
      console.log(" !! Vault assets PERMANENTLY LOCKED — no recovery path found");
    } else if (locked === 0n) {
      console.log(" Vault fully liquid — assets recovered");
    }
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
