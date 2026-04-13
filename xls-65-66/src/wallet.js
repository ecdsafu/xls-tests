import { Wallet } from "xrpl";

/**
 * Generates a new random wallet and funds it via the Devnet faucet.
 * xrpl.js fundWallet() calls the faucet automatically when connected to Devnet.
 *
 * @param {import("xrpl").Client} client - Connected XRPL client
 * @param {string} [label="wallet"] - Label for console output
 * @returns {{ wallet: Wallet, balance: string }}
 */
export async function createAndFundWallet(client, label = "wallet") {
  console.log(`\n[wallet] Generating and funding ${label} via Devnet faucet...`);

  const { wallet, balance } = await client.fundWallet();

  console.log(`[wallet] ${label} address : ${wallet.address}`);
  console.log(`[wallet] ${label} seed    : ${wallet.seed}`);
  console.log(`[wallet] ${label} balance : ${balance} XRP`);

  return { wallet, balance };
}

/**
 * Fetches the current XRP balance of an account.
 *
 * @param {import("xrpl").Client} client
 * @param {string} address
 * @returns {string} balance in XRP
 */
export async function getBalance(client, address) {
  const response = await client.request({
    command: "account_info",
    account: address,
    ledger_index: "validated",
  });

  // Balance is stored in drops (1 XRP = 1,000,000 drops)
  const drops = response.result.account_data.Balance;
  const xrp = (BigInt(drops) / 1_000_000n).toString();
  console.log(`[wallet] Balance of ${address}: ${xrp} XRP (${drops} drops)`);
  return xrp;
}
