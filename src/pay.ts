/**
 * Calling an upstream x402 route and paying for it — with the agent choosing
 * the payment rail.
 *
 * Suite services answer an unpaid request with a dual-rail 402: `accepts` holds
 * one entry for USDC on Base (EVM, EIP-3009) and one for USDC on Solana (SPL
 * transferChecked). This module decides which entry to sign:
 *
 *   rail = "evm"     always take the EVM entry; fail if the upstream has none
 *   rail = "solana"  always take the Solana entry; fail if the upstream has none
 *   rail = "auto"    prefer a rail this process actually holds a key for,
 *                    EVM first
 *
 * The rail comes from `X402_RAIL` (server-wide), the registry's `defaults.rail`,
 * the tool's own `rail` field, `X402_RAIL_<TOOL>`, or a `rail` argument on the
 * individual tool call — later wins. So an agent can run mostly on Solana and
 * still route one particular merchant over Base.
 *
 * Payments are made with the official x402 client (`@x402/fetch`'s `x402Client`
 * with the `exact` EVM and SVM schemes). It speaks x402 v2 (`PAYMENT-REQUIRED` /
 * `PAYMENT-SIGNATURE` / `PAYMENT-RESPONSE`, CAIP-2 networks) and still pays an
 * upstream that has not moved off v1 (`X-PAYMENT`, `base-sepolia`). The spending
 * caps run in the client's `onBeforePaymentCreation` hook, on the amount of the
 * requirement that is about to be signed, so nothing over the caps is ever signed.
 *
 * Every call returns the upstream artifact *and* the decoded payment receipt,
 * so an MCP tool result is self-describing: what you bought and what it cost.
 */
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import {
  x402Client,
  x402HTTPClient,
  type PaymentRequired,
  type PaymentRequirements,
} from "@x402/fetch";
import { registerExactSvmScheme } from "@x402/svm/exact/client";
import { buildUrl, type Rail, type ToolDef } from "./config.js";
import { solanaRpcUrl, solanaSigner } from "./solana.js";
import {
  CapExceeded,
  assertWithinCaps,
  availableRails,
  evmAccount,
  priceUsd,
  record,
  type Reservation,
} from "./wallet.js";

export interface CallResult {
  tool: string;
  upstream: string;
  resource: string;
  paid: boolean;
  /** Requested rail, and the one actually used. */
  rail: { requested: Rail; used: "evm" | "solana" | null };
  /** The upstream response body — the purchased artifact. */
  artifact: unknown;
  /** Decoded PAYMENT-RESPONSE (or a v1 upstream's X-PAYMENT-RESPONSE), when the call was paid. */
  receipt: Record<string, unknown> | null;
  /** What the upstream 402 asked for, so the agent can see the price it paid. */
  price: { usd: number | null; atomic: string | null; asset: string | null } | null;
}

export class UpstreamError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/** v1 EVM network names, for upstreams that still speak x402 v1. */
const V1_EVM_NETWORKS = ["base-sepolia", "base"] as const;

function isSolana(network: string): boolean {
  return network.startsWith("solana");
}

function isEvm(network: string): boolean {
  return network.startsWith("eip155:") || (V1_EVM_NETWORKS as readonly string[]).includes(network);
}

/** USDC atomic amount of a requirement: `amount` (v2), or `maxAmountRequired` from a v1 upstream. */
function atomicAmount(requirement: PaymentRequirements): string | null {
  const r = requirement as PaymentRequirements & { maxAmountRequired?: string };
  const v = r.amount ?? r.maxAmountRequired;
  return v == null ? null : String(v);
}

/** USD value of a requirement's amount (USDC, 6 decimals unless `extra.decimals` says otherwise). */
function amountUsdOf(requirement: PaymentRequirements): number {
  const decimals = Number((requirement.extra as { decimals?: number } | undefined)?.decimals ?? 6);
  return Number(atomicAmount(requirement)) / 10 ** decimals;
}

function sameRequirement(a: PaymentRequirements, b: PaymentRequirements): boolean {
  return a.scheme === b.scheme && a.network === b.network && a.payTo === b.payTo && a.asset === b.asset;
}

/** Resolve the rail for this call: explicit argument beats tool config beats default. */
export function resolveRail(tool: ToolDef, override?: unknown): Rail {
  const o = typeof override === "string" ? override : undefined;
  if (o === "evm" || o === "solana" || o === "auto") return o;
  return tool.rail ?? "auto";
}

