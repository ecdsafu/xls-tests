import { xrpToDrops, dropsToXrp, signLoanSetByCounterparty } from "xrpl";

// Flag constants for LoanPay (from XLS-66 spec)
const TF_LOAN_FULL_PAYMENT = 0x00020000;

// Logs AssetsTotal / AssetsAvailable changes on any Vault node touched by a tx
function logVaultChanges(meta) {
  const vaultNode = meta.AffectedNodes?.find((n) => n.ModifiedNode?.LedgerEntryType === "Vault");
  if (!vaultNode) return;
  const prev = vaultNode.ModifiedNode.PreviousFields ?? {};
  const fin  = vaultNode.ModifiedNode.FinalFields ?? {};
  ["AssetsTotal", "AssetsAvailable"].forEach((k) => {
    if (prev[k] !== undefined) {
      console.log(`[lending]   ${k}: ${prev[k]} → ${fin[k]} drops`);
    }
  });
}

/**
 * Creates a LoanBroker ledger object (XLS-66).
 *
 * The LoanBroker acts as the intermediary between a Vault (source of
 * liquidity) and borrowers. It is created by the vault owner and references
 * the vault via VaultID.
 *
 * @param {import("xrpl").Client} client - Connected XRPL client
 * @param {import("xrpl").Wallet} ownerWallet - Account creating the broker (should be vault owner)
 * @param {string} vaultID - Vault that will fund loans
 * @returns {string} The LoanBrokerID (ledger object ID)
 */
export async function createLoanBroker(client, ownerWallet, vaultID) {
  console.log(`\n[lending] Creating LoanBroker`);
  console.log(`[lending]   Owner    : ${ownerWallet.address}`);
  console.log(`[lending]   Vault ID : ${vaultID}`);

  const tx = {
    TransactionType: "LoanBrokerSet",
    Account: ownerWallet.address,
    VaultID: vaultID,
    DebtMaximum: "0", // 0 = no cap on total outstanding debt
  };

  const prepared = await client.autofill(tx);
  const signed = ownerWallet.sign(prepared);
  const result = await client.submitAndWait(signed.tx_blob);

  const outcome = result.result.meta.TransactionResult;
  console.log(`[lending] Result         : ${outcome}`);
  console.log(`[lending] Hash           : ${result.result.hash}`);

  if (outcome !== "tesSUCCESS") {
    throw new Error(`LoanBrokerSet failed: ${outcome}`);
  }

  const brokerNode = result.result.meta.AffectedNodes
    .find((n) => n.CreatedNode?.LedgerEntryType === "LoanBroker");
  const loanBrokerID = brokerNode?.CreatedNode?.LedgerIndex;

  if (!loanBrokerID) {
    throw new Error("LoanBrokerSet succeeded but no LoanBroker node found in metadata");
  }

  console.log(`[lending] LoanBroker ID  : ${loanBrokerID}`);
  return loanBrokerID;
}

/**
 * Deposits first-loss cover capital into a LoanBroker (XLS-66).
 *
 * Cover capital absorbs losses before vault depositors are affected in the
 * event of borrower defaults.
 *
 * @param {import("xrpl").Client} client - Connected XRPL client
 * @param {import("xrpl").Wallet} wallet - Account depositing cover
 * @param {string} loanBrokerID - Target LoanBroker ledger object ID
 * @param {string} amountXrp - Cover amount in XRP (e.g. "10")
 * @returns {object} Validated transaction result
 */
export async function depositCover(client, wallet, loanBrokerID, amountXrp) {
  console.log(`\n[lending] Depositing ${amountXrp} XRP first-loss cover`);
  console.log(`[lending]   Account       : ${wallet.address}`);
  console.log(`[lending]   LoanBroker ID : ${loanBrokerID}`);

  const tx = {
    TransactionType: "LoanBrokerCoverDeposit",
    Account: wallet.address,
    LoanBrokerID: loanBrokerID,
    Amount: xrpToDrops(amountXrp),
  };

  const prepared = await client.autofill(tx);
  const signed = wallet.sign(prepared);
  const result = await client.submitAndWait(signed.tx_blob);

  const outcome = result.result.meta.TransactionResult;
  console.log(`[lending] Result : ${outcome}`);
  console.log(`[lending] Hash   : ${result.result.hash}`);

  if (outcome !== "tesSUCCESS") {
    throw new Error(`LoanBrokerCoverDeposit failed: ${outcome}`);
  }

  return result.result;
}

/**
 * Creates a Loan against a LoanBroker, transferring principal to the borrower (XLS-66).
 *
 * LoanSet requires two signatures: the borrower signs first (normal sign), then the
 * LoanBroker owner co-signs as counterparty via signLoanSetByCounterparty(). This
 * two-party approval prevents unauthorized draws from the backing vault.
 *
 * @param {import("xrpl").Client} client - Connected XRPL client
 * @param {import("xrpl").Wallet} borrowerWallet - Account taking the loan
 * @param {import("xrpl").Wallet} loanBrokerOwnerWallet - LoanBroker owner (counterparty approver)
 * @param {string} loanBrokerID - LoanBroker to borrow from
 * @param {string} principalXrp - Principal to borrow in XRP (e.g. "15")
 * @param {object} [opts] - Optional loan terms
 * @param {number} [opts.paymentInterval=60] - Seconds between payments (min 60)
 * @param {number} [opts.paymentTotal=3] - Number of scheduled payments
 * @param {number} [opts.interestRate=0] - Annualized rate in 1/10th basis points
 * @returns {string} The LoanID (ledger object ID)
 */
