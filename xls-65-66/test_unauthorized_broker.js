/**
 * test_unauthorized_broker.js
 *
 * Security test: can a non-owner create a LoanBroker pointing at someone
 * else's vault?
 *
 * If the ledger does NOT enforce vault ownership on LoanBrokerSet, an
 * attacker could:
 *   1. Create a LoanBroker on a victim's vault with themselves as broker owner
 *   2. Co-sign LoanSet transactions as the "counterparty"
 *   3. Direct vault liquidity to arbitrary borrowers without the vault
 *      owner's knowledge or consent
 *
 * Attacks tested
 * ──────────────
 *   Attack 1 — Bob creates a LoanBroker on Alice's vault
 *     Expected: REJECTED (tecNO_PERMISSION or similar)
 *
 *   Attack 2 — if attack 1 somehow succeeds, Bob attempts to deposit cover
 *     and create a loan through the unauthorised broker
 *     Expected: REJECTED at each step
 *
 *   Sanity check — Alice creates a legitimate LoanBroker on her own vault
 *     Expected: tesSUCCESS (confirms vault still works after attack attempts)
 */

import { xrpToDrops } from "xrpl";
import { createClient } from "./src/client.js";
import { createAndFundWallet } from "./src/wallet.js";
import { createVault, depositToVault } from "./src/vault.js";
import { signLoanSetByCounterparty } from "xrpl";

// ── helpers ────────────────────────────────────────────────────────────────

/**
 * Attempt any transaction and return the result code without throwing.
 * Logs the outcome clearly.
 */
async function tryTx(client, wallet, tx, label) {
  console.log(`\n[test] ${label}`);
  try {
    const prepared = await client.autofill(tx);
    const signed   = wallet.sign(prepared);
    const result   = await client.submitAndWait(signed.tx_blob);
    const outcome  = result.result.meta.TransactionResult;
    console.log(`[test]   result : ${outcome === "tesSUCCESS" ? "SUCCESS ✓" : "REJECTED — " + outcome}`);
    console.log(`[test]   hash   : ${result.result.hash}`);
    return { outcome, result };
  } catch (err) {
    console.log(`[test]   result : ERROR — ${err.message}`);
    return { outcome: "error", error: err.message };
  }
}

// ── main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log("=".repeat(60));
  console.log(" Security Test: Unauthorised LoanBroker Creation");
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

    // Alice creates and funds a vault
    const vaultID = await createVault(client, alice);
    await depositToVault(client, alice, vaultID, "1.0");
    console.log(`\n[test] Alice's vault : ${vaultID}`);
    console.log(`[test] Alice address  : ${alice.address}`);
    console.log(`[test] Bob address    : ${bob.address} (attacker)`);

    // ------------------------------------------------------------------ //
    // Attack 1: Bob attempts LoanBrokerSet on Alice's vault
    // ------------------------------------------------------------------ //
    console.log("\n=== Attack 1: Bob creates LoanBroker on Alice's vault ===");
    console.log("[test] Expected: REJECTED");

    const attack1 = await tryTx(client, bob, {
      TransactionType: "LoanBrokerSet",
      Account: bob.address,          // Bob is the submitter / proposed owner
      VaultID: vaultID,              // Alice's vault
      DebtMaximum: "0",
    }, "Bob → LoanBrokerSet on Alice's vault");

    let unauthorisedBrokerID = null;

    if (attack1.outcome === "tesSUCCESS") {
      // Extract broker ID if it somehow succeeded
      const brokerNode = attack1.result.result.meta.AffectedNodes
        .find((n) => n.CreatedNode?.LedgerEntryType === "LoanBroker");
      unauthorisedBrokerID = brokerNode?.CreatedNode?.LedgerIndex;

      console.log(`\n[test] !! CRITICAL: attack 1 SUCCEEDED — LoanBroker created without vault owner consent`);
      console.log(`[test]    Unauthorised LoanBroker ID: ${unauthorisedBrokerID}`);
    } else {
      console.log(`\n[test] Attack 1 blocked as expected.`);
    }

    // ------------------------------------------------------------------ //
    // Attack 2: if attack 1 succeeded, attempt cover deposit + loan
    // ------------------------------------------------------------------ //
    if (unauthorisedBrokerID) {
      console.log("\n=== Attack 2: Bob deposits cover into unauthorised broker ===");
      console.log("[test] Expected: REJECTED");

      await tryTx(client, bob, {
        TransactionType: "LoanBrokerCoverDeposit",
        Account: bob.address,
        LoanBrokerID: unauthorisedBrokerID,
        Amount: xrpToDrops("0.05"),
      }, "Bob → LoanBrokerCoverDeposit on unauthorised broker");

      console.log("\n=== Attack 2b: Bob attempts to create a loan through unauthorised broker ===");
      console.log("[test] Expected: REJECTED");

      const loanTx = {
        TransactionType: "LoanSet",
        Account: carol.address,
        LoanBrokerID: unauthorisedBrokerID,
        PrincipalRequested: xrpToDrops("0.5"),
        PaymentInterval: 60,
        PaymentTotal: 2,
      };
      try {
        const prepared    = await client.autofill(loanTx);
        const carolSigned = carol.sign(prepared);
        // Bob co-signs as the unauthorised broker owner
        const { tx_blob } = signLoanSetByCounterparty(bob, carolSigned.tx_blob);
        const result      = await client.submitAndWait(tx_blob);
        const outcome     = result.result.meta.TransactionResult;
        console.log(`\n[test] Attack 2b result : ${outcome === "tesSUCCESS" ? "!! CRITICAL — loan created from unauthorised broker" : "REJECTED — " + outcome}`);
      } catch (err) {
        console.log(`\n[test] Attack 2b result : ERROR — ${err.message}`);
      }
    }

    // ------------------------------------------------------------------ //
    // Sanity check: Alice can still create a legitimate LoanBroker
    // ------------------------------------------------------------------ //
    console.log("\n=== Sanity check: Alice creates legitimate LoanBroker ===");
    console.log("[test] Expected: SUCCESS");

    const sanity = await tryTx(client, alice, {
      TransactionType: "LoanBrokerSet",
      Account: alice.address,
      VaultID: vaultID,
      DebtMaximum: "0",
    }, "Alice → LoanBrokerSet on her own vault");

    // ------------------------------------------------------------------ //
    // Summary
    // ------------------------------------------------------------------ //
    console.log("\n" + "=".repeat(60));
    console.log(" Results");
    console.log("=".repeat(60));
    console.log(` Attack 1 (Bob LoanBrokerSet) : ${attack1.outcome}`);
    if (attack1.outcome === "tesSUCCESS") {
      console.log(" !! VULNERABILITY CONFIRMED: vault owner check not enforced");
    } else {
      console.log(` → Vault ownership enforced. Error code: ${attack1.outcome}`);
    }
    console.log(` Sanity check (Alice)         : ${sanity.outcome}`);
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
