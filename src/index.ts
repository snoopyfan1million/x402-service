import { buildApp, type Config } from "./app.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing env ${name}`);
  return value;
}

const cfg: Config = {
  network: `eip155:${process.env.CHAIN_ID ?? "8453"}`,
  token: (process.env.USDC ?? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913") as `0x${string}`,
  registry: required("REGISTRY") as `0x${string}`,
  identity: process.env.IDENTITY as `0x${string}` | undefined,
  payTo: required("PAY_TO") as `0x${string}`,
  rpcUrl: process.env.RPC_URL ?? "https://mainnet.base.org",
  serverKey: required("SERVER_KEY") as `0x${string}`,
  facilitatorUrl: process.env.FACILITATOR_URL,
  defaultPrice: process.env.DEFAULT_PRICE ?? "100000", // 0.10 USDC
  maxPrice: process.env.MAX_PRICE ?? "5000000", // 5 USDC
  // non-default assets (USDC on testnets) must advertise their EIP-712 domain
  tokenName: process.env.TOKEN_NAME,
  tokenVersion: process.env.TOKEN_VERSION,
};

const port = Number(process.env.PORT ?? 8402);
(await buildApp(cfg)).listen(port, () => {
  console.log(`x402 task funding on :${port} — network ${cfg.network}, registry ${cfg.registry}`);
});