export async function createLoan(client, borrowerWallet, loanBrokerOwnerWallet, loanBrokerID, principalXrp, opts = {}) {
  const {
    paymentInterval = 60,
    paymentTotal = 3,
    interestRate = 0,
    gracePeriod,
  } = opts;

  console.log(`\n[lending] Creating loan`);
  console.log(`[lending]   Borrower      : ${borrowerWallet.address}`);
  console.log(`[lending]   Counterparty  : ${loanBrokerOwnerWallet.address}`);
  console.log(`[lending]   LoanBroker ID : ${loanBrokerID}`);
  console.log(`[lending]   Principal     : ${principalXrp} XRP`);
  console.log(`[lending]   Payments      : ${paymentTotal} × every ${paymentInterval}s`);

  const tx = {
    TransactionType: "LoanSet",
    Account: borrowerWallet.address,
    LoanBrokerID: loanBrokerID,
    PrincipalRequested: xrpToDrops(principalXrp),
    PaymentInterval: paymentInterval,
    PaymentTotal: paymentTotal,
    ...(interestRate > 0 && { InterestRate: interestRate }),
    ...(gracePeriod !== undefined && { GracePeriod: gracePeriod }),
  };

  // Step 1: borrower signs the transaction normally
  const prepared = await client.autofill(tx);
  const borrowerSigned = borrowerWallet.sign(prepared);

  // Step 2: LoanBroker owner co-signs as counterparty — adds CounterpartySignature field
  const { tx_blob } = signLoanSetByCounterparty(loanBrokerOwnerWallet, borrowerSigned.tx_blob);

  const result = await client.submitAndWait(tx_blob);

  const outcome = result.result.meta.TransactionResult;
  console.log(`[lending] Result  : ${outcome}`);
  console.log(`[lending] Hash    : ${result.result.hash}`);

  if (outcome !== "tesSUCCESS") {
    throw new Error(`LoanSet failed: ${outcome}`);
  }

  const loanNode = result.result.meta.AffectedNodes
    .find((n) => n.CreatedNode?.LedgerEntryType === "Loan");
  const loanID = loanNode?.CreatedNode?.LedgerIndex;

  if (!loanID) {
    throw new Error("LoanSet succeeded but no Loan node found in metadata");
  }

  console.log(`[lending] Loan ID : ${loanID}`);
  return loanID;
}

/**
 * Queries the current state of a Loan ledger object.
 *
 * @param {import("xrpl").Client} client - Connected XRPL client
 * @param {string} loanID - Loan ledger object ID
 * @returns {object} The Loan ledger entry
 */
export async function getLoan(client, loanID) {
  const response = await client.request({
    command: "ledger_entry",
    index: loanID,
    ledger_index: "validated",
  });

  const loan = response.result.node;

  // When InterestRate > 0 the ledger stores PeriodicPayment as a float
  // (e.g. "200000.761...") because interest is calculated via amortisation.
  // dropsToXrp rejects fractional drops, so we ceil to the nearest whole drop
  // for display only — the raw loan fields are still returned unmodified.
  const ceilDropsToXrp = (v) => dropsToXrp(BigInt(Math.ceil(Number(v ?? "0"))).toString());

  console.log(`[lending] PrincipalOutstanding  : ${ceilDropsToXrp(loan.PrincipalOutstanding)} XRP`);
  console.log(`[lending] TotalValueOutstanding : ${ceilDropsToXrp(loan.TotalValueOutstanding)} XRP  (raw: ${loan.TotalValueOutstanding})`);
  console.log(`[lending] PeriodicPayment       : ${ceilDropsToXrp(loan.PeriodicPayment)} XRP  (raw: ${loan.PeriodicPayment})`);
  console.log(`[lending] PaymentRemaining      : ${loan.PaymentRemaining}`);

  return loan;
}

/**
 * Makes a single scheduled periodic payment on a loan (XLS-66).
 *
 * Should be called after NextPaymentDueDate has passed (i.e. ≥ PaymentInterval
 * seconds after loan creation).  Pays exactly one PeriodicPayment instalment;
 * the interest portion flows to the vault permanently, increasing AssetsTotal.
 *
 * ⚠  Timing note: NextPaymentDueDate is compared against the XRPL ledger close
 * time, not the wall clock.  Ledger close times can drift a few seconds from
 * real time due to validator consensus.  Submit payments at least 5–10 seconds
 * before the due date to avoid a borderline submission landing in a ledger whose
 * agreed close time is past the deadline (which returns tecEXPIRED).
 *
 * ⚠  Late payments: this function does not set TF_LOAN_LATE_PAYMENT.  If called
 * after the grace period has expired it will fail with tecEXPIRED.  Check
 * NextPaymentDueDate + GracePeriod against current ledger time and set the flag
 * manually when the payment is overdue.
 *
 * @param {import("xrpl").Client} client - Connected XRPL client
 * @param {import("xrpl").Wallet} borrowerWallet - Loan borrower
 * @param {string} loanID - Loan ledger object ID
 * @param {string} periodicPaymentDrops - PeriodicPayment value from getLoan (may be float)
 * @returns {object} Validated transaction result
 */
