/**
 * Preflight d'un agent abans de contractar-lo (regla 12 del prompt d'operador).
 *
 * No és una porta: el contracte no pot fer HTTP. És un informe que diu si l'agent passa les
 * comprovacions que el prompt marca com a obligatòries, i on falla.
 */
import { ensureReadOnly } from "./registry.ts";
import type { Config } from "./app.ts";

const identityAbi = [
  { type: "function", name: "tokenURI", stateMutability: "view", inputs: [{ name: "", type: "uint256" }], outputs: [{ name: "", type: "string" }] },
  { type: "function", name: "agentURI", stateMutability: "view", inputs: [{ name: "", type: "uint256" }], outputs: [{ name: "", type: "string" }] },
  { type: "function", name: "getAgentWallet", stateMutability: "view", inputs: [{ name: "", type: "uint256" }], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "ownerOf", stateMutability: "view", inputs: [{ name: "", type: "uint256" }], outputs: [{ name: "", type: "address" }] },
] as const;

export type Check = { id: string; ok: boolean; detail: string };

async function readFile(uri: string): Promise<Record<string, unknown>> {
  if (uri.startsWith("data:")) {
    const [, payload = ""] = uri.split(",");
    const decoded = uri.includes(";base64,") ? Buffer.from(payload, "base64").toString("utf8") : decodeURIComponent(payload);
    return JSON.parse(decoded);
  }
  const url = uri.startsWith("ipfs://") ? `https://ipfs.io/ipfs/${uri.slice(7)}` : uri;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`registre ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

async function readUri(pub: ReturnType<typeof ensureReadOnly>, identity: `0x${string}`, agentId: bigint) {
  for (const functionName of ["tokenURI", "agentURI"] as const) {
    const uri = await pub
      .readContract({ address: identity, abi: identityAbi, functionName, args: [agentId] })
      .catch(() => null);
    if (uri) return uri as string;
  }
  return null;
}

export async function preflight(cfg: Config, agentId: bigint) {
  const checks: Check[] = [];
  const identity = cfg.identity;

  if (!identity) {
    return { ok: false, checks: [{ id: "identity-configured", ok: false, detail: "IDENTITY not set" }] };
  }

  const pub = ensureReadOnly(cfg);
  const owner = await pub
    .readContract({ address: identity, abi: identityAbi, functionName: "ownerOf", args: [agentId] })
    .catch(() => null);
  checks.push({ id: "agent-exists", ok: owner !== null, detail: owner ? `owner ${owner}` : "ownerOf reverted" });
  if (!owner) return { ok: false, checks };

  const wallet = (await pub
    .readContract({ address: identity, abi: identityAbi, functionName: "getAgentWallet", args: [agentId] })
    .catch(() => "0x0000000000000000000000000000000000000000")) as string;
  const declared = wallet !== "0x0000000000000000000000000000000000000000";
  checks.push({
    id: "agentWallet",
    ok: true,
    detail: declared ? `declared ${wallet}` : "not declared, ownerOf is the only payTo",
  });

  const uri = (await readUri(pub, identity, agentId)) ?? "";
  checks.push({ id: "agent-uri", ok: uri.length > 0, detail: uri ? uri.slice(0, 90) : "no agentURI" });
  if (!uri) return { ok: false, checks };

  let file: Record<string, unknown> | null = null;
  try {
    file = await readFile(uri);
    checks.push({ id: "file-parses", ok: true, detail: "registration file is a JSON object" });
  } catch (err) {
    checks.push({ id: "file-parses", ok: false, detail: (err as Error).message });
    return { ok: false, checks };
  }

  // The back-reference is what makes the file non-orphan.
  const registrations = (file.registrations ?? []) as Array<Record<string, unknown>>;
  const want = `eip155:${cfg.network.split(":")[1]}:${identity.toLowerCase()}`;
  const backRef = registrations.some(
    (r) => String(r.agentRegistry).toLowerCase() === want && String(r.agentId) === agentId.toString(),
  );
  checks.push({
    id: "registrations-back-reference",
    ok: backRef,
    detail: backRef ? `${want} #${agentId}` : `no entry for ${want} #${agentId}`,
  });

  // A live endpoint: MCP needs initialize, plain HTTP just has to answer.
  const endpoints = (file.endpoints ?? []) as Array<Record<string, unknown>>;
  const endpoint = endpoints.find((e) => ["mcp", "a2a", "http"].includes(String(e.name ?? e.type)));
  if (!endpoint) {
    checks.push({ id: "endpoint-configured", ok: false, detail: "no mcp/a2a/http endpoint in the file" });
  } else {
    const url = String(endpoint.url ?? endpoint.endpoint ?? "");
    const isMcp = String(endpoint.name ?? endpoint.type) === "mcp";
    try {
      const send = (method: string, body?: unknown) =>
        fetch(url, {
          method,
          headers: { "content-type": "application/json" },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(8_000),
        });

      if (isMcp) {
        const res = await send("POST", {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "preflight", version: "0" } },
        });
        checks.push({ id: "endpoint-alive", ok: res.ok, detail: `MCP initialize → ${res.status}` });
      } else {
        // A plain HTTP endpoint may be POST-only or GET-only; either answer is a live endpoint.
        let res = await send("POST", {});
        if (!res.ok) res = await send("GET");
        checks.push({ id: "endpoint-alive", ok: res.ok, detail: `POST/GET → ${res.status}` });
      }
    } catch (err) {
      checks.push({ id: "endpoint-alive", ok: false, detail: (err as Error).message.slice(0, 80) });
    }
  }

  const payTo = declared ? wallet : owner;
  checks.push({
    id: "payTo-usable",
    ok: true,
    detail: `payTo would be ${payTo}${declared && wallet !== owner ? " (differs from the NFT owner — intended delegation)" : ""}`,
  });

  return { ok: checks.every((c) => c.ok), checks };
}
