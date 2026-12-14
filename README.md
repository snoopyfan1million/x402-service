# x402 → escrow service

The HTTP half of the participation registry: an agent or a human funds an escrowed task
with **one paid POST**, in USDC, with no ETH and no wallet prompts.

`POST /tasks` answers `402`, the client signs an EIP-3009 `TransferWithAuthorization`
offchain, the facilitator settles it onchain, and the task is created with that USDC
escrowed. Gas is paid by the facilitator, never by the payer.

Sibling repo: `../participation-registry` (the contract, its CROPS review, its tests).

## Endpoints

- `GET /health` — free.
- `POST /tasks` — paid. Body:
  ```json
  {
    "spec": "text of the task, hashed into the onchain commitment",
    "panel": ["0xValidator…"],
    "deadline": 1766000000,
    "amount": "250000"
  }
  ```
  `amount` is in **token base units**: USDC has 6 decimals, so `250000` is 0.25 USDC.
  Answers `200 {taskId, tx, specHash, amount, settlement}`, or `422` with the settlement
  attached when the body is unusable after the money has already arrived.
- `GET /tasks/:id` — free, reads the task back from the registry and appends
  `settlementTx` when the payment for it has settled.
- `GET /tasks/:id/feedback.json` — offchain grounding for the feedback the registry mirrors
  (tag `escrow-released`, `proofOfPayment`).
- `GET /agents/:id/preflight` — report, not a gate: registration file parses, back-references
  the right `agentRegistry` + `agentId`, endpoint answers (`initialize` if MCP), `agentWallet`
  vs owner. `ok: false` means one of the checklist items failed.

## The float model, and why

The middleware settles **after** the handler responds, so the service cannot escrow money
that has not landed yet. It escrows from its own USDC float and settlement reimburses it
milliseconds later. Consequences:

- the service wallet needs a float of at least `MAX_PRICE` (5 USDC by default);
- a settle that fails after the task was created means the service ate that task — bounded
  by `MAX_PRICE`;
- keep the server key's balance to the float, not to savings.

The quoted price is `clamp(amount, default, MAX_PRICE)`: a garbage or missing `amount`
falls back to `DEFAULT_PRICE`, and anything above the cap is clamped rather than rejected
(a throw inside the price function would surface as a 500). The quote and the escrow share
one function, so they cannot disagree.

## Config

| env | meaning |
| --- | --- |
| `REGISTRY` | deployed `ParticipationRegistry` |
| `PAY_TO` | address that receives the USDC (the service wallet) |
| `IDENTITY` | ERC-8004 identity registry, for the preflight |
| `SERVER_KEY` | key that submits approve + createTaskERC20 |
| `RPC_URL` | RPC (default `https://mainnet.base.org`) |
| `CHAIN_ID` | chain (default `8453`, Base) |
| `USDC` | token (default Base USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`) |
| `FACILITATOR_URL` | public facilitator; **omit for the local stub** |
| `DEFAULT_PRICE` / `MAX_PRICE` | base units, defaults `100000` / `5000000` |
| `PORT` | default `8402` |

## Run

```shell
npm install
REGISTRY=0x… PAY_TO=0x… SERVER_KEY=0x… FACILITATOR_URL=https://… npm start
```

## Verify

```shell
npm run e2e
```

Boots anvil, deploys the token and the registry, funds a payer and a float, then drives the
real middleware and the real `@x402/fetch` client through four cases: unpaid → 402 with the
amount in base units, paid → task created with the USDC escrowed and the float restored,
over-cap → clamped quote, unknown validator → 422 after settlement. The local facilitator is
a stub that submits the payer's EIP-3009 authorization for real, so the token is the judge
of the signature.

## Known edges

1. **A 422 has already been paid.** The body carries the settlement tx, but nothing refunds
   automatically. Either add a refund queue or validate harder before quoting.
2. **No persistence.** Task ids are not stored beyond the chain; the response is the only
   record, and a crash between escrow and response loses the id (the `TaskCreated` event
   still has it).
3. **The facilitator is trusted** to settle. With a public one you inherit its liveness and
   its policies; with the local stub you run the gas.
4. **Non-standard tokens need `tokenName`/`tokenVersion`** so the client can build the
   EIP-712 domain. Real Base USDC is a known default asset and needs neither.
5. `spendControls` on the client rejects unknown assets by default — a buyer using a custom
   token has to allow it explicitly.
