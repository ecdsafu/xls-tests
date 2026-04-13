/**
 * test_debt_maximum.js
 *
 * Verifies that a non-zero DebtMaximum on a LoanBroker is enforced by the
 * ledger, preventing total outstanding principal from exceeding the cap.
 *
 * The existing codebase always sets DebtMaximum: "0" (uncapped). This test
 * confirms that the field is actually honoured before publishing code that
 * implies it can be used as a safety control.
 *
 * Scenario
 * ────────
 *   Vault: 1.0 XRP
 *   LoanBroker: DebtMaximum = 500,000 drops (0.5 XRP)
 *
 *   Loan 1 — Bob borrows 0.4 XRP
 *     Outstanding: 0.4 XRP  < 0.5 XRP cap  → expect SUCCESS
 *
 *   Loan 2 — Carol tries to borrow 0.2 XRP
 *     Outstanding would be: 0.6 XRP  > 0.5 XRP cap  → expect REJECTED
 *
 *   Loan 3 — Carol tries to borrow exactly 0.1 XRP
 *     Outstanding would be: 0.5 XRP  = 0.5 XRP cap  → expect SUCCESS (at limit)
 *
 *   Loan 4 — Dave tries to borrow 0.01 XRP
 *     Outstanding would be: 0.51 XRP > 0.5 XRP cap  → expect REJECTED (cap full)
 *
 * Also tests: DebtMaximum = 0 (uncapped) still allows lending up to AssetsAvailable.
 */

import { xrpToDrops, dropsToXrp } from "xrpl";
import { createClient } from "./src/client.js";
import { createAndFundWallet } from "./src/wallet.js";
import {
  createVault,
  depositToVault,
} from "./src/vault.js";
import { depositCover } from "./src/lending.js";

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
  console.log(`[snap]   AssetsTotal     : ${dropsToXrp(total)} XRP`);
  console.log(`[snap]   AssetsAvailable : ${dropsToXrp(avail)} XRP`);
  console.log(`[snap]   Locked          : ${dropsToXrp(locked)} XRP`);
  return v;
}

/**
 * Create a LoanBroker with an explicit DebtMaximum (in drops string).
 * "0" means uncapped.
 */
async function createLoanBrokerWithCap(client, ownerWallet, vaultID, debtMaxDrops) {
  console.log(`\n[lending] Creating LoanBroker  DebtMaximum=${debtMaxDrops} drops`);
  const tx = {
    TransactionType: "LoanBrokerSet",
    Account: ownerWallet.address,
    VaultID: vaultID,
    DebtMaximum: debtMaxDrops,
  };
  const prepared = await client.autofill(tx);
  const signed   = ownerWallet.sign(prepared);
  const result   = await client.submitAndWait(signed.tx_blob);
  const outcome  = result.result.meta.TransactionResult;
  console.log(`[lending] Result : ${outcome}`);
  if (outcome !== "tesSUCCESS") throw new Error(`LoanBrokerSet failed: ${outcome}`);
  const node = result.result.meta.AffectedNodes
    .find((n) => n.CreatedNode?.LedgerEntryType === "LoanBroker");
  const id = node?.CreatedNode?.LedgerIndex;
  console.log(`[lending] LoanBroker ID : ${id}`);
  return id;
}

