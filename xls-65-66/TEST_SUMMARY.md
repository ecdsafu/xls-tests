# XLS-65 / XLS-66 Test Summary

**Network:** XRPL Devnet (`wss://s.devnet.rippletest.net:51233`)
**Amendments required:** XLS-65 (Vault / VaultDeposit / VaultWithdraw) and XLS-66 (LoanBrokerSet / LoanSet / LoanPay)
**Date summarised:** 2026-04-12

---

## Overview

Three test scripts exercise the XLS-65 (single-asset vault) and XLS-66 (lending / loan broker) amendments on Devnet.

| Script | Description |
|--------|-------------|
| `index.js` | Integration smoke-test: wallet setup, payment, DEX offer, then vault + lending flow |
| `test_redemption.js` | Focused demo of `AssetsAvailable` vs `AssetsTotal` divergence during an active loan |
| `test_stress.js` | 9-phase multi-depositor, multi-loan stress test |
| `test_share_accounting.js` | Verifies share-burn pricing model and per-depositor accounting during mid-loan partial withdrawal |
| `test_unauthorized_broker.js` | Security: can a non-vault-owner create a LoanBroker on someone else's vault? |
| `test_overdue_loan.js` | Security: what happens when a loan payment is missed past the grace period? |
| `test_inflation_attack.js` | Security: can an attacker inflate AssetsTotal without going through VaultDeposit? |

No pre-recorded output files exist in the repo; results are produced at runtime as console output.

---

## test_redemption.js — Redemption Constraints Under Active Loan

### Setup
- Alice deposits 0.7 XRP (70%), Bob deposits 0.3 XRP (30%) → vault total = 1.0 XRP
- Bob borrows 0.9 XRP via LoanBroker (interest rate = 0, 3 × 0.3 XRP instalments)
- After loan: `AssetsTotal = 1,000,000 drops`, `AssetsAvailable = 100,000 drops`

### Test Steps and Expected Results

| Step | Action | Expected Result | Reason |
|------|--------|-----------------|--------|
| 1 | Fund wallets via Devnet faucet | SUCCESS | Baseline |
| 2 | Create vault; Alice deposits 0.7 XRP, Bob deposits 0.3 XRP | `AssetsTotal = AssetsAvailable = 1,000,000 drops` | Fully liquid before any loan |
| 3 | Bob borrows 0.9 XRP (LoanBrokerSet + LoanBrokerCoverDeposit + LoanSet) | `AssetsAvailable = 100,000 drops` | 0.9 XRP locked as outstanding principal |
| 4 | Alice attempts to withdraw full book claim (0.7 XRP) | **REJECTED** (`tecINSUFFICIENT_FUNDS` or equivalent) | 0.7 XRP > 0.1 XRP liquid |
| 5 | Bob withdraws 0.05 XRP | **SUCCESS** | 0.05 XRP < 0.1 XRP available |
| 6 | Bob repays 1st instalment (0.3 XRP, LoanPay, no flags) | `AssetsAvailable` rises to ~0.35 XRP | Principal returned to vault |
| 7 | Alice retries withdrawal of 0.25 XRP | **SUCCESS** | 0.25 XRP < 0.35 XRP now available |

### Key Assertions
- `AssetsTotal` stays at 1,000,000 drops throughout (no interest, no loss).
- `AssetsAvailable` tracks only liquid XRP — proportional share ownership does not guarantee immediate liquidity.
- `book value ≠ redeemable value` while loans are outstanding.

---

## test_stress.js — 9-Phase Multi-Depositor Stress Test

### Setup
- Four wallets funded: Alice, Bob, Carol, Dave (each receives 100 XRP from faucet).

### Phase-by-Phase Results

#### Phase 1 — Vault creation and initial deposits
- Alice deposits 0.6 XRP, Bob deposits 0.4 XRP.
- **Expected:** `AssetsTotal = AssetsAvailable = 1,000,000 drops`; shares issued 60/40 proportionally.

