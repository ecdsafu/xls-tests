/**
 * test_multiple_brokers.js
 *
 * Security test: can two LoanBrokers on the same vault collectively
 * lend more than the vault holds (over-lending)?
 *
 * Key question
 * ────────────
 * If the protocol tracks outstanding debt per-broker rather than
 * per-vault, two independent brokers could each lend up to AssetsTotal,
 * resulting in 2× over-commitment of vault assets.
 *
 * Scenario
 * ────────
 *   Alice creates ONE vault (1.0 XRP) and TWO LoanBrokers on it.
 *
 *   Broker 1: Bob  borrows 0.6 XRP  → AssetsAvailable = 0.4 XRP
 *   Broker 2: Carol tries to borrow 0.6 XRP  → requires 0.6 XRP liquid
 *
 *   Expected (safe): Carol's loan is REJECTED — only 0.4 XRP liquid
 *   Concern (unsafe): Carol's loan succeeds — brokers don't share a debt ledger
 *
 * Additional checks
 * ─────────────────
 *   - Can two LoanBrokers even be created on the same vault?
 *   - After one broker's loan is active, can a second broker still lend
 *     up to the remaining AssetsAvailable?
 *   - Does each broker have its own independent debt cap?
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

async function vaultSnapshot(client, vaultID, label) {
  const v = await queryVault(client, vaultID);
  const total = v.AssetsTotal     ?? "0";
  const avail = v.AssetsAvailable ?? "0";
  const locked = (BigInt(total) - BigInt(avail)).toString();
  console.log(`\n[snap] ${label}`);
  console.log(`[snap]   AssetsTotal     : ${dropsToXrp(total)} XRP  (${total} drops)`);
  console.log(`[snap]   AssetsAvailable : ${dropsToXrp(avail)} XRP  (${avail} drops)`);
  console.log(`[snap]   Locked          : ${dropsToXrp(locked)} XRP  (${locked} drops)`);
  return v;
}

/** Attempt a LoanSet and return the outcome without throwing. */
async function tryCreateLoan(client, borrower, brokerOwner, brokerID, principalXrp, label) {
  const { signLoanSetByCounterparty } = await import("xrpl");
  console.log(`\n[test] ${label}`);
  const tx = {
    TransactionType: "LoanSet",
    Account: borrower.address,
    LoanBrokerID: brokerID,
    PrincipalRequested: xrpToDrops(principalXrp),
    PaymentInterval: 60,
    PaymentTotal: 3,
    GracePeriod: 60,
  };
  try {
    const prepared     = await client.autofill(tx);
    const borrowerSig  = borrower.sign(prepared);
    const { tx_blob }  = signLoanSetByCounterparty(brokerOwner, borrowerSig.tx_blob);
    const result       = await client.submitAndWait(tx_blob);
    const outcome      = result.result.meta.TransactionResult;
    console.log(`[test]   result : ${outcome === "tesSUCCESS" ? "SUCCESS ✓" : "REJECTED — " + outcome}`);
    if (outcome === "tesSUCCESS") {
      const loanNode = result.result.meta.AffectedNodes
        .find((n) => n.CreatedNode?.LedgerEntryType === "Loan");
      const loanID = loanNode?.CreatedNode?.LedgerIndex;
      console.log(`[test]   Loan ID: ${loanID}`);
      return { outcome, loanID };
    }
    return { outcome };
  } catch (err) {
    console.log(`[test]   result : ERROR — ${err.message}`);
    return { outcome: "error" };
  }
}