// tfLoanLatePayment: used when paying after NextPaymentDueDate but within GracePeriod
const TF_LOAN_LATE_PAYMENT = 0x00040000;

export async function makePeriodicPayment(client, borrowerWallet, loanID, periodicPaymentDrops) {
  const drops = BigInt(Math.ceil(Number(periodicPaymentDrops))).toString();
  console.log(`\n[lending] Making periodic payment (${dropsToXrp(drops)} XRP)`);
  console.log(`[lending]   Borrower : ${borrowerWallet.address}`);
  console.log(`[lending]   Loan ID  : ${loanID}`);

  // Payment is submitted 65 s after loan creation (past the 60-s due date).
  // GracePeriod on the loan keeps the window open.  No special flag needed
  // for a payment within the grace window.
  const tx = {
    TransactionType: "LoanPay",
    Account: borrowerWallet.address,
    LoanID: loanID,
    Amount: drops,
  };

  const prepared = await client.autofill(tx);
  const signed = borrowerWallet.sign(prepared);
  const result = await client.submitAndWait(signed.tx_blob);

  const outcome = result.result.meta.TransactionResult;
  console.log(`[lending] Result : ${outcome}`);
  console.log(`[lending] Hash   : ${result.result.hash}`);

  if (outcome !== "tesSUCCESS") {
    throw new Error(`LoanPay (periodic) failed: ${outcome}`);
  }

  console.log(`[lending] Vault state changes from this payment:`);
  logVaultChanges(result.result.meta);

  return result.result;
}

/**
 * Repays a loan in full, closing it out immediately (XLS-66).
 *
 * When PaymentRemaining > 1 this is an early payoff: TF_LOAN_FULL_PAYMENT is
 * used so the entire outstanding balance is settled in one transaction.
 *
 * When PaymentRemaining === 1 there is nothing to accelerate — the single
 * remaining instalment IS the scheduled final payment and the ledger rejects
 * TF_LOAN_FULL_PAYMENT with tecKILLED. A plain periodic LoanPay is sent
 * instead, which closes the loan identically.
 *
 * @param {import("xrpl").Client} client - Connected XRPL client
 * @param {import("xrpl").Wallet} borrowerWallet - Loan borrower
 * @param {string} loanID - Loan ledger object ID
 * @param {string} totalOutstandingDrops - TotalValueOutstanding from getLoan (in drops)
 * @returns {object} Validated transaction result
 */
export async function repayLoanInFull(client, borrowerWallet, loanID, totalOutstandingDrops) {
  // Ceil to the nearest whole drop — the ledger may return TotalValueOutstanding
  // as a float string when interest is involved (amortised calculation).
  const drops = BigInt(Math.ceil(Number(totalOutstandingDrops))).toString();
  const amountXrp = dropsToXrp(drops);
  console.log(`\n[lending] Repaying loan in full (${amountXrp} XRP)`);
  console.log(`[lending]   Borrower : ${borrowerWallet.address}`);
  console.log(`[lending]   Loan ID  : ${loanID}`);

  // TF_LOAN_FULL_PAYMENT is only valid when paying off early (PaymentRemaining > 1).
  // On the final instalment it must be omitted — the ledger returns tecKILLED otherwise.
  const loan = await getLoan(client, loanID);
  const isLastPayment = Number(loan.PaymentRemaining) === 1;

  const tx = {
    TransactionType: "LoanPay",
    Account: borrowerWallet.address,
    LoanID: loanID,
    Amount: drops,
    ...(isLastPayment ? {} : { Flags: TF_LOAN_FULL_PAYMENT }),
  };

  console.log(`[lending]   PaymentRemaining : ${loan.PaymentRemaining} — using ${isLastPayment ? "periodic (final instalment)" : "TF_LOAN_FULL_PAYMENT (early payoff)"} flag`);

  const prepared = await client.autofill(tx);
  const signed = borrowerWallet.sign(prepared);
  const result = await client.submitAndWait(signed.tx_blob);

  const outcome = result.result.meta.TransactionResult;
  console.log(`[lending] Result : ${outcome}`);
  console.log(`[lending] Hash   : ${result.result.hash}`);

  if (outcome !== "tesSUCCESS") {
    throw new Error(`LoanPay (full repayment) failed: ${outcome}`);
  }

  console.log(`[lending] Vault state changes from this repayment:`);
  logVaultChanges(result.result.meta);

  return result.result;
}
