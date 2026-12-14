import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import type { FacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { paymentMiddleware, type RoutesConfig } from "@x402/express";
import express from "express";
import { createTask, ensureReadOnly, isValidator, parseTaskRequest } from "./registry.ts";
import { localFacilitator } from "./facilitator.ts";

/**
 * The single source of truth for the price. The middleware quotes with it and the handler
 * escrows with it, so a clamped or garbage amount can never make the two disagree.
 */
export function quote(cfg: Config, body: unknown): bigint {
  const raw = (body as { amount?: unknown } | undefined)?.amount;
  const value = typeof raw === "string" && /^\d+$/.test(raw) ? BigInt(raw) : 0n;
  if (value === 0n) return BigInt(cfg.defaultPrice);
  return value > BigInt(cfg.maxPrice) ? BigInt(cfg.maxPrice) : value;
}

export type Config = {
  network: string; // eip155:<chainId>
  token: `0x${string}`;
  registry: `0x${string}`;
  payTo: `0x${string}`;
  rpcUrl: string;
  serverKey: `0x${string}`;
  facilitatorUrl?: string;
  defaultPrice: string; // atomic units
  maxPrice: string;
  /** EIP-712 domain of the token; only needed when it is not a known default asset. */
  tokenName?: string;
  tokenVersion?: string;
};

/**
 * Builds the express app. Kept separate from the entrypoint so the e2e test can start the
 * exact same app the deployment runs.
 */
export async function buildApp(cfg: Config) {
  const facilitator: FacilitatorClient = cfg.facilitatorUrl
    ? new HTTPFacilitatorClient({ url: cfg.facilitatorUrl })
    : localFacilitator(cfg);

  const resourceServer = new x402ResourceServer(facilitator).register(cfg.network, new ExactEvmScheme());

  const routes: RoutesConfig = {
    "POST /tasks": {
      accepts: {
        scheme: "exact",
        network: cfg.network,
        payTo: cfg.payTo,
        // The price is the escrow the caller wants to fund, so it comes from the body.
        // A throw here becomes a 500, so the quote never throws: garbage falls back to the
        // default and anything above the cap is clamped to it. The response echoes the
        // amount actually escrowed.
        price: (ctx) => ({ asset: cfg.token, amount: quote(cfg, ctx.adapter.getBody()).toString() }),
        maxTimeoutSeconds: 120,
        ...(cfg.tokenName && cfg.tokenVersion
          ? { extra: { name: cfg.tokenName, version: cfg.tokenVersion } }
          : {}),
      },
      description: "Fund an escrowed agent task: pays USDC over x402 and creates the task onchain.",
      mimeType: "application/json",
      unpaidResponseBody: (ctx) => ({
        contentType: "application/json",
        body: {
          hint: "POST {spec, panel[], deadline, amount} with an x402 payment in USDC.",
          got: ctx.adapter.getBody() ?? null,
        },
      }),
    },
  };

  // The resource server refuses to quote a scheme the facilitator has not advertised.
  await resourceServer.initialize();

  const app = express();
  app.use(express.json());
  app.get("/health", (_req, res) => {
    res.json({ ok: true, network: cfg.network, registry: cfg.registry, token: cfg.token });
  });

  // `syncFacilitatorOnStart: false` keeps startup offline-friendly; the local stub needs no sync.
  app.use(paymentMiddleware(routes, resourceServer, undefined, undefined, Boolean(cfg.facilitatorUrl)));

  app.post("/tasks", async (req, res) => {
    let parsed;
    try {
      parsed = parseTaskRequest(req.body, quote(cfg, req.body));
    } catch (err) {
      // Payment already settled: say what to fix, the task just was not created.
      // The payment is already settled: hand back the settlement so a manual refund is
      // possible, and say what to fix.
      res.status(422).json({ error: (err as Error).message, settlement: res.getHeader("PAYMENT-RESPONSE") ?? null });
      return;
    }

    for (const member of parsed.panel) {
      if (!(await isValidator(cfg, member))) {
        res.status(422).json({
          error: `${member} is not an allowed validator`,
          settlement: res.getHeader("PAYMENT-RESPONSE") ?? null,
        });
        return;
      }
    }

    try {
      const { taskId, tx, amount } = await createTask(cfg, parsed);
      res.json({
        taskId: taskId.toString(),
        tx,
        specHash: parsed.specHash,
        amount: amount.toString(),
        settlement: res.getHeader("PAYMENT-RESPONSE") ?? null,
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get("/tasks/:id", async (req, res) => {
    const id = BigInt(req.params.id);
    const task = await ensureReadOnly(cfg).readContract({
      address: cfg.registry,
      abi: registryAbi,
      functionName: "getTask",
      args: [id],
    });
    res.json(task);
  });

  return app;
}

export const registryAbi = [
  {
    type: "function",
    name: "getTask",
    stateMutability: "view",
    inputs: [{ name: "taskId", type: "uint256" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "funder", type: "address" },
          { name: "agentId", type: "uint256" },
          { name: "agentOwner", type: "address" },
          { name: "token", type: "address" },
          { name: "amount", type: "uint128" },
          { name: "deadline", type: "uint64" },
          { name: "decidedAt", type: "uint64" },
          { name: "scoreSum", type: "uint16" },
          { name: "yes", type: "uint8" },
          { name: "no", type: "uint8" },
          { name: "quorum", type: "uint8" },
          { name: "appealed", type: "bool" },
          { name: "status", type: "uint8" },
          { name: "specHash", type: "bytes32" },
          { name: "evidenceHash", type: "bytes32" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "isValidator",
    stateMutability: "view",
    inputs: [{ name: "", type: "address" }],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;
