import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  http,
  keccak256,
  parseAbi,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Config } from "./app.ts";

const registryAbi = parseAbi([
  "function getTask(uint256) view returns ((address,uint256,address,address,uint128,uint64,uint64,uint16,uint8,uint8,uint8,bool,uint8,bytes32,bytes32))",
  "function createTaskERC20(bytes32 specHash, uint64 deadline, address[] panel, address token, uint256 amount) returns (uint256)",
  "function isValidator(address) view returns (bool)",
  "function lockedOf(address) view returns (uint256)",
  "event TaskCreated(uint256 indexed taskId, address indexed funder, address indexed token, uint128 amount, uint64 deadline, bytes32 specHash, address[] panel)",
]);

const erc20Abi = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);

export type TaskRequest = {
  spec: string;
  specHash: Hex;
  panel: Address[];
  deadline: bigint;
  amount: bigint;
};

function chainOf(cfg: Config) {
  return { id: Number(cfg.network.split(":")[1]), nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [cfg.rpcUrl] } } } as const;
}

export function ensureReadOnly(cfg: Config) {
  return createPublicClient({ chain: chainOf(cfg), transport: http(cfg.rpcUrl) });
}

function wallet(cfg: Config) {
  return createWalletClient({ account: privateKeyToAccount(cfg.serverKey), chain: chainOf(cfg), transport: http(cfg.rpcUrl) });
}

/**
 * Validates the request body and turns the spec into the onchain commitment. The spec
 * content itself never goes onchain, only `keccak256(spec)`.
 */
export function parseTaskRequest(body: unknown, amount: bigint): TaskRequest {
  const b = body as Record<string, unknown> | undefined;
  if (!b) throw new Error("body required");
  if (typeof b.spec !== "string" || b.spec.trim().length < 20) throw new Error("spec must be a string of at least 20 chars");

  const panel = b.panel;
  if (!Array.isArray(panel) || panel.length === 0 || panel.length > 7) throw new Error("panel must be 1..7 validator addresses");
  for (const member of panel) {
    if (typeof member !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(member)) throw new Error(`bad validator address: ${String(member)}`);
  }

  if (amount === 0n) throw new Error("amount required, in token base units");

  const deadline = BigInt(b.deadline ?? 0);
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  if (deadline < nowSec + 3600n) throw new Error("deadline must be at least one hour ahead (unix seconds)");

  return { spec: b.spec, specHash: keccak256(toHex(b.spec)), panel: panel as Address[], deadline, amount };
}

/**
 * The middleware settles *after* the handler responds, so the server cannot escrow with
 * money that has not arrived yet. It escrows from its own float and the settlement
 * reimburses it moments later; `maxPrice` bounds the float the service must carry.
 */
export async function createTask(cfg: Config, req: TaskRequest) {
  const pub = ensureReadOnly(cfg);
  const w = wallet(cfg);

  const balance = await pub.readContract({ address: cfg.token, abi: erc20Abi, functionName: "balanceOf", args: [w.account.address] });
  if (balance < req.amount) throw new Error(`float ${balance} is short of ${req.amount}; top the service wallet up`);

  const allowance = await pub.readContract({ address: cfg.token, abi: erc20Abi, functionName: "allowance", args: [w.account.address, cfg.registry] });
  if (allowance < req.amount) {
    const approveTx = await w.writeContract({ address: cfg.token, abi: erc20Abi, functionName: "approve", args: [cfg.registry, req.amount], chain: null });
    await pub.waitForTransactionReceipt({ hash: approveTx });
  }

  const tx = await w.writeContract({
    address: cfg.registry,
    abi: registryAbi,
    functionName: "createTaskERC20",
    args: [req.specHash, req.deadline, req.panel, cfg.token, req.amount],
    chain: null,
  });
  const receipt = await pub.waitForTransactionReceipt({ hash: tx, confirmations: 1 });

  let taskId: bigint | undefined;
  let amount = req.amount;
  for (const log of receipt.logs) {
    try {
      const decoded = decodeEventLog({ abi: registryAbi, data: log.data, topics: log.topics });
      if (decoded.eventName === "TaskCreated") {
        taskId = decoded.args.taskId;
        amount = decoded.args.amount;
      }
    } catch {
      // not ours
    }
  }
  if (taskId === undefined) throw new Error("TaskCreated not found in the receipt");

  // the event carries what the escrow actually took, which can be less than requested
  // (fee-on-transfer, or a price the quote clamped)
  return { taskId, tx, amount };
}

export async function isValidator(cfg: Config, who: string) {
  return ensureReadOnly(cfg).readContract({
    address: cfg.registry,
    abi: registryAbi,
    functionName: "isValidator",
    args: [who as Address],
  });
}
