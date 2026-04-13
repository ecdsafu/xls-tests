/**
 * test_dust_deposit.js
 *
 * Tests integer-rounding behaviour on very small deposits.
 *
 * Background
 * ──────────
 * Share issuance uses integer (floor) division:
 *   shares = deposit × TotalShares / AssetsTotal
 *
 * When AssetsTotal >> deposit, the result floors to 0 — the depositor
 * receives no shares and their XRP is absorbed into the pool (a loss).
 *
 * The inflation attack test (Vector C) confirmed that a 1-drop FIRST
 * deposit works correctly (1:1 ratio). This test covers the complementary
 * case: a tiny deposit made AFTER the vault has grown, where the share
 * price is much higher than 1 drop/share.
 *
 * Scenarios
 * ─────────
 *   Scenario A — Dust deposit at vault inception (already tested in
 *     test_inflation_attack.js Vector C, included here for completeness)
 *     1-drop deposit → TotalShares=1; ratio is 1:1; no rounding loss.
 *
 *   Scenario B — Dust deposit after vault grows via interest
 *     Alice deposits 1.0 XRP. A high-interest loan accrues yield, raising
 *     AssetsTotal above 1,000,000 drops while TotalShares stays at 1,000,000.
 *     Share price > 1 drop/share. A very small deposit may floor to 0 shares.
 *     Tests the threshold: what is the minimum deposit that yields ≥ 1 share?
 *
 *   Scenario C — Protocol minimum deposit
 *     Attempts a 1-drop deposit on a vault with AssetsTotal = 1,000,000.
 *     Expected: 1 share (1 × 1,000,000 / 1,000,000 = 1, no rounding).
 *     Then attempts 0-drop deposit — expected rejection (temBAD_AMOUNT).
 *
 *   Scenario D — Deposit that floors to 0 shares
 *     After interest accrual makes AssetsTotal = 1,000,003 and
 *     TotalShares = 1,000,000, a 1-drop deposit:
 *       shares = 1 × 1,000,000 / 1,000,003 = 0  (integer floor)
 *     Tests whether the ledger rejects 0-share deposits or silently accepts
 *     them (which would be a loss of depositor funds).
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

/** Attempt a VaultDeposit of an exact drops amount; return outcome + shares received. */
async function tryDeposit(client, wallet, vaultID, shareMptID, drops, label) {
  console.log(`\n[test] ${label}`);
  console.log(`[test]   amount : ${drops} drops`);
  const sharesBefore = BigInt(await getShareBalance(client, wallet.address, shareMptID));
  try {
    const tx = {
      TransactionType: "VaultDeposit",
      Account: wallet.address,
      VaultID: vaultID,
      Amount: drops.toString(),
    };
    const prepared = await client.autofill(tx);
    const signed   = wallet.sign(prepared);
    const result   = await client.submitAndWait(signed.tx_blob);
    const outcome  = result.result.meta.TransactionResult;
    const sharesAfter = BigInt(await getShareBalance(client, wallet.address, shareMptID));
    const received = sharesAfter - sharesBefore;
    console.log(`[test]   result         : ${outcome === "tesSUCCESS" ? "SUCCESS" : "REJECTED — " + outcome}`);
    if (outcome === "tesSUCCESS") {
      console.log(`[test]   shares received : ${received}`);
      if (received === 0n) {
        console.log(`[test]   !! 0 shares issued — depositor lost ${drops} drops`);
      }
    }
    return { outcome, sharesReceived: received };
  } catch (err) {
    console.log(`[test]   result : ERROR — ${err.message}`);
    return { outcome: "error", sharesReceived: 0n };
  }
}