/** Attempt a LoanSet; return outcome without throwing. */
async function tryLoan(client, borrower, brokerOwner, brokerID, principalXrp, label) {
  const { signLoanSetByCounterparty } = await import("xrpl");
  console.log(`\n[test] ${label}`);
  const tx = {
    TransactionType: "LoanSet",
    Account: borrower.address,
    LoanBrokerID: brokerID,
    PrincipalRequested: xrpToDrops(principalXrp),
    PaymentInterval: 60,
    PaymentTotal: 2,
    GracePeriod: 60,
  };
  try {
    const prepared    = await client.autofill(tx);
    const sigBorrower = borrower.sign(prepared);
    const { tx_blob } = signLoanSetByCounterparty(brokerOwner, sigBorrower.tx_blob);
    const result      = await client.submitAndWait(tx_blob);
    const outcome     = result.result.meta.TransactionResult;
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
  console.log(" Test: DebtMaximum Enforcement");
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
    const { wallet: eve   } = await createAndFundWallet(client, "eve");

    // ------------------------------------------------------------------ //
    // Part A — DebtMaximum = 500,000 drops (0.5 XRP cap)
    // ------------------------------------------------------------------ //
    console.log("\n══════════════════════════════════════════════════════════");
    console.log(" Part A: DebtMaximum = 500,000 drops (0.5 XRP cap)");
    console.log("══════════════════════════════════════════════════════════");

    const vaultA = await createVault(client, alice);
    await depositToVault(client, alice, vaultA, "1.0");
    await vaultSnapshot(client, vaultA, "after deposit");

    // DebtMaximum = 500,000 drops
    const brokerA = await createLoanBrokerWithCap(client, alice, vaultA, "500000");
    await depositCover(client, alice, brokerA, "0.05");

    // Loan 1: Bob borrows 0.4 XRP  (running total: 0.4 XRP < 0.5 XRP cap)
    const r1 = await tryLoan(client, bob, alice, brokerA, "0.4",
      "Loan 1: Bob 0.4 XRP  (total 0.4 — within 0.5 cap, expect SUCCESS)");

    await vaultSnapshot(client, vaultA, "after Loan 1");

    // Loan 2: Carol tries 0.2 XRP  (running total would be: 0.6 XRP > 0.5 XRP cap)
    const r2 = await tryLoan(client, carol, alice, brokerA, "0.2",
      "Loan 2: Carol 0.2 XRP  (total 0.6 — exceeds cap, expect REJECTED)");

    await vaultSnapshot(client, vaultA, "after Loan 2 attempt");

    // Loan 3: Carol tries exactly 0.1 XRP  (running total: 0.5 XRP = cap)
    const r3 = await tryLoan(client, carol, alice, brokerA, "0.1",
      "Loan 3: Carol 0.1 XRP  (total 0.5 — exactly at cap, expect SUCCESS)");

    await vaultSnapshot(client, vaultA, "after Loan 3");

    // Loan 4: Dave tries 0.01 XRP  (cap already full: 0.5 XRP outstanding)
    const r4 = await tryLoan(client, dave, alice, brokerA, "0.01",
      "Loan 4: Dave 0.01 XRP  (cap full, expect REJECTED)");

    await vaultSnapshot(client, vaultA, "after Loan 4 attempt");

    // ------------------------------------------------------------------ //
    // Part B — DebtMaximum = 0 (uncapped), confirm lending works normally
    // ------------------------------------------------------------------ //
    console.log("\n══════════════════════════════════════════════════════════");
    console.log(" Part B: DebtMaximum = 0 (uncapped) — baseline check");
    console.log("══════════════════════════════════════════════════════════");

    const vaultB = await createVault(client, alice);
    await depositToVault(client, alice, vaultB, "1.0");

    const brokerB = await createLoanBrokerWithCap(client, alice, vaultB, "0");
    await depositCover(client, alice, brokerB, "0.05");

    // Should be able to lend up to AssetsAvailable with no cap
    const r5 = await tryLoan(client, eve, alice, brokerB, "0.9",
      "Uncapped broker: Eve 0.9 XRP  (expect SUCCESS — only AssetsAvailable limits)");

    await vaultSnapshot(client, vaultB, "after uncapped loan");

    // ------------------------------------------------------------------ //
    // Summary
    // ------------------------------------------------------------------ //
    console.log("\n" + "=".repeat(60));
    console.log(" Results");
    console.log("=".repeat(60));
    console.log(" Part A — DebtMaximum = 500,000 drops (0.5 XRP cap)");
    console.log(`   Loan 1: Bob  0.4 XRP (total 0.4, within cap) : ${r1}`);
    console.log(`   Loan 2: Carol 0.2 XRP (total 0.6, over cap)  : ${r2}  ${r2 !== "tesSUCCESS" ? "✓ cap enforced" : "!! cap NOT enforced"}`);
    console.log(`   Loan 3: Carol 0.1 XRP (total 0.5, at cap)    : ${r3}`);
    console.log(`   Loan 4: Dave 0.01 XRP (cap full)             : ${r4}  ${r4 !== "tesSUCCESS" ? "✓ cap enforced" : "!! cap NOT enforced"}`);
    console.log(" Part B — DebtMaximum = 0 (uncapped)");
    console.log(`   Eve 0.9 XRP (no cap)                         : ${r5}`);

    const capEnforced = r2 !== "tesSUCCESS" && r4 !== "tesSUCCESS";
    console.log(`\n DebtMaximum enforced by ledger: ${capEnforced ? "YES ✓" : "NO — feature broken"}`);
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
