import { xrpToDrops, dropsToXrp } from "xrpl";

/**
 * Creates a single-asset XRP vault (XLS-65).
 *
 * The vault issues MPT share tokens to depositors proportional to their
 * contribution. Shares appreciate as the vault's assets grow.
 *
 * @param {import("xrpl").Client} client - Connected XRPL client
 * @param {import("xrpl").Wallet} ownerWallet - Account that will own the vault
 * @returns {string} The VaultID (ledger object ID) of the created vault
 */
export async function createVault(client, ownerWallet) {
  console.log(`\n[vault] Creating XRP single-asset vault`);
  console.log(`[vault]   Owner : ${ownerWallet.address}`);

  const tx = {
    TransactionType: "VaultCreate",
    Account: ownerWallet.address,
    Asset: { currency: "XRP" },
    WithdrawalPolicy: 1, // FirstComeFirstServe
  };

  const prepared = await client.autofill(tx);
  const signed = ownerWallet.sign(prepared);
  const result = await client.submitAndWait(signed.tx_blob);

  const outcome = result.result.meta.TransactionResult;
  console.log(`[vault] Result   : ${outcome}`);
  console.log(`[vault] Hash     : ${result.result.hash}`);

  if (outcome !== "tesSUCCESS") {
    throw new Error(`VaultCreate failed: ${outcome}`);
  }

  const vaultNode = result.result.meta.AffectedNodes
    .find((n) => n.CreatedNode?.LedgerEntryType === "Vault");
  const vaultID = vaultNode?.CreatedNode?.LedgerIndex;

  if (!vaultID) {
    throw new Error("VaultCreate succeeded but no Vault node found in metadata");
  }

  console.log(`[vault] Vault ID : ${vaultID}`);
  return vaultID;
}

/**
 * Deposits XRP into a vault in exchange for vault share tokens (XLS-65).
 *
 * @param {import("xrpl").Client} client - Connected XRPL client
 * @param {import("xrpl").Wallet} wallet - Depositing account
 * @param {string} vaultID - Target vault ledger object ID
 * @param {string} amountXrp - Amount to deposit in XRP (e.g. "100")
 * @returns {object} Validated transaction result
 */
export async function depositToVault(client, wallet, vaultID, amountXrp) {
  console.log(`\n[vault] Depositing ${amountXrp} XRP`);
  console.log(`[vault]   Depositor : ${wallet.address}`);
  console.log(`[vault]   Vault ID  : ${vaultID}`);

  const tx = {
    TransactionType: "VaultDeposit",
    Account: wallet.address,
    VaultID: vaultID,
    Amount: xrpToDrops(amountXrp),
  };

  const prepared = await client.autofill(tx);
  const signed = wallet.sign(prepared);
  const result = await client.submitAndWait(signed.tx_blob);

  const outcome = result.result.meta.TransactionResult;
  console.log(`[vault] Result : ${outcome}`);
  console.log(`[vault] Hash   : ${result.result.hash}`);

  if (outcome !== "tesSUCCESS") {
    throw new Error(`VaultDeposit failed: ${outcome}`);
  }

  return result.result;
}

/**
 * Withdraws XRP from a vault by burning vault share tokens (XLS-65).
 *
 * @param {import("xrpl").Client} client - Connected XRPL client
 * @param {import("xrpl").Wallet} wallet - Withdrawing account (must hold shares)
 * @param {string} vaultID - Target vault ledger object ID
 * @param {string} amountXrp - Amount to withdraw in XRP (e.g. "25")
 * @returns {object} Validated transaction result
 */
export async function withdrawFromVault(client, wallet, vaultID, amountXrp) {
  console.log(`\n[vault] Withdrawing ${amountXrp} XRP`);
  console.log(`[vault]   Account  : ${wallet.address}`);
  console.log(`[vault]   Vault ID : ${vaultID}`);

  const tx = {
    TransactionType: "VaultWithdraw",
    Account: wallet.address,
    VaultID: vaultID,
    Amount: xrpToDrops(amountXrp),
  };

  const prepared = await client.autofill(tx);
  const signed = wallet.sign(prepared);
  const result = await client.submitAndWait(signed.tx_blob);

  const outcome = result.result.meta.TransactionResult;
  console.log(`[vault] Result : ${outcome}`);
  console.log(`[vault] Hash   : ${result.result.hash}`);

  if (outcome !== "tesSUCCESS") {
    throw new Error(`VaultWithdraw failed: ${outcome}`);
  }

  return result.result;
}

