/**
 * Client de prova contra el servei viu: paga un POST /tasks amb x402 i imprimeix el resultat.
 *   node --env-file=../.hermes/x402-payer.env script/pay.mjs <amount base units> "<spec>"
 */
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const [amount = "100000", spec = "Prova de flux x402 contra Base Sepolia."] = process.argv.slice(2);
const payer = privateKeyToAccount(process.env.X402_PAYER_KEY);
const base = process.env.BASE_URL ?? "http://127.0.0.1:8402";
const panel = (process.env.PANEL ?? "").split(",").filter(Boolean);
const deadline = Math.floor(Date.now() / 1000) + 7200;

const client = registerExactEvmScheme(new x402Client(), {
  signer: { address: payer.address, signTypedData: (args) => payer.signTypedData(args) },
});

const unpaid = await fetch(`${base}/tasks`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ spec, panel, deadline, amount }),
});
console.log("sense pagar →", unpaid.status, (unpaid.headers.get("PAYMENT-REQUIRED") ?? "").slice(0, 60));

const res = await wrapFetchWithPayment(fetch, client)(`${base}/tasks`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ spec, panel, deadline, amount }),
});
console.log("pagat →", res.status, await res.text());
console.log("payer", payer.address);
