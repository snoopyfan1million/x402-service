/**
 * End-to-end: anvil + real contracts + the real x402 client and server middleware.
 * Proves the handshake the escrow needs: 402 → EIP-3009 signature → facilitator settle →
 * task created onchain with the settled USDC inside it.
 *
 * Run from the service dir:  npm run e2e
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { createPublicClient, createWalletClient, http, keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { x402Client } from "@x402/fetch";
import { wrapFetchWithPayment } from "@x402/fetch";

import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { buildApp, type Config } from "../src/app.ts";

const CONTRACTS = new URL("../../participation-registry/", import.meta.url).pathname;
const RPC = "http://127.0.0.1:8545";
const PORT = 8403; // distinct from a running service
const BASE = `http://127.0.0.1:${PORT}`;

// anvil's published dev keys
const SERVER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
const PAYER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
const VALIDATOR = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;

const chain = {
  id: 31337,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
} as const;

const artifact = (rel: string) => JSON.parse(readFileSync(`${CONTRACTS}out/${rel}`, "utf8"));
const pub = createPublicClient({ chain, transport: http(RPC) });
const deployer = createWalletClient({ account: privateKeyToAccount(SERVER_KEY), chain, transport: http(RPC) });

let anvil: ChildProcess | undefined;
let server: ReturnType<ReturnType<typeof buildApp>["listen"]> | undefined;

async function main() {
  anvil = spawn("anvil", ["--port", "8545", "--silent"], { stdio: "ignore" });
  for (let i = 0; i < 40; i++) {
    try {
      await pub.getBlockNumber();
      break;
    } catch {
      await sleep(250);
    }
  }

  const usdc = await deploy("Mocks.sol/MockERC20.json");
  const identity = await deploy("Mocks.sol/MockIdentity.json");
  const reputation = await deploy("Mocks.sol/MockReputation.json");
  const registry = await deploy("ParticipationRegistry.sol/ParticipationRegistry.json", [
    identity,
    reputation,
    privateKeyToAccount(SERVER_KEY).address, // reviewer
    0n, // value gate off for the payment wiring test
    "http://127.0.0.1:8402/feedback",
  ]);

  await write(registry, "setValidator", [VALIDATOR, true]);
  await write(usdc, "mint", [privateKeyToAccount(PAYER_KEY).address, 100_000_000n]); // 100 USDC for the payer
  const FLOAT = 10_000_000n; // 10 USDC of service float
  await write(usdc, "mint", [deployer.account.address, FLOAT]);

  const cfg: Config = {
    network: "eip155:31337",
    token: usdc,
    registry,
    payTo: deployer.account.address,
    rpcUrl: RPC,
    serverKey: SERVER_KEY,
    defaultPrice: "100000",
    maxPrice: "5000000",
    tokenName: "USD Coin",
    tokenVersion: "2",
  };
  server = (await buildApp(cfg)).listen(PORT);
  await sleep(300);

  // 1. no payment → 402
  const bare = await fetch(`${BASE}/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(bare.status, 402, "unpaid request must be challenged");
  const challenge = bare.headers.get("PAYMENT-REQUIRED") ?? bare.headers.get("payment-required");
  assert.ok(challenge, "402 must carry PAYMENT-REQUIRED");
  console.log("ok  402 challenge, amount in base units:", JSON.parse(atob(challenge!)).accepts[0].amount);

  // 2. paid → task created with the settled USDC escrowed
  const payer = privateKeyToAccount(PAYER_KEY);
  const client = registerExactEvmScheme(new x402Client(), {
    signer: {
      address: payer.address,
      signTypedData: (args) => payer.signTypedData(args as never),
    },
  });
  // our token is not a "default asset" on chain 31337
  client.setSpendControls({ allowedAssets: true });
  const payFetch = wrapFetchWithPayment(fetch, client);

  const spec = "Reviu el contracte X i afegeix un test de fuzz per al càlcul d'interessos.";
  const deadline = Math.floor(Date.now() / 1000) + 7200;
  const res = await payFetch(`${BASE}/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ spec, panel: [VALIDATOR], deadline, amount: "250000" }),
  });
  assert.equal(res.status, 200, `paid request failed: ${await res.clone().text()}`);
  const body = (await res.json()) as { taskId: string; tx: string; specHash: string };

  const task = await pub.readContract({
    address: registry,
    abi: artifact("ParticipationRegistry.sol/ParticipationRegistry.json").abi,
    functionName: "getTask",
    args: [BigInt(body.taskId)],
  });
  assert.equal(task.amount, 250_000n, "escrow must match the paid amount");
  assert.equal(task.token.toLowerCase(), usdc.toLowerCase());
  assert.equal(task.specHash, keccak256(toHex(spec)), "onchain commitment is the spec hash");
  assert.equal(task.funder.toLowerCase(), deployer.account.address.toLowerCase(), "server funded as caller");

  const escrow = await pub.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [registry] });
  assert.equal(escrow, 250_000n, "USDC must sit in the escrow");

  // settlement reimbursed the float and charged the payer: net positions are exact
  const floatNow = await pub.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [deployer.account.address] });
  assert.equal(floatNow, FLOAT, "the settlement must put the float back");
  const payerNow = await pub.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [privateKeyToAccount(PAYER_KEY).address] });
  assert.equal(payerNow, 100_000_000n - 250_000n, "the payer paid exactly the escrow amount");
  console.log(`ok  task ${body.taskId} created, ${escrow} base units escrowed, settlement ${body.tx}`);

  // 3. over the cap → challenged with 402, not silently accepted
  const overCap = await fetch(`${BASE}/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ amount: "9000000" }),
  });
  assert.equal(overCap.status, 402, "over-cap requests are still challenged");
  const overCapChallenge = overCap.headers.get("PAYMENT-REQUIRED")!;
  assert.equal(JSON.parse(atob(overCapChallenge)).accepts[0].amount, "5000000", "quoted amount is clamped to the cap");
  console.log("ok  402 over the cap, quoted amount clamped to 5000000");

  // 3b. paid over-cap → still a task, for the clamped amount
  const clamped = await payFetch(`${BASE}/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ spec, panel: [VALIDATOR], deadline, amount: "9000000" }),
  });
  assert.equal(clamped.status, 200, await clamped.clone().text());
  assert.equal(((await clamped.json()) as { amount: string }).amount, "5000000");
  console.log("ok  over-cap paid request escrowed the clamped amount");

  // 4. a panel member that is not an allowed validator → paid, then 422
  const badPanel = await payFetch(`${BASE}/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ spec, panel: ["0x000000000000000000000000000000000000dEaD"], deadline, amount: "100000" }),
  });
  assert.equal(badPanel.status, 422);
  console.log("ok  422 on an unknown validator (payment already settled)");

  console.log("e2e passed");
}

const erc20Abi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
] as const;

async function deploy(file: string, args: unknown[] = []): Promise<Address> {
  const { abi, bytecode } = artifact(file);
  const hash = await deployer.deployContract({ abi, bytecode: bytecode.object as Hex, args, chain: null });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  assert.ok(receipt.contractAddress, `deploy failed: ${file}`);
  return receipt.contractAddress;
}

async function write(address: Address, functionName: string, args: unknown[]) {
  const { abi } = artifact("ParticipationRegistry.sol/ParticipationRegistry.json");
  const tokenAbi = artifact("Mocks.sol/MockERC20.json").abi;
  const useAbi = functionName === "mint" ? tokenAbi : abi;
  const hash = await deployer.writeContract({ address, abi: useAbi, functionName, args, chain: null });
  await pub.waitForTransactionReceipt({ hash });
}

main()
  .catch((err) => {
    console.error("e2e failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    server?.close();
    anvil?.kill();
    await sleep(200);
  });