/**
 * Queries the current state of a vault ledger object.
 *
 * @param {import("xrpl").Client} client - Connected XRPL client
 * @param {string} vaultID - Vault ledger object ID
 * @returns {object} The Vault ledger entry
 */
export async function getVault(client, vaultID) {
  const response = await client.request({
    command: "ledger_entry",
    index: vaultID,
    ledger_index: "validated",
  });

  const vault = response.result.node;
  const total = vault.AssetsTotal ?? "0";
  const available = vault.AssetsAvailable ?? "0";

  console.log(`[vault] AssetsTotal     : ${dropsToXrp(total)} XRP (${total} drops)`);
  console.log(`[vault] AssetsAvailable : ${dropsToXrp(available)} XRP (${available} drops)`);
  console.log(`[vault] ShareMPTID      : ${vault.ShareMPTID}`);

  return vault;
}

/**
 * Returns the share (MPT) balance for an account in a specific vault.
 *
 * @param {import("xrpl").Client} client - Connected XRPL client
 * @param {string} accountAddress - Account to check
 * @param {string} shareMptID - Vault's ShareMPTID
 * @returns {string} Share balance as a drops-equivalent integer string, or "0"
 */
export async function getShareBalance(client, accountAddress, shareMptID) {
  try {
    const response = await client.request({
      command: "ledger_entry",
      mptoken: { mpt_issuance_id: shareMptID, account: accountAddress },
      ledger_index: "validated",
    });
    return response.result.node.MPTAmount ?? "0";
  } catch (e) {
    if (e.data?.error === "entryNotFound") return "0";
    throw e;
  }
}

/**
 * Returns the total outstanding share supply for a vault.
 *
 * @param {import("xrpl").Client} client - Connected XRPL client
 * @param {string} shareMptID - Vault's ShareMPTID
 * @returns {string} Total outstanding shares as an integer string
 */
export async function getTotalShares(client, shareMptID) {
  const response = await client.request({
    command: "ledger_entry",
    mpt_issuance: shareMptID,
    ledger_index: "validated",
  });
  return response.result.node.OutstandingAmount ?? "0";
}

/**
 * Withdraws an account's full proportional share of vault assets (XLS-65).
 *
 * Queries fresh vault + share state, computes asset value using integer
 * arithmetic (BigInt) to avoid floating-point drift, then calls VaultWithdraw.
 *
 * @param {import("xrpl").Client} client - Connected XRPL client
 * @param {import("xrpl").Wallet} wallet - Account withdrawing
 * @param {string} vaultID - Vault ledger object ID
 * @param {string} shareMptID - Vault's ShareMPTID
 * @param {string} depositedXrp - Original deposit amount (for comparison log only)
 * @returns {object|undefined} Validated transaction result, or undefined if no shares
 */
export async function withdrawByShares(client, wallet, vaultID, shareMptID, depositedXrp) {
  const vault = await getVault(client, vaultID);

  const myShares = BigInt(await getShareBalance(client, wallet.address, shareMptID));
  const totalShares = BigInt(await getTotalShares(client, shareMptID));

  if (myShares === 0n) {
    console.log(`[vault] ${wallet.address.slice(0, 8)}... has no shares to withdraw`);
    return;
  }

  // Integer division: proportional assets, truncated to whole drops
  const assetsAvailable = BigInt(vault.AssetsAvailable ?? vault.AssetsTotal ?? "0");
  const withdrawDrops = (myShares * assetsAvailable / totalShares).toString();
  const withdrawXrp = dropsToXrp(withdrawDrops);

  const depositedDrops = xrpToDrops(depositedXrp);
  const gainDrops = BigInt(withdrawDrops) - BigInt(depositedDrops);

  console.log(`[vault] ${wallet.address.slice(0, 8)}...`);
  console.log(`[vault]   shares   : ${myShares} / ${totalShares}`);
  console.log(`[vault]   withdraw : ${withdrawXrp} XRP (${withdrawDrops} drops)`);
  console.log(`[vault]   deposited: ${depositedXrp} XRP (${depositedDrops} drops)`);
  console.log(`[vault]   gain     : ${gainDrops} drops${gainDrops > 0n ? " ✓ appreciation" : ""}`);

  return withdrawFromVault(client, wallet, vaultID, withdrawXrp);
}