/** Pick the `accepts` entry matching the chosen rail. Throws when it isn't offered. */
function pickRequirement(accepts: PaymentRequirements[], rail: Rail, tool: string): PaymentRequirements {
  const exact = (list: PaymentRequirements[]) => list.find((a) => a.scheme === "exact");
  const evm = accepts.filter((a) => isEvm(a.network) && a.scheme === "exact");
  const svm = accepts.filter((a) => isSolana(a.network) && a.scheme === "exact");

  if (rail === "evm") {
    if (!evm.length) {
      throw new UpstreamError(502, "RAIL_UNAVAILABLE", `${tool}: upstream does not accept an EVM rail (offered: ${accepts.map((a) => a.network).join(", ")})`);
    }
    return exact(evm)!;
  }
  if (rail === "solana") {
    if (!svm.length) {
      throw new UpstreamError(502, "RAIL_UNAVAILABLE", `${tool}: upstream does not accept a Solana rail (offered: ${accepts.map((a) => a.network).join(", ")})`);
    }
    return exact(svm)!;
  }

  // auto: take a rail we hold a key for, EVM first.
  const held = availableRails();
  if (held.includes("evm") && evm.length) return exact(evm)!;
  if (held.includes("solana") && svm.length) return exact(svm)!;
  throw new UpstreamError(
    402,
    "NO_USABLE_RAIL",
    `${tool}: upstream offers ${accepts.map((a) => a.network).join(", ")} but this agent holds keys for ${held.join(", ") || "no rail"}`,
  );
}

/** The settlement receipt: `PAYMENT-RESPONSE` (v2) or `X-PAYMENT-RESPONSE` (v1 upstream). */
function decodeReceipt(http: x402HTTPClient, res: Response): Record<string, unknown> | null {
  const h = res.headers.get("payment-response") ?? res.headers.get("x-payment-response");
  if (!h) return null;
  try {
    return http.getPaymentSettleResponse((name) => res.headers.get(name)) as unknown as Record<string, unknown>;
  } catch {
    return { raw: h };
  }
}

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Execute one tool call against its upstream.
 *
 * Free routes are fetched directly. Paid routes are probed first (an unpaid
 * request), so the real price from the upstream's 402 — not the registry's
 * hint — is what the spending caps are checked against. Only then is the
 * payment signed and the request retried.
 */
