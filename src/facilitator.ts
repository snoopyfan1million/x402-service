import { createPublicClient, createWalletClient, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Config } from "./app.ts";

/**
 * A deliberately small local facilitator, for chains with no public facilitator (anvil,
 * private nets). It is the same mechanism a real one uses: the payer signed an EIP-3009
 * `TransferWithAuthorization` offchain, so this side just submits it and pays the gas.
 *
 * The onchain token is the real judge of the signature: if the payload or its EIP-712
 * domain is wrong, `transferWithAuthorization` reverts and settlement fails.
 */
const tokenAbi = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)",
  "function name() view returns (string)",
  "function version() view returns (string)",
  "function balanceOf(address) view returns (uint256)",
]);

const authorizationTypes = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

type Payload = {
  payload: {
    signature: Hex;
    authorization: {
      from: `0x${string}`;
      to: `0x${string}`;
      value: string;
      validAfter: string;
      validBefore: string;
      nonce: Hex;
    };
  };
};

export function localFacilitator(cfg: Config) {
  const chain = {
    id: Number(cfg.network.split(":")[1]),
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
  } as const;

  const pub = createPublicClient({ chain, transport: http(cfg.rpcUrl) });
  const wallet = createWalletClient({ account: privateKeyToAccount(cfg.serverKey), chain, transport: http(cfg.rpcUrl) });

  return {
    async getSupported() {
      return {
        kinds: [{ x402Version: 2, scheme: "exact", network: cfg.network }],
        extensions: [],
        signers: { [cfg.network]: [wallet.account.address] },
      };
    },

    async verify(paymentPayload: unknown, requirements: { payTo: string; amount: string; asset: string }) {
      const auth = (paymentPayload as Payload).payload?.authorization;
      if (!auth) return { isValid: false, invalidReason: "malformed_payload" };
      if (auth.to.toLowerCase() !== requirements.payTo.toLowerCase()) return { isValid: false, invalidReason: "wrong_payto" };
      if (BigInt(auth.value) < BigInt(requirements.amount)) return { isValid: false, invalidReason: "underpaid" };

      const now = BigInt(Math.floor(Date.now() / 1000));
      if (now < BigInt(auth.validAfter)) return { isValid: false, invalidReason: "not_yet_valid" };
      if (now > BigInt(auth.validBefore)) return { isValid: false, invalidReason: "expired" };

      // Catching a bad signature here is cheaper than a reverted settle, but the token
      // is still the authority — see the doc comment above.
      const name = await pub.readContract({ address: cfg.token, abi: tokenAbi, functionName: "name" });
      const version = await pub.readContract({ address: cfg.token, abi: tokenAbi, functionName: "version" });
      const ok = await pub.verifyTypedData({
        address: auth.from,
        domain: { name, version, chainId: chain.id, verifyingContract: cfg.token },
        types: authorizationTypes,
        primaryType: "TransferWithAuthorization",
        message: {
          from: auth.from,
          to: auth.to,
          value: BigInt(auth.value),
          validAfter: BigInt(auth.validAfter),
          validBefore: BigInt(auth.validBefore),
          nonce: auth.nonce,
        },
        signature: (paymentPayload as Payload).payload.signature,
      });
      if (!ok) { console.log("[local facilitator] bad signature"); return { isValid: false, invalidReason: "bad_signature" }; }

      console.log("[local facilitator] verify ok, payer", auth.from);
      return { isValid: true, payer: auth.from };
    },

    async settle(paymentPayload: unknown, requirements: { network: string }) {
      const { authorization: auth, signature } = (paymentPayload as Payload).payload;
      try {
        const hash = await wallet.writeContract({
          address: cfg.token,
          abi: tokenAbi,
          functionName: "transferWithAuthorization",
          args: [
            auth.from,
            auth.to,
            BigInt(auth.value),
            BigInt(auth.validAfter),
            BigInt(auth.validBefore),
            auth.nonce,
            signature,
          ],
          chain: null,
        });
        const receipt = await pub.waitForTransactionReceipt({ hash });
        if (receipt.status !== "success") {
          return { success: false, errorReason: "reverted", transaction: hash, network: requirements.network, payer: auth.from };
        }
        console.log("[local facilitator] settled", hash);
        return { success: true, transaction: hash, network: requirements.network, payer: auth.from };
      } catch (err) {
        console.log("[local facilitator] settle error", (err as Error).message.slice(0, 200));
        return { success: false, errorReason: (err as Error).message.slice(0, 120), transaction: "0x", network: requirements.network, payer: auth.from };
      }
    },
  };
}