#### Phase 2 — Loan 1: Carol borrows 0.6 XRP
- LoanBroker created by Alice; 0.05 XRP first-loss cover deposited.
- Carol takes a 0.6 XRP loan: 3 × 200,000 drop instalments, 60 s interval, 60 s grace period, 0% interest.
- **Expected:** `AssetsAvailable = 400,000 drops`; `AssetsTotal = 1,000,000 drops`; Carol's 0.6 XRP locked.

#### Phase 3 — Dave deposits 0.3 XRP mid-loan
- Dave joins while Loan 1 is active.
- **Expected:** Shares issued = `300,000 × TotalShares / AssetsTotal` (fair price relative to active book value).
- Dave's immediate liquid claim < 0.3 XRP deposited (his liquidity is partially locked by the outstanding loan).

#### Phase 4 — Loan 2: Dave borrows 0.6 XRP (two concurrent loans)
- Dave borrows 0.6 XRP on same LoanBroker.
- **Expected:** `AssetsAvailable = 100,000 drops` (two loans total 1.2 XRP, vault holds 1.3 XRP → 0.1 XRP liquid).

#### Phase 5 — Withdrawal stress under dual loans
| Attempt | Account | Amount | Expected |
|---------|---------|--------|----------|
| 1 | Alice | 0.6 XRP (full book claim) | **REJECTED** — only 0.1 XRP liquid |
| 2 | Bob | 0.03 XRP | **SUCCESS** — 0.03 XRP < 0.1 XRP available |
| 3 | Alice | 0.03 XRP (retry) | **SUCCESS** — ~0.07 XRP still liquid after Bob's withdrawal |
| 4 | Alice | 0.05 XRP | **REJECTED** — Alice's proportional share of `AssetsAvailable` ≈ 0.016 XRP (`210,000 × 40,000 / 520,000` drops) < 0.05 XRP requested |

#### Phase 6 — Repay Loan 1 (Carol, 3 × 200,000 drops)
- Carol makes 3 periodic LoanPay transactions in sequence.
- **Expected per payment:** `AssetsAvailable` increases by 200,000 drops; `PaymentRemaining` decrements by 1.
- After final payment: Loan 1 ledger entry closed; Carol's principal fully returned.

#### Phase 7 — Repay Loan 2 (Dave, 3 × 200,000 drops)
- Dave makes 3 periodic LoanPay transactions.
- **Expected after all 6 repayments (Phases 6+7):** `AssetsTotal = AssetsAvailable = 1,300,000 drops`; vault fully liquid.

#### Phase 8 — Partial withdrawals after full repayment
| Account | Withdrawal | Expected |
|---------|-----------|----------|
| Alice | 0.2 XRP | **SUCCESS** |
| Bob | 0.1 XRP | **SUCCESS** |
| Dave | 0.1 XRP | **SUCCESS** |

- **Expected:** Share math holds after multi-loan cycle; no integer rounding drift.

#### Phase 9 — Reborrow: Carol takes Loan 3 on same vault/broker
- Carol borrows 0.4 XRP (2 × 200,000 drop instalments, same broker).
- Both instalments paid as periodic LoanPay (no `TF_LOAN_FULL_PAYMENT` flag).
- **Expected on final instalment:** Periodic payment closes loan cleanly. Using `TF_LOAN_FULL_PAYMENT` when `PaymentRemaining = 1` would be rejected (`tecKILLED`).
- **Expected after repayment:** Vault returned to fully liquid state; vault and broker reusable.

---

## index.js — Integration Smoke Test

### Steps 5–6 (XLS-65 / XLS-66 specific)

#### Step 5 — Two-depositor vault
- Alice deposits 0.6 XRP, Bob deposits 0.4 XRP.
- **Expected:** 60/40 share split confirmed via MPT balance queries.