// ── main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log("=".repeat(60));
  console.log(" Security Test: Multiple LoanBrokers on One Vault");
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
    const { wallet: dave  } = await createAndFundWallet(client, "dave");

    // ------------------------------------------------------------------ //
    // Step 1: vault with 1.0 XRP
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 1: vault + deposit ===");
    const vaultID = await createVault(client, alice);
    await depositToVault(client, alice, vaultID, "1.0");
    await vaultSnapshot(client, vaultID, "after deposit — 1.0 XRP, fully liquid");

    // ------------------------------------------------------------------ //
    // Step 2: create two LoanBrokers on the same vault
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 2: create two LoanBrokers on the same vault ===");

    console.log("\n[test] Creating Broker 1...");
    const broker1ID = await createLoanBroker(client, alice, vaultID);
    await depositCover(client, alice, broker1ID, "0.05");

    console.log("\n[test] Creating Broker 2...");
    let broker2ID = null;
    try {
      broker2ID = await createLoanBroker(client, alice, vaultID);
      await depositCover(client, alice, broker2ID, "0.05");
      console.log(`[test] Two brokers created on same vault ✓`);
      console.log(`[test]   Broker 1: ${broker1ID}`);
      console.log(`[test]   Broker 2: ${broker2ID}`);
    } catch (err) {
      console.log(`[test] Second LoanBroker creation failed: ${err.message}`);
      console.log(`[test] Protocol may only allow one broker per vault — stopping here.`);
    }

    if (!broker2ID) {
      console.log("\n[test] Cannot continue without two brokers.");
      return;
    }

    // ------------------------------------------------------------------ //
    // Step 3: Bob borrows 0.6 XRP via Broker 1
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 3: Bob borrows 0.6 XRP via Broker 1 ===");
    const { outcome: o1 } = await tryCreateLoan(
      client, bob, alice, broker1ID, "0.6",
      "Bob → 0.6 XRP via Broker 1 (expect SUCCESS)"
    );

    await vaultSnapshot(client, vaultID, "after Broker 1 loan — 0.4 XRP remaining");

    // ------------------------------------------------------------------ //
    // Step 4: Carol tries to borrow 0.6 XRP via Broker 2
    //   This would require 0.6 XRP but only 0.4 XRP is available.
    //   Expected: REJECTED (insufficient liquidity)
    //   Concern:  SUCCESS (brokers don't share a debt ledger)
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 4: Carol tries 0.6 XRP via Broker 2 ===");
    console.log("[test] Only 0.4 XRP liquid — this should be REJECTED");
    const { outcome: o2 } = await tryCreateLoan(
      client, carol, alice, broker2ID, "0.6",
      "Carol → 0.6 XRP via Broker 2 (expect REJECTED — over-lending)"
    );

    await vaultSnapshot(client, vaultID, "after Carol's attempt");

    // ------------------------------------------------------------------ //
    // Step 5: Carol tries 0.3 XRP via Broker 2 (within remaining liquidity)
    //   Expected: SUCCESS — brokers share the same AssetsAvailable pool
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 5: Carol tries 0.3 XRP via Broker 2 (within liquid) ===");
    console.log("[test] 0.3 XRP <= 0.4 XRP available — expect SUCCESS");
    const { outcome: o3 } = await tryCreateLoan(
      client, carol, alice, broker2ID, "0.3",
      "Carol → 0.3 XRP via Broker 2 (expect SUCCESS)"
    );

    await vaultSnapshot(client, vaultID, "after Carol's 0.3 XRP loan");

    // ------------------------------------------------------------------ //
    // Step 6: Dave tries 0.2 XRP via Broker 2
    //   After Bob 0.6 + Carol 0.3 = 0.9 XRP out, only 0.1 XRP liquid.
    //   Expected: REJECTED
    // ------------------------------------------------------------------ //
    console.log("\n=== Step 6: Dave tries 0.2 XRP via Broker 2 (expect REJECTED) ===");
    const { outcome: o4 } = await tryCreateLoan(
      client, dave, alice, broker2ID, "0.2",
      "Dave → 0.2 XRP via Broker 2 (expect REJECTED — only 0.1 XRP liquid)"
    );

    // ------------------------------------------------------------------ //
    // Summary
    // ------------------------------------------------------------------ //
    console.log("\n" + "=".repeat(60));
    console.log(" Results");
    console.log("=".repeat(60));
    console.log(` Two brokers on same vault          : YES`);
    console.log(` Bob 0.6 XRP via Broker 1           : ${o1}`);
    console.log(` Carol 0.6 XRP via Broker 2 (over)  : ${o2}  ${o2 === "tesSUCCESS" ? "!! OVER-LENDING" : "✓ blocked"}`);
    console.log(` Carol 0.3 XRP via Broker 2 (within): ${o3}`);
    console.log(` Dave 0.2 XRP via Broker 2 (over)   : ${o4}  ${o4 === "tesSUCCESS" ? "!! OVER-LENDING" : "✓ blocked"}`);

    if (o2 === "tesSUCCESS" || o4 === "tesSUCCESS") {
      console.log("\n !! VULNERABILITY: multiple brokers can collectively over-lend");
    } else {
      console.log("\n Multiple brokers correctly share AssetsAvailable — no over-lending possible ✓");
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
