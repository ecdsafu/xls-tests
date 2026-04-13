# XRPL XLS-65 / XLS-66 Test Suite

A test suite and security audit for the XRPL **XLS-65** (Single-Asset Vault) and **XLS-66** (Lending Protocol) amendments, running against the XRPL devnet.

## What this repo does

This repo explores and stress-tests the new vault and lending primitives being added to the XRP Ledger. It covers:

- Correct operation of vault deposits, withdrawals, and share accounting
- Loan lifecycle: creation (two-party signing), periodic payments, full repayment
- Security properties: inflation attacks, unauthorized access, over-lending, dust deposits
- Edge cases and known code limitations documented with on-chain evidence

All tests target the XRPL devnet where XLS-65 and XLS-66 are live. Each test self-funds its wallets via the devnet faucet (100 XRP per wallet).

## Project structure

```
src/
  client.js        — WebSocket client connection to devnet
  wallet.js        — Wallet creation and faucet funding
  vault.js         — VaultCreate, VaultDeposit, VaultWithdraw, share queries
  lending.js       — LoanBrokerSet, LoanBrokerCoverDeposit, LoanSet, LoanPay

test_basic_vault.js          — Vault create / deposit / withdraw happy path
test_vault_lifecycle.js      — Full vault lifecycle with multiple depositors
test_loan_lifecycle.js       — Full loan lifecycle: create → pay → repay in full
test_share_accounting.js     — Share burn pricing: AssetsTotal vs AssetsAvailable
test_inflation_attack.js     — Inflation attack vectors (all 4 blocked by protocol)
test_unauthorized_broker.js  — Unauthorized LoanBrokerSet rejected (tecNO_PERMISSION)
test_overdue_loan.js         — Overdue loan recovery via TF_LOAN_LATE_PAYMENT
test_multiple_brokers.js     — Two brokers on one vault cannot collectively over-lend
test_debt_maximum.js         — DebtMaximum cap enforced by ledger
test_dust_deposit.js         — Dust deposit / share issuance rounding (tecPRECISION_LOSS)

TEST_SUMMARY.md              — Full findings, security audit results, known constraints
```

## Requirements

- Node.js 18+ (ESM support required)
- Internet access to reach `wss://s.devnet.rippletest.net:51233`

## Setup

```bash
npm install
```

## Running tests

Each test is a standalone script:

```bash
node test_basic_vault.js
node test_loan_lifecycle.js
node test_inflation_attack.js
# etc.
```

`test_overdue_loan.js` takes ~2.5 minutes — it waits for payment windows to expire on-chain.

## Key findings

| Finding | Result |
|---------|--------|
| Inflation attack via direct Payment to vault Account | Blocked — `tecNO_PERMISSION` |
| Inflation attack via payment to vault owner | No effect on share price |
| Unauthorized LoanBroker creation | Blocked — `tecNO_PERMISSION` |
| Over-lending via two brokers on same vault | Blocked — `tecINSUFFICIENT_FUNDS` |
| DebtMaximum cap enforcement | Enforced — `tecLIMIT_EXCEEDED` |
| Dust deposit yielding 0 shares | Blocked — `tecPRECISION_LOSS` |
| 0-drop deposit | Blocked — `temBAD_AMOUNT` |
| Overdue loan (past grace period) | Recoverable via `TF_LOAN_LATE_PAYMENT` |
| Share burn pricing | Uses `AssetsTotal` (book value), not `AssetsAvailable` |
| Front-running / transaction ordering | Not exploitable — XRPL uses hash-based canonical ordering |

See [TEST_SUMMARY.md](TEST_SUMMARY.md) for full results, vault snapshots, and known code limitations.

## Known code limitations

- `makePeriodicPayment()` does not set `TF_LOAN_LATE_PAYMENT`. Payments submitted after the grace period expires will fail with `tecEXPIRED`. Callers must check `NextPaymentDueDate + GracePeriod` against the current ledger time and set the flag manually when the payment is overdue.
- `createLoanBroker()` hardcodes `DebtMaximum: "0"` (uncapped). Use the inline `LoanBrokerSet` pattern from `test_debt_maximum.js` if a per-broker debt cap is needed.
- Ledger close times can drift a few seconds from wall time due to validator consensus. Submit payments at least 5–10 seconds before the due date to avoid a borderline submission landing in a ledger whose agreed close time is past the deadline.

## Protocol references

- [XLS-65: Single-Asset Vault](https://github.com/XRPLF/XRPL-Standards/discussions/182)
- [XLS-66: Lending Protocol](https://github.com/XRPLF/XRPL-Standards/discussions/183)