#### Step 6 — Periodic payment interest test
- Loan created: Bob borrows 0.6 XRP at `InterestRate = 100,000` (100% annualised).
- **Expected immediately after LoanSet:** `AssetsTotal ≈ 1,000,003 drops` — protocol pre-calculates interest and bakes it into `AssetsTotal` at loan creation.
- Wait 30 s, then Bob makes one periodic LoanPay (on-time, no flag).
- **Expected after periodic payment:** `AssetsTotal > 1,000,000 drops` — interest component permanently credited to vault; does not reverse.
- Bob repays remaining 2 periods via `repayLoanInFull` (`TF_LOAN_FULL_PAYMENT` used because `PaymentRemaining > 1`).
- **Expected final state:** Alice and Bob withdraw proportionally; each receives slightly more than deposited, confirming interest flowed to depositors.

---

## test_share_accounting.js — Share Burn Pricing and Per-Depositor Accounting

### Background

The vault uses a **global share pool** (MPT). There is no per-depositor ledger entry tracking each user's slice of `AssetsAvailable` or `AssetsTotal` separately. Both values exist only at the vault level; per-depositor positions are derived on-the-fly from share ratios:

- Depositor book value = `shares × AssetsTotal / TotalShares`
- Depositor liquid value = `shares × AssetsAvailable / TotalShares`

When a VaultWithdraw is submitted for amount X, the ledger must burn some number of shares. Two possible formulas:

| Model | Formula | Effect |
|-------|---------|--------|
| **AssetsTotal pricing** (book value) | `shares_burned = X × TotalShares / AssetsTotal` | Withdrawer retains proportional illiquid claim; no wealth transfer between depositors |
| **AssetsAvailable pricing** (liquid value) | `shares_burned = X × TotalShares / AssetsAvailable` | Withdrawer forfeits illiquid claim entirely; remaining depositor gains at their expense |

These models only diverge when `AssetsAvailable < AssetsTotal` (a loan is active). The test is designed to distinguish them empirically.

### Setup
- Alice deposits 0.6 XRP → 600,000 shares (60%)
- Bob deposits 0.4 XRP → 400,000 shares (40%)
- `TotalShares = 1,000,000`, `AssetsTotal = AssetsAvailable = 1,000,000 drops`
- Carol borrows 0.8 XRP → `AssetsAvailable = 200,000 drops`, `AssetsTotal = 1,000,000 drops`
- Alice's proportional liquid limit = `600,000 × 200,000 / 1,000,000 = 120,000 drops` (0.12 XRP)

### Test Steps and Expected Results

| Step | Action | Expected Result |
|------|--------|-----------------|
| 1 | Alice 0.6 XRP + Bob 0.4 XRP deposit | `TotalShares = 1,000,000`, fully liquid |
| 2 | Carol borrows 0.8 XRP | `AssetsAvailable = 200,000`, `AssetsTotal = 1,000,000` |
| 3 | Record pre-withdrawal state | Predicted burns: 100,000 (AssetsTotal) vs 500,000 (AssetsAvailable) |
| 4 | Alice withdraws 0.1 XRP | SUCCESS — within her 0.12 XRP liquid limit |
| 5 | Measure actual shares burned | See analysis below |
| 6 | Carol repays all 4 × 0.2 XRP instalments | `AssetsAvailable` restored to ~0.9 XRP |
| 7 | Alice and Bob withdraw remaining positions | Final tally determines no-wealth-transfer outcome |

### Predicted Outcome: AssetsTotal Pricing (expected correct behaviour)

If shares are burned at book value (`AssetsTotal`):

**After Alice's 0.1 XRP withdrawal:**
- Shares burned = `100,000 × 1,000,000 / 1,000,000` = **100,000**
- Alice remaining: 500,000 shares; Bob: 400,000 shares (unchanged); `TotalShares = 900,000`
- `AssetsTotal = 900,000 drops`, `AssetsAvailable = 100,000 drops`
- Alice book = `500,000 × 900,000 / 900,000` = 500,000 drops = 0.5 XRP
- Bob book = `400,000 × 900,000 / 900,000` = 400,000 drops = 0.4 XRP ← **unchanged**
- Alice total (withdrawn + remaining book) = 0.1 + 0.5 = **0.6 XRP = original deposit**