// ── main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log("=".repeat(65));
  console.log(" Test: Dust Deposit / Share Issuance Rounding");
  console.log("=".repeat(65));

  const client = await createClient();

  try {
    // ------------------------------------------------------------------ //
    // Setup
    // ------------------------------------------------------------------ //
    console.log("\n--- Setup ---");
    const { wallet: alice   } = await createAndFundWallet(client, "alice");
    const { wallet: bob     } = await createAndFundWallet(client, "bob");
    const { wallet: carol   } = await createAndFundWallet(client, "carol");
    const { wallet: dustUser} = await createAndFundWallet(client, "dustUser");

    // ------------------------------------------------------------------ //
    // Scenario A — 1-drop first deposit (reference, already in inflation test)
    // ------------------------------------------------------------------ //
    console.log("\n=== Scenario A: 1-drop first deposit ===");
    const vaultA   = await createVault(client, alice);
    const vaultAInit = await queryVault(client, vaultA);
    const mptA     = vaultAInit.ShareMPTID;

    const { outcome: oA, sharesReceived: sA } = await tryDeposit(
      client, dustUser, vaultA, mptA, 1n,
      "1-drop deposit on empty vault"
    );
    const vA = await queryVault(client, vaultA);
    console.log(`[test]   AssetsTotal after: ${vA.AssetsTotal} drops  TotalShares: ${await getTotalShares(client, mptA)}`);
    console.log(`[test]   Expected: 1 share (1×1/1=1) — received: ${sA}  ${sA === 1n ? "✓" : "MISMATCH"}`);

    // ------------------------------------------------------------------ //
    // Scenario B — Dust deposit after interest accrual raises share price
    // ------------------------------------------------------------------ //
    console.log("\n=== Scenario B: dust deposit after interest raises share price ===");

    const vaultB = await createVault(client, alice);
    await depositToVault(client, alice, vaultB, "1.0");
    const vaultBInit = await queryVault(client, vaultB);
    const mptB       = vaultBInit.ShareMPTID;

    // Create an interest-bearing loan to inflate AssetsTotal
    const brokerB = await createLoanBroker(client, alice, vaultB);
    await depositCover(client, alice, brokerB, "0.1");
    const loanB = await createLoan(client, carol, alice, brokerB, "0.6", {
      interestRate:    100000,  // 100% annualised — maximises interest baked in
      paymentInterval: 60,
      paymentTotal:    3,
      gracePeriod:     60,
    });

    const vB = await queryVault(client, vaultB);
    const assetsTotalB  = BigInt(vB.AssetsTotal ?? "0");
    const totalSharesB  = BigInt(await getTotalShares(client, mptB));
    console.log(`\n[test] Post-loan vault state:`);
    console.log(`[test]   AssetsTotal : ${assetsTotalB} drops`);
    console.log(`[test]   TotalShares : ${totalSharesB}`);
    console.log(`[test]   Share price : ${assetsTotalB} drops / ${totalSharesB} shares = ${Number(assetsTotalB) / Number(totalSharesB)} drops/share`);

    // Calculate the minimum deposit that yields exactly 1 share:
    //   min_deposit = ceil(AssetsTotal / TotalShares)
    const minDepositForOneShare = assetsTotalB / totalSharesB + (assetsTotalB % totalSharesB > 0n ? 1n : 0n);
    const zeroShareDeposit      = minDepositForOneShare - 1n;  // one drop below threshold

    console.log(`\n[test] Minimum deposit for 1 share : ${minDepositForOneShare} drops`);
    console.log(`[test] Zero-share threshold deposit : ${zeroShareDeposit} drops`);

    // Test: deposit exactly at zero-share threshold (floors to 0 shares)
    if (zeroShareDeposit > 0n) {
      const { outcome: oBz, sharesReceived: sBz } = await tryDeposit(
        client, dustUser, vaultB, mptB, zeroShareDeposit,
        `Deposit at zero-share threshold (${zeroShareDeposit} drops, expect 0 shares or rejection)`
      );
      if (oBz === "tesSUCCESS" && sBz === 0n) {
        console.log(`[test]   !! FUNDS LOST: deposit succeeded but 0 shares issued`);
      } else if (oBz !== "tesSUCCESS") {
        console.log(`[test]   Protocol rejected 0-share deposit ✓ (${oBz})`);
      }
    } else {
      console.log(`[test]   Share price is 1:1 — no zero-share threshold exists at this interest level`);
    }

    // Test: deposit at minimum threshold (yields exactly 1 share)
    const { outcome: oBm, sharesReceived: sBm } = await tryDeposit(
      client, bob, vaultB, mptB, minDepositForOneShare,
      `Deposit at minimum-for-1-share threshold (${minDepositForOneShare} drops, expect 1 share)`
    );
    if (oBm === "tesSUCCESS") {
      console.log(`[test]   ${sBm === 1n ? "✓ exactly 1 share received" : `received ${sBm} shares`}`);
    }

    // ------------------------------------------------------------------ //
    // Scenario C — 0-drop deposit (should be rejected)
    // ------------------------------------------------------------------ //
    console.log("\n=== Scenario C: 0-drop deposit (expect rejection) ===");
    const vaultC = await createVault(client, alice);
    await depositToVault(client, alice, vaultC, "1.0");
    const mptC = (await queryVault(client, vaultC)).ShareMPTID;
    const { outcome: oC } = await tryDeposit(
      client, dustUser, vaultC, mptC, 0n,
      "0-drop deposit (expect temBAD_AMOUNT or similar)"
    );

    // ------------------------------------------------------------------ //
    // Scenario D — Withdraw 1 drop (minimum withdrawal rounding)
    // ------------------------------------------------------------------ //
    console.log("\n=== Scenario D: 1-drop withdrawal rounding ===");
    console.log("[test] Checking whether the ledger accepts a 1-drop VaultWithdraw");
    console.log("[test] and how many shares it burns.");
    const vaultD = await createVault(client, alice);
    await depositToVault(client, alice, vaultD, "1.0");
    const mptD = (await queryVault(client, vaultD)).ShareMPTID;
    const aliceSharesD = BigInt(await getShareBalance(client, alice.address, mptD));
    const totalSharesD = BigInt(await getTotalShares(client, mptD));
    const assetsTotalD = BigInt((await queryVault(client, vaultD)).AssetsTotal ?? "0");

    // Expected shares burned for 1 drop = 1 × totalSharesD / assetsTotalD
    const expectedBurn = 1n * totalSharesD / assetsTotalD;
    console.log(`\n[test]   AssetsTotal : ${assetsTotalD} drops`);
    console.log(`[test]   TotalShares : ${totalSharesD}`);
    console.log(`[test]   Expected shares burned for 1-drop withdrawal: ${expectedBurn}`);

    try {
      const tx = {
        TransactionType: "VaultWithdraw",
        Account: alice.address,
        VaultID: vaultD,
        Amount: "1",
      };
      const prepared = await client.autofill(tx);
      const signed   = alice.sign(prepared);
      const result   = await client.submitAndWait(signed.tx_blob);
      const outcome  = result.result.meta.TransactionResult;
      const aliceSharesAfterD = BigInt(await getShareBalance(client, alice.address, mptD));
      const burned = aliceSharesD - aliceSharesAfterD;
      console.log(`[test]   Withdraw result  : ${outcome}`);
      if (outcome === "tesSUCCESS") {
        console.log(`[test]   Shares burned    : ${burned}  (expected ${expectedBurn})`);
      }
    } catch (err) {
      console.log(`[test]   1-drop withdrawal: ${err.message}`);
    }

    // ------------------------------------------------------------------ //
    // Summary
    // ------------------------------------------------------------------ //
    console.log("\n" + "=".repeat(65));
    console.log(" Results");
    console.log("=".repeat(65));
    console.log(` Scenario A (1-drop first deposit)         : ${oA}  shares=${sA}`);
    console.log(` Scenario B (min deposit for 1 share)      : ${oBm}  shares=${sBm}`);
    console.log(` Scenario C (0-drop deposit)               : ${oC}`);
    console.log("=".repeat(65));

  } finally {
    await client.disconnect();
    console.log("\n[client] Disconnected.");
  }
}

main().catch((err) => {
  console.error("\n[fatal]", err.message ?? err);
  process.exit(1);
});