export async function callTool(tool: ToolDef, args: Record<string, unknown>, railOverride?: unknown): Promise<CallResult> {
  const rail = resolveRail(tool, railOverride);
  const { url, body } = buildUrl(tool, args);
  const timeoutMs = Number(process.env.X402_TIMEOUT_MS || 20_000);

  const init: RequestInit = {
    method: tool.method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  };

  // 1. Unpaid probe. A free route answers 200 here and we are done.
  let probe: Response;
  try {
    probe = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new UpstreamError(502, "UPSTREAM_UNREACHABLE", `${tool.name}: cannot reach ${tool.baseUrl} — ${(e as Error).message}`);
  }

  if (probe.status !== 402) {
    const artifact = await readBody(probe);
    if (!probe.ok) {
      throw new UpstreamError(probe.status, "UPSTREAM_ERROR", `${tool.name}: upstream returned ${probe.status} — ${JSON.stringify(artifact).slice(0, 300)}`);
    }
    return {
      tool: tool.name,
      upstream: tool.upstream,
      resource: url,
      paid: false,
      rail: { requested: rail, used: null },
      artifact,
      receipt: null,
      price: null,
    };
  }

  // 2. Paid. Read the challenge (PAYMENT-REQUIRED header, or a v1 body) and pick the rail.
  const probeBody = await readBody(probe);
  const http = new x402HTTPClient(new x402Client());
  let paymentRequired: PaymentRequired;
  try {
    paymentRequired = http.getPaymentRequiredResponse((name) => probe.headers.get(name), probeBody);
  } catch {
    throw new UpstreamError(502, "MALFORMED_CHALLENGE", `${tool.name}: upstream returned 402 without an x402 PaymentRequired`);
  }
  const accepts = Array.isArray(paymentRequired?.accepts) ? paymentRequired.accepts : [];
  if (!accepts.length) {
    throw new UpstreamError(502, "MALFORMED_CHALLENGE", `${tool.name}: upstream returned 402 with no accepts[]`);
  }

  const requirement = pickRequirement(accepts, rail, tool.name);
  const used: "evm" | "solana" = isSolana(requirement.network) ? "solana" : "evm";
  const amountUsd = amountUsdOf(requirement);

  // 3. Build a client that can sign only the chosen entry, with the caps in its
  //    before-payment hook: they are checked against the amount of the very
  //    requirement that is about to be signed, and a refusal aborts the payment.
  const client = new x402Client();
  let payerAddress: string | null = null;
  if (used === "solana") {
    let signer: Awaited<ReturnType<typeof solanaSigner>>;
    try {
      signer = await solanaSigner();
    } catch (e) {
      throw new UpstreamError(501, "SOLANA_PAYMENT_FAILED", `${tool.name}: ${(e as Error).message}`);
    }
    if (!signer) {
      throw new UpstreamError(
        401,
        "NO_WALLET",
        `${tool.name}: SOLANA_PRIVATE_KEY is not set, so the Solana rail cannot be used. ` +
          `Set X402_RAIL_${tool.name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}=evm to pay this tool on Base instead.`,
      );
    }
    if (!(requirement.extra as { feePayer?: string } | undefined)?.feePayer) {
      throw new UpstreamError(
        502,
        "SOLANA_PAYMENT_FAILED",
        `${tool.name}: the upstream's Solana payment requirement has no extra.feePayer — without a fee payer the agent would need SOL for gas`,
      );
    }
    payerAddress = signer.address;
    registerExactSvmScheme(client, { signer, rpcUrl: solanaRpcUrl(requirement.network) });
  } else {
    const account = evmAccount();
    if (!account) {
      throw new UpstreamError(401, "NO_WALLET", `${tool.name}: PRIVATE_KEY is not set, so nothing can be paid for`);
    }
    payerAddress = account.address;
    registerExactEvmScheme(client, { signer: account });
  }
  // Pin the client to the exact entry chosen above, so it cannot silently pay
  // a different rail than the one the agent asked for.
  client.registerPolicy((_version, reqs) => reqs.filter((r) => sameRequirement(r, requirement)));
  // The caps below are this agent's spend controls; keep the client's asset
  // allowlist (USDC and other known assets only) but not its own $1 default cap.
  client.setSpendControls({ maxAmountPerPayment: false });

  let hold: Reservation | null = null;
  let capError: CapExceeded | null = null;
  client.onBeforePaymentCreation(async ({ selectedRequirements }) => {
    const usd = amountUsdOf(selectedRequirements);
    try {
      hold = assertWithinCaps(tool.name, Number.isFinite(usd) ? usd : priceUsd(tool.price));
    } catch (e) {
      if (e instanceof CapExceeded) {
        capError = e;
        return { abort: true, reason: e.message };
      }
      throw e;
    }
  });

  try {
    // 4. Sign the payment for the chosen rail and retry with it.
    let paymentHeaders: Record<string, string>;
    try {
      paymentHeaders = http.encodePaymentSignatureHeader(await client.createPaymentPayload(paymentRequired));
    } catch (e) {
      if (capError) throw capError;
      throw new UpstreamError(
        used === "solana" ? 501 : 502,
        used === "solana" ? "SOLANA_PAYMENT_FAILED" : "PAYMENT_FAILED",
        `${tool.name}: could not sign the ${used === "solana" ? "Solana" : "EVM"} payment — ${(e as Error).message}`,
      );
    }

    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string> | undefined), ...paymentHeaders },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new UpstreamError(502, "PAYMENT_FAILED", `${tool.name}: paying ${url} on ${used === "solana" ? "Solana" : "Base"} failed — ${(e as Error).message}`);
    }

    const artifact = await readBody(res);
    const receipt = decodeReceipt(http, res);
    // Suite services on x402 v2 settle only after the route answered below 400,
    // so a 4xx normally comes back without a receipt and costs nothing. A route
    // that settles before it runs (or a v1 upstream) can still answer 4xx/5xx
    // after the money moved. The receipt header is the proof: count the spend
    // whenever it says settled, not only on a 2xx.
    const settled = receipt?.success === true;
    const spentNow = Number.isFinite(amountUsd) ? amountUsd : 0;
    if (res.ok || settled) {
      (hold as Reservation | null)?.release();
      record({
        at: new Date().toISOString(),
        tool: tool.name,
        upstream: tool.upstream,
        resource: url,
        rail: used,
        network: String(receipt?.network ?? requirement.network),
        amountUsd: spentNow,
        transaction: (receipt?.transaction as string) || null,
        payer: (receipt?.payer as string) ?? payerAddress,
      });
    }
    if (!res.ok) {
      const paidNote = settled
        ? ` The payment had already settled ($${spentNow} on ${used}, transaction ${String(receipt?.transaction ?? "unknown")}) and is counted in spending_report.`
        : " No payment was settled.";
      throw new UpstreamError(
        res.status,
        "UPSTREAM_ERROR",
        `${tool.name}: upstream returned ${res.status} after payment: ${JSON.stringify(artifact).slice(0, 300)}.${paidNote}`,
      );
    }

    return {
      tool: tool.name,
      upstream: tool.upstream,
      resource: url,
      paid: true,
      rail: { requested: rail, used },
      artifact,
      receipt,
      price: {
        usd: Number.isFinite(amountUsd) ? Number(amountUsd.toFixed(6)) : null,
        atomic: atomicAmount(requirement),
        asset: requirement.asset,
      },
    };
  } finally {
    (hold as Reservation | null)?.release();
  }
}

export { CapExceeded };
