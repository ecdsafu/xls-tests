# XRPL Standards (XLS) Test Suites

A collection of test suites and security audits for emerging XRPL Standards (XLS amendments), running against the XRPL devnet.

Each subdirectory is a self-contained project covering one or more amendments. All projects self-fund wallets via the devnet faucet and produce on-chain evidence for every finding.

Tests are designed to inform voting on proposals on the XRPL UNL. 

## Projects

| Directory | Amendments | Description |
|-----------|-----------|-------------|
| [`xls-65-66/`](./xls-65-66/) | XLS-65, XLS-66 | Single-Asset Vault + Lending Protocol — functional tests, share accounting, and security audit |

## Structure

```
xrpl-standards-tests/
├── README.md
└── xls-65-66/        — Vault + Lending (XLS-65 / XLS-66)
```

## Adding a new project

1. Create a subdirectory named after the amendment(s) (e.g. `xls-70/`)
2. Add a `README.md` inside it describing what it tests
3. Add a row to the table above

## Requirements

- Node.js 18+ (ESM)
- Internet access to `wss://s.devnet.rippletest.net:51233`

Each project manages its own `package.json` and `node_modules`. Install dependencies inside the project directory:

```bash
cd xls-65-66
npm install
```

## Network

All projects target the XRPL **devnet**, where experimental amendments are enabled before mainnet. To switch networks, change the WebSocket URL in the project's `src/client.js`:

| Network | URL |
|---------|-----|
| Devnet  | `wss://s.devnet.rippletest.net:51233` |
| Testnet | `wss://s.altnet.rippletest.net:51233` |
| Mainnet | `wss://xrplcluster.com` |

> Faucet funding (`createAndFundWallet`) only works on Devnet and Testnet.
