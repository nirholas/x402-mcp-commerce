/**
 * The agent's Solana signer, for paying an upstream x402 route on the SOLANA rail.
 *
 * The EVM rail signs EIP-3009 typed data and needs nothing but a viem account.
 * Solana is different: the payment is an SPL `transferChecked` transaction that
 * has to be *built* before the agent can sign it — resolving both token
 * accounts and setting the facilitator's fee payer (`extra.feePayer` in the
 * upstream's 402). The official `ExactSvmScheme` from `@x402/svm` does that
 * construction (see `src/pay.ts`); this module only turns `SOLANA_PRIVATE_KEY`
 * into the `@solana/kit` signer it needs.
 *
 * Because the facilitator's fee payer pays the network fee, the agent's wallet
 * needs USDC and no SOL at all.
 */
import { createKeyPairSignerFromBytes, type KeyPairSigner } from "@solana/kit";

/**
 * Load the agent's Solana keypair from env as a `@solana/kit` signer.
 * Accepts the 64-byte secret key as base58 or as a JSON byte array (the
 * `solana-keygen` file format). Returns null when no key is configured.
 */
export async function solanaSigner(): Promise<KeyPairSigner | null> {
  const raw = process.env.SOLANA_PRIVATE_KEY?.trim();
  if (!raw) return null;
  let bytes: Uint8Array;
  try {
    bytes = raw.startsWith("[") ? Uint8Array.from(JSON.parse(raw) as number[]) : decodeBase58(raw);
  } catch (e) {
    throw new Error(`SOLANA_PRIVATE_KEY is not a valid base58 or JSON-array secret key: ${(e as Error).message}`);
  }
  if (bytes.length !== 64) {
    throw new Error(`SOLANA_PRIVATE_KEY must be a 64-byte secret key (got ${bytes.length} bytes)`);
  }
  try {
    return await createKeyPairSignerFromBytes(bytes);
  } catch (e) {
    throw new Error(`SOLANA_PRIVATE_KEY is not a valid Solana secret key: ${(e as Error).message}`);
  }
}

/**
 * RPC the Solana scheme uses to build a payment on `network` (CAIP-2 or a v1
 * name). Unset, `@x402/svm` uses the cluster's public RPC, which is heavily
 * rate limited.
 */
export function solanaRpcUrl(network: string): string | undefined {
  const devnet = network === "solana-devnet" || network === "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
  return (devnet ? process.env.SOLANA_DEVNET_RPC_URL : process.env.SOLANA_RPC_URL)?.trim() || undefined;
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Minimal base58 decode — avoids pulling a dependency in for one function. */
function decodeBase58(s: string): Uint8Array {
  let num = 0n;
  for (const ch of s) {
    const i = B58.indexOf(ch);
    if (i < 0) throw new Error(`invalid base58 character "${ch}"`);
    num = num * 58n + BigInt(i);
  }
  const bytes: number[] = [];
  while (num > 0n) {
    bytes.unshift(Number(num & 0xffn));
    num >>= 8n;
  }
  for (const ch of s) {
    if (ch !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}