**After loan repayment and full withdrawal:**
- Alice total received: **0.6 XRP**
- Bob total received: **0.4 XRP**
- No wealth transfer; each depositor gets exactly their original deposit back (no interest in this test)

### Predicted Outcome: AssetsAvailable Pricing (would indicate a design flaw)

If shares are burned at liquid value (`AssetsAvailable`):

- Shares burned = `100,000 × 1,000,000 / 200,000` = **500,000**
- Alice remaining: 100,000 shares; `TotalShares = 500,000`
- Alice book = `100,000 × 900,000 / 500,000` = 180,000 drops = 0.18 XRP
- Bob book = `400,000 × 900,000 / 500,000` = 720,000 drops = **0.72 XRP** ← windfall
- Alice total received: 0.1 + 0.18 = **0.28 XRP** (forfeited 0.32 XRP to Bob)
- Bob total received: **0.72 XRP** (gained 0.32 XRP at Alice's expense)

### Actual Results (run 2026-04-12)

```
Actual shares burned          : 100000
Expected (AssetsTotal price)  : 100000  → match: YES ✓
Expected (AssetsAvail price)  : 500000  → match: no

Bob shares pre  : 400000
Bob shares post : 400000  → unchanged: YES ✓

Alice: 100000 (withdrawn) + 500000 (book) = 600000 drops — difference: 0 drops ✓
Bob  : 400000 drops book — difference: 0 drops ✓

FINAL TALLY
Alice total received : 600000 drops (0.6 XRP)  ← equals original deposit
Bob total received   : 400000 drops (0.4 XRP)  ← equals original deposit
Combined             : 1,000,000 drops
Gap (tx fees)        : 0 drops
```

**Confirmed: shares are burned at `AssetsTotal` (book value) price.** The AssetsAvailable pricing model was ruled out. No wealth transfer between depositors occurred — Alice's mid-loan withdrawal of 0.1 XRP preserved her remaining 0.5 XRP illiquid claim exactly, and Bob's position was completely untouched throughout.

---

## test_unauthorized_broker.js — Unauthorized LoanBroker Creation (run 2026-04-12)

### Question
Can a non-vault-owner submit `LoanBrokerSet` pointing at someone else's vault and then direct loans from it?

### Result: SAFE — `tecNO_PERMISSION`

Bob's `LoanBrokerSet` on Alice's vault was rejected immediately:

```
Attack 1 (Bob LoanBrokerSet on Alice's vault) : tecNO_PERMISSION
Sanity check (Alice LoanBrokerSet on own vault): tesSUCCESS
```

The ledger enforces vault ownership on `LoanBrokerSet`. An attacker cannot create an unauthorized broker and therefore cannot direct vault liquidity to arbitrary borrowers. Attacks 2a (cover deposit) and 2b (LoanSet via unauthorized broker) were not reached because the broker was never created.

---

## test_overdue_loan.js — Overdue Loan Behaviour (run 2026-04-12)

### Question
What happens when a borrower misses both the payment window and the grace period? Are vault assets permanently locked?

### Results

```
Plain LoanPay (no flags) after grace expiry           : tecEXPIRED
LoanPay with TF_LOAN_LATE_PAYMENT after grace expiry  : tesSUCCESS
Vault locked after late payment                       : 400,000 drops (remaining principal)
Alice withdrawal of liquid portion during overdue      : SUCCESS
```

### Key findings

1. **Plain `LoanPay` fails after grace expiry** with `tecEXPIRED` — the protocol does not silently accept overdue payments.

2. **`TF_LOAN_LATE_PAYMENT` unlocks recovery** — submitting `LoanPay` with this flag after grace expiry succeeds. Vault assets are **not permanently locked**; the borrower can always recover by using this flag.

3. **Depositors retain liquid access** — Alice successfully withdrew her proportional liquid share (0.36 XRP) even while the loan was overdue. The vault's liquid portion remains accessible.

4. **All subsequent overdue payments also need `TF_LOAN_LATE_PAYMENT`** — after the first late payment, the next instalment window was also already expired (both were overdue at T+130s). Plain `LoanPay` failed again with `tecEXPIRED` for payment 2. The flag must be applied to every payment whose `NextPaymentDueDate` has passed.

### Code limitation identified

`makePeriodicPayment()` in `src/lending.js` does **not** set `TF_LOAN_LATE_PAYMENT`. It will silently fail with `tecEXPIRED` if called after the grace period. Any production use of this helper should check `NextPaymentDueDate` against the current ledger time and set the flag accordingly.

---

## test_inflation_attack.js — Vault Inflation / First-Depositor Attack (run 2026-04-12)

### Question
Can an attacker inflate `AssetsTotal` without going through `VaultDeposit`, causing subsequent depositors to receive zero or near-zero shares?

### Results: All attack vectors blocked

**Vector A — Direct Payment to vault's internal account**

Every vault has an associated `Account` field (e.g. `rJncdg5HGUMLQjbmmVnvp7fL8u34ja1K2B`) that holds the pool's XRP, analogous to an AMM account. However the protocol blocks standard `Payment` transactions to this account:

```
Direct Payment to vault account → tecNO_PERMISSION ✓
```

The vault account cannot receive XRP via normal payments — funds can only enter through `VaultDeposit`.

**Vector B — Payment to vault owner's personal account**

```
AssetsTotal before payment to Alice : 1,000,000 drops
AssetsTotal after payment to Alice  : 1,000,000 drops  (unchanged ✓)
```

Personal balances are entirely separate from vault state.

**Vector C — Dust first-deposit (1 drop)**

A 1-drop deposit was accepted by the protocol (`tesSUCCESS`), setting `TotalShares = 1`, `AssetsTotal = 1`. However, because the vault account cannot receive direct Payments (Vector A), `AssetsTotal` cannot be inflated. The second depositor (Bob, 1 XRP) received the correct proportional shares:

```
Attacker: 1 share for 1 drop
Bob     : 1,000,000 shares for 1,000,000 drops  ✓  (no rounding loss)
```

The classical inflation attack requires donating funds outside the deposit mechanism — since that path is closed by `tecNO_PERMISSION`, the 1-drop first deposit is harmless.

**Vector D — Mid-loan depositor capturing unearned interest**

With `InterestRate = 100,000` (100% annualised), the protocol pre-baked 3 drops of interest into `AssetsTotal` at loan creation. Bob deposited mid-loan and received shares priced at the post-interest `AssetsTotal`:

```
Bob shares received   : 499,998
Expected (fair price) : 499,998  ✓
```

After full repayment, Alice earned 2 drops of interest and Bob earned −1 drop (integer rounding to zero). Mid-loan depositors cannot capture interest already owed to prior depositors.

---

## test_multiple_brokers.js — Multiple LoanBrokers on One Vault (run 2026-04-12)

### Question
Can two LoanBrokers on the same vault collectively over-lend by each drawing independently against `AssetsAvailable`?

### Result: SAFE — brokers share a single `AssetsAvailable` pool

Multiple brokers can be created on the same vault (both `LoanBrokerSet` calls succeeded). However, loans across all brokers draw from the same `AssetsAvailable`, enforced at the vault level:

```
Two brokers created on same vault          : YES
Bob  0.6 XRP via Broker 1 (1.0 liquid)    : tesSUCCESS      ✓
Carol 0.6 XRP via Broker 2 (0.4 liquid)   : tecINSUFFICIENT_FUNDS  ✓ blocked
Carol 0.3 XRP via Broker 2 (0.4 liquid)   : tesSUCCESS      ✓
Dave  0.2 XRP via Broker 2 (0.1 liquid)   : tecINSUFFICIENT_FUNDS  ✓ blocked
```

Over-lending across brokers is not possible. The ledger enforces `AssetsAvailable` at the vault level, not per-broker. A vault owner can safely create multiple brokers for different operators without risk of combined over-commitment.

---

## test_debt_maximum.js — DebtMaximum Enforcement (run 2026-04-12)

### Question
Is a non-zero `DebtMaximum` on a LoanBroker actually enforced by the ledger?

### Result: ENFORCED — `tecLIMIT_EXCEEDED`

`DebtMaximum = 500,000 drops` (0.5 XRP cap) was correctly enforced across multiple loans:

```
Loan 1: Bob  0.4 XRP (outstanding 0.4 — within cap)  : tesSUCCESS
Loan 2: Carol 0.2 XRP (outstanding 0.6 — over cap)   : tecLIMIT_EXCEEDED  ✓
Loan 3: Carol 0.1 XRP (outstanding 0.5 — at cap)     : tesSUCCESS
Loan 4: Dave 0.01 XRP (cap full)                     : tecLIMIT_EXCEEDED  ✓
Uncapped (DebtMaximum=0): Eve 0.9 XRP                : tesSUCCESS
```

`DebtMaximum` is a reliable per-broker lending cap. Loans at exactly the cap are accepted; any loan that would push outstanding principal over the cap is rejected. `DebtMaximum = 0` correctly means uncapped (limited only by `AssetsAvailable`).

---

## test_dust_deposit.js — Dust Deposit / Share Issuance Rounding (run 2026-04-12)

### Question
Can a tiny deposit receive 0 shares (losing the depositor's funds), and does the protocol protect against this?

### Results

**Scenario A — 1-drop first deposit:** Accepted, 1 share issued (1:1 ratio on empty vault). ✓

**Scenario B — deposit below share-price threshold:**
After a 100%-annualised loan raised `AssetsTotal` to 1,000,003 drops with `TotalShares` = 1,000,000, the minimum deposit for 1 share was 2 drops. A 1-drop deposit (which would floor to 0 shares) was **rejected by the protocol**:

```
1-drop deposit when share price > 1:1  →  tecPRECISION_LOSS  ✓
2-drop deposit (minimum for 1 share)   →  tesSUCCESS, 1 share received  ✓
```

**Scenario C — 0-drop deposit:** Rejected at transaction construction with `temBAD_AMOUNT`. ✓

**Scenario D — 1-drop withdrawal:** Accepted, exactly 1 share burned (at 1:1 ratio). ✓

The protocol protects depositors from precision loss via `tecPRECISION_LOSS` — deposits that would yield 0 shares are rejected rather than silently accepted. Funds cannot be absorbed into the pool through a dust deposit.

---

## Key Findings

### XLS-65 (Vault)
- `VaultCreate` + `VaultDeposit` + `VaultWithdraw` all function correctly on Devnet.
- Share issuance uses integer arithmetic (`deposit × totalShares / AssetsTotal`); no floating-point drift observed.
- `AssetsAvailable` correctly enforces withdrawal limits — requests exceeding liquid holdings are rejected.
- Mid-loan deposits receive fairly priced shares and absorb the existing liquidity constraint.
- Share math remains accurate across multi-loan cycles and partial withdrawals.

### XLS-66 (Lending)
- `LoanBrokerSet` + `LoanBrokerCoverDeposit` + `LoanSet` (two-party signing via `signLoanSetByCounterparty`) all succeed.
- `LoanPay` (periodic, no flags) correctly increments `AssetsAvailable` by one instalment's principal.
- Interest at `InterestRate > 0` is pre-calculated at loan creation and permanently increases `AssetsTotal` when payments are made.
- `TF_LOAN_FULL_PAYMENT` correctly accelerates early payoff when `PaymentRemaining > 1`.
- `TF_LOAN_FULL_PAYMENT` is correctly **rejected** (`tecKILLED`) when `PaymentRemaining = 1` — the final scheduled instalment must be a plain periodic payment.
- Same vault and LoanBroker can be reused across multiple sequential loan cycles.

### Security (confirmed safe)
- **Vault ownership enforced:** `LoanBrokerSet` from a non-vault-owner returns `tecNO_PERMISSION`. No unauthorized broker can be created.
- **Vault account protected:** Every vault has an internal `Account` field that holds pool XRP. Direct `Payment` to this account returns `tecNO_PERMISSION` — funds can only enter via `VaultDeposit`.
- **Inflation attack not possible:** Because the vault account rejects standard Payments, an attacker cannot inflate `AssetsTotal` without minting shares. The classical first-depositor donation attack is blocked at the protocol level.
- **Overdue loans recoverable:** Assets are never permanently locked. `TF_LOAN_LATE_PAYMENT` allows repayment after grace expiry. Plain `LoanPay` (no flags) correctly returns `tecEXPIRED` for overdue payments.
- **Shares burned at book value:** VaultWithdraw burns shares priced at `AssetsTotal` (not `AssetsAvailable`), confirmed on-chain. No wealth transfer between depositors occurs during mid-loan partial withdrawals.
- **Mid-loan deposit pricing correct:** New depositors are priced against current `AssetsTotal` (including pre-baked interest), preventing them from capturing yield owed to prior depositors.
- **Multiple brokers cannot over-lend:** All brokers on a vault draw from the same `AssetsAvailable`. Over-commitment across brokers returns `tecINSUFFICIENT_FUNDS`.
- **`DebtMaximum` enforced:** Non-zero cap returns `tecLIMIT_EXCEEDED` when breached. Loans exactly at the cap are accepted. `DebtMaximum = 0` correctly means uncapped.
- **Dust deposits protected:** Deposits that would yield 0 shares due to integer floor division are rejected with `tecPRECISION_LOSS` rather than silently accepted.

### Known Constraints
- Minimum `PaymentInterval` = 60 seconds (enforced by protocol).
- `GracePeriod` must be ≤ `PaymentInterval`.
- `PeriodicPayment` may be a fractional drop string when `InterestRate > 0`; must be ceiling-rounded to the nearest whole drop before submitting.
- Tests are live on-chain; timing-sensitive steps require real wall-clock delays (30–65 s between creation and first payment).
- Minimum viable deposit when share price > 1:1 is `ceil(AssetsTotal / TotalShares)` drops.

### Ledger Close Time Variance (not a vulnerability, but a liveness risk)

XRPL ledger close times are agreed by validator consensus and can drift a few seconds from wall-clock time. Payment due dates in XLS-66 (`NextPaymentDueDate`) are compared against the **ledger close time**, not the wall clock.

**Practical consequence:** a borrower who submits a payment within the last few seconds of the payment window may have it land in a ledger whose agreed close time is past the due date, returning `tecEXPIRED` despite the submission appearing on-time by wall clock. The inverse can also occur (a slightly-late submission passing as on-time).

**This is not exploitable by a third party** — no attacker can benefit from a borrower's payment being mis-timed, and canonical transaction ordering within a ledger (by hash, not by fee) means front-running or sandwich attacks do not apply to this protocol.

**Recommendation for borrowers:** submit payments at least 5–10 seconds (one to two ledger close cycles) before `NextPaymentDueDate`. Do not wait until the final second of the payment window.

### Code Limitations (not protocol bugs)
- `makePeriodicPayment()` in `src/lending.js` does not set `TF_LOAN_LATE_PAYMENT`. It will fail with `tecEXPIRED` if called after the grace period. Production code should check `NextPaymentDueDate` and set the flag when the payment is overdue.
- `createLoanBroker()` in `src/lending.js` always sets `DebtMaximum: "0"` (uncapped). Callers wanting a cap must pass the field directly.
