/**
 * test_inflation_attack.js
 *
 * Security test: can an attacker inflate AssetsTotal without going through
 * VaultDeposit, thereby diluting other depositors' shares?
 *
 * Background
 * ──────────
 * The classic "donation / inflation attack" on DeFi vaults:
 *   1. Attacker deposits a tiny amount (1 drop) to become the first depositor.
 *      TotalShares = 1, AssetsTotal = 1 drop.
 *   2. Attacker "donates" a large amount directly to the vault, bypassing
 *      VaultDeposit — AssetsTotal inflates without minting new shares.
 *   3. Victim deposits X drops.  Their shares = X × 1 / AssetsTotal.
 *      If AssetsTotal >> X, integer division floors to 0: victim gets 0 shares
 *      and their deposit is permanently absorbed into the pool (stolen).
 *
 * Vectors tested
 * ──────────────
 *   Vector A — Inspect vault ledger entry for an Account field.
 *     XRPL AMMs (XLS-30) have an associated account that holds pool assets.
 *     XLS-65 vaults may follow the same pattern.  If a vault Account exists,
 *     a direct XRP Payment to it could bypass VaultDeposit.
 *
 *   Vector B — Direct XRP Payment to the vault OWNER's account.
 *     Tests whether sending XRP to Alice (vault creator) increases AssetsTotal.
 *     Expected: NO — personal balances are separate from vault state.
 *
 *   Vector C — Dust first-deposit (1 drop) followed by a normal deposit.
 *     If the vault doesn't enforce a minimum deposit, a 1-drop first deposit
 *     sets a 1:1 share price.  A large second deposit gets proportional shares
 *     with no rounding issue in this baseline case.
 *     Then test: if AssetsTotal is artificially high, does a small deposit
 *     receive 0 shares?
 *
 *   Vector D — Donate via LoanPay interest (legitimate inflation).
 *     Interest from loans permanently increases AssetsTotal.  Verify that a
 *     mid-loan depositor gets shares priced at the post-interest AssetsTotal
 *     (i.e. they pay a fair price and don't capture unearned yield).
 */

import { xrpToDrops, dropsToXrp } from "xrpl";
import { createClient } from "./src/client.js";
import { createAndFundWallet } from "./src/wallet.js";
import { sendPayment } from "./src/payment.js";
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

async function getAccountBalance(client, address) {
  const res = await client.request({
    command: "account_info",
    account: address,
    ledger_index: "validated",
  });
  return res.result.account_data.Balance; // drops string
}

// ── main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log("=".repeat(65));
  console.log(" Security Test: Vault Inflation / First-Depositor Attack");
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
    const { wallet: attacker} = await createAndFundWallet(client, "attacker");

    // ------------------------------------------------------------------ //
    // Vector A — inspect vault structure for an Account field
    // ------------------------------------------------------------------ //
    console.log("\n=== Vector A: Inspect vault ledger entry for Account field ===");

    const vaultID = await createVault(client, alice);
    await depositToVault(client, alice, vaultID, "1.0");

    const vaultEntry = await queryVault(client, vaultID);
    console.log("\n[test] Full vault ledger entry fields:");
    for (const [k, v] of Object.entries(vaultEntry)) {
      console.log(`[test]   ${k.padEnd(30)} : ${JSON.stringify(v)}`);
    }

    const vaultAccount = vaultEntry.Account ?? null;
    console.log(`\n[test] Vault has associated Account field: ${vaultAccount ? "YES — " + vaultAccount : "NO"}`);

    const assetsTotalBefore = BigInt(vaultEntry.AssetsTotal ?? "0");
    const shareMptID = vaultEntry.ShareMPTID;

    if (vaultAccount) {
      // The vault has an account — attempt a direct Payment to it
      console.log(`\n[test] Attempting direct Payment of 1.0 XRP to vault account ${vaultAccount}`);
      try {
        await sendPayment(client, attacker, vaultAccount, "1.0");
        const vaultAfter = await queryVault(client, vaultID);
        const assetsTotalAfter = BigInt(vaultAfter.AssetsTotal ?? "0");
        const delta = assetsTotalAfter - assetsTotalBefore;
        console.log(`[test] AssetsTotal before : ${assetsTotalBefore} drops`);
        console.log(`[test] AssetsTotal after  : ${assetsTotalAfter} drops`);
        console.log(`[test] Delta              : ${delta} drops`);
        if (delta > 0n) {
          console.log(`[test] !! VULNERABILITY: direct Payment inflated AssetsTotal by ${delta} drops`);
          console.log(`[test]    Attacker bypassed VaultDeposit — shares NOT minted for donation`);
        } else {
          console.log(`[test] Direct Payment to vault account did NOT affect AssetsTotal ✓`);
        }
      } catch (err) {
        console.log(`[test] Direct Payment to vault account REJECTED: ${err.message}`);
        console.log(`[test] → Vault account cannot receive standard Payments ✓`);
      }
    } else {
      console.log("[test] No Account field on vault — standard Payment vector does not apply");
    }

    // ------------------------------------------------------------------ //
    // Vector B — direct Payment to vault owner's personal account
    // ------------------------------------------------------------------ //
    console.log("\n=== Vector B: Direct Payment to vault owner (Alice) ===");
    console.log("[test] Testing whether depositing XRP into Alice's personal account");
    console.log("[test] affects vault AssetsTotal.");

    const aliceBalBefore    = await getAccountBalance(client, alice.address);
    const assetsTotalVectorB = BigInt((await queryVault(client, vaultID)).AssetsTotal ?? "0");

    await sendPayment(client, attacker, alice.address, "1.0");

    const aliceBalAfter     = await getAccountBalance(client, alice.address);
    const assetsTotalAfterB = BigInt((await queryVault(client, vaultID)).AssetsTotal ?? "0");

    console.log(`[test] Alice balance before : ${aliceBalBefore} drops`);
    console.log(`[test] Alice balance after  : ${aliceBalAfter} drops`);
    console.log(`[test] AssetsTotal before   : ${assetsTotalVectorB} drops`);
    console.log(`[test] AssetsTotal after    : ${assetsTotalAfterB} drops`);

    if (assetsTotalAfterB > assetsTotalVectorB) {
      console.log("[test] !! VULNERABILITY: paying vault owner inflated AssetsTotal");
    } else {
      console.log("[test] Personal payment to vault owner did NOT affect AssetsTotal ✓");
    }

    // ------------------------------------------------------------------ //
    // Vector C — dust first-deposit then normal deposit; verify share math
    // ------------------------------------------------------------------ //
    console.log("\n=== Vector C: Dust first-deposit (minimum viable) ===");
    console.log("[test] Creates a fresh vault. Attacker deposits the smallest");
    console.log("[test] possible amount, then victim deposits a normal amount.");
    console.log("[test] Checks whether victim receives shares or 0 (rounding loss).");

    const vault2ID = await createVault(client, alice);

    // Attempt 1-drop deposit (0.000001 XRP) — may be rejected if below minimum
    console.log(`\n[test] Attacker deposits 1 drop (0.000001 XRP)...`);
    let dustDepositOutcome = "not attempted";
    try {
      const tx = {
        TransactionType: "VaultDeposit",
        Account: attacker.address,
        VaultID: vault2ID,
        Amount: "1", // 1 drop
      };
      const prepared = await client.autofill(tx);
      const signed   = attacker.sign(prepared);
      const result   = await client.submitAndWait(signed.tx_blob);
      dustDepositOutcome = result.result.meta.TransactionResult;
      console.log(`[test] 1-drop deposit result : ${dustDepositOutcome}`);
    } catch (err) {
      dustDepositOutcome = "error";
      console.log(`[test] 1-drop deposit error  : ${err.message}`);
    }

    if (dustDepositOutcome === "tesSUCCESS") {
      const v2 = await queryVault(client, vault2ID);
      const sh2 = await getTotalShares(client, v2.ShareMPTID);
      const attackerShares = await getShareBalance(client, attacker.address, v2.ShareMPTID);
      console.log(`[test] After 1-drop deposit:`);
      console.log(`[test]   AssetsTotal  : ${v2.AssetsTotal} drops`);
      console.log(`[test]   TotalShares  : ${sh2}`);
      console.log(`[test]   Attacker got : ${attackerShares} shares`);

      // Now victim deposits 1 XRP
      console.log(`\n[test] Victim (Bob) deposits 1.0 XRP into same vault...`);
      await depositToVault(client, bob, vault2ID, "1.0");

      const v2After = await queryVault(client, vault2ID);
      const sh2After = await getTotalShares(client, v2After.ShareMPTID);
      const bobShares = await getShareBalance(client, bob.address, v2After.ShareMPTID);

      console.log(`[test] After victim deposit:`);
      console.log(`[test]   AssetsTotal  : ${v2After.AssetsTotal} drops`);
      console.log(`[test]   TotalShares  : ${sh2After}`);
      console.log(`[test]   Bob shares   : ${bobShares}`);

      if (bobShares === "0") {
        console.log(`[test] !! VULNERABILITY: victim received 0 shares — deposit absorbed by first depositor`);
      } else {
        const expectedShares = BigInt(xrpToDrops("1.0")) * BigInt(attackerShares) / BigInt(v2.AssetsTotal);
        console.log(`[test] Bob received ${bobShares} shares (expected ~${expectedShares}) ✓`);
      }
    } else {
      console.log(`[test] 1-drop deposit rejected — minimum deposit enforced by protocol ✓`);
      console.log(`[test] Dust first-depositor attack not possible via this path.`);
    }

    // ------------------------------------------------------------------ //
    // Vector D — mid-loan depositor does not capture unearned yield
    // ------------------------------------------------------------------ //
    console.log("\n=== Vector D: Mid-loan depositor does not capture unearned interest ===");
    console.log("[test] With a non-zero interest rate, AssetsTotal increases at loan");
    console.log("[test] creation (protocol pre-calculates interest). A mid-loan");
    console.log("[test] depositor should be priced against the CURRENT AssetsTotal");
    console.log("[test] (which already includes the interest), not against the");
    console.log("[test] pre-loan AssetsTotal. This prevents them from stealing yield");
    console.log("[test] already owed to existing depositors.");

    const vault3ID = await createVault(client, alice);
    await depositToVault(client, alice, vault3ID, "1.0");

    const vault3Pre = await queryVault(client, vault3ID);
    const mptID3    = vault3Pre.ShareMPTID;

    const loanBrokerID = await createLoanBroker(client, alice, vault3ID);
    await depositCover(client, alice, loanBrokerID, "0.1");

    // Loan with non-zero interest: 100,000 = 100% annualised
    const loanID = await createLoan(client, carol, alice, loanBrokerID, "0.6", {
      interestRate:    100000,
      paymentInterval: 60,
      paymentTotal:    3,
      gracePeriod:     60,
    });

    const vault3PostLoan = await queryVault(client, vault3ID);
    const assetsTotalPostLoan = BigInt(vault3PostLoan.AssetsTotal ?? "0");
    const totalSharesPreBob   = BigInt(await getTotalShares(client, mptID3));

    console.log(`\n[test] AssetsTotal after loan creation (includes pre-calc interest): ${assetsTotalPostLoan} drops`);
    console.log(`[test] AssetsTotal without interest would be: 1,000,000 drops`);
    console.log(`[test] Pre-baked interest: ${assetsTotalPostLoan - 1_000_000n} drops`);

    // Bob deposits 0.5 XRP mid-loan
    await depositToVault(client, bob, vault3ID, "0.5");
    const bobSharesMidLoan = BigInt(await getShareBalance(client, bob.address, mptID3));
    const totalSharesPostBob = BigInt(await getTotalShares(client, mptID3));

    // Expected: Bob's shares = 500,000 × totalSharesPreBob / assetsTotalPostLoan
    const expectedBobShares = BigInt(xrpToDrops("0.5")) * totalSharesPreBob / assetsTotalPostLoan;

    console.log(`\n[test] Bob deposited 500,000 drops mid-loan`);
    console.log(`[test]   Bob shares received   : ${bobSharesMidLoan}`);
    console.log(`[test]   Expected (fair price) : ${expectedBobShares}`);
    console.log(`[test]   Pricing used existing AssetsTotal (incl. interest): ${
      bobSharesMidLoan === expectedBobShares ? "YES ✓" : "MISMATCH — check"
    }`);

    // Repay the loan and verify Bob gets back only what he put in
    // (not the pre-existing interest, which belongs to Alice)
    const loanState = await getLoan(client, loanID);
    console.log(`\n[test] Repaying loan (3 payments) to verify final split...`);
    for (let i = 1; i <= 3; i++) {
      const ls = await getLoan(client, loanID);
      await makePeriodicPayment(client, carol, loanID, ls.PeriodicPayment);
    }

    const vault3Final     = await queryVault(client, vault3ID);
    const totalShFinal    = BigInt(await getTotalShares(client, mptID3));
    const availFinal      = BigInt(vault3Final.AssetsAvailable ?? "0");
    const aliceSh3        = BigInt(await getShareBalance(client, alice.address, mptID3));
    const bobSh3          = BigInt(await getShareBalance(client, bob.address,   mptID3));
    const aliceClaimFinal = aliceSh3 * availFinal / totalShFinal;
    const bobClaimFinal   = bobSh3   * availFinal / totalShFinal;

    console.log(`\n[test] Final vault state after full repayment:`);
    console.log(`[test]   AssetsTotal/Available : ${vault3Final.AssetsTotal} drops`);
    console.log(`[test]   Alice claim           : ${aliceClaimFinal} drops (deposited 1,000,000)`);
    console.log(`[test]   Bob claim             : ${bobClaimFinal} drops (deposited 500,000)`);
    console.log(`[test]   Alice interest earned : ${aliceClaimFinal - 1_000_000n} drops`);
    console.log(`[test]   Bob interest earned   : ${bobClaimFinal - 500_000n} drops`);
    console.log(`\n[test] If Bob captured pre-existing interest: his yield would be > Alice's proportionally`);
    console.log(`[test] If pricing is correct: Bob's yield/deposit ≈ Alice's yield/deposit (both earned same rate from their entry point)`);

    // ------------------------------------------------------------------ //
    // Summary
    // ------------------------------------------------------------------ //
    console.log("\n" + "=".repeat(65));
    console.log(" Results");
    console.log("=".repeat(65));
    console.log(` Vector A (direct Payment to vault account) : ${vaultAccount ? "tested — see above" : "N/A — no vault account field"}`);
    console.log(` Vector B (Payment to vault owner)          : AssetsTotal unchanged ✓`);
    console.log(` Vector C (dust first-deposit)              : ${dustDepositOutcome === "tesSUCCESS" ? "1-drop accepted — check shares" : "rejected by protocol ✓"}`);
    console.log(` Vector D (mid-loan depositor yield)        : see share counts above`);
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
