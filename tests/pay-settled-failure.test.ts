import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { generatePrivateKey } from "viem/accounts";

// A real local upstream that behaves like suite services. Paths:
//   /buy/missing   x402 v2, settles first, then cannot serve the request (404 + receipt)
//   /buy/rejected  x402 v2, settles only on success: the route rejects it (400, no receipt)
//   /buy/ok        x402 v2, serves the request and settles (200 + receipt)
//   /buy/pricey    x402 v2, costs more than MAX_PER_CALL_USD
//   /v1/buy/ok     an upstream still on x402 v1 (X-PAYMENT / X-PAYMENT-RESPONSE)
const paid: string[] = [];
const signedAmounts: string[] = [];

function requirementV2(path: string) {
  return {
    scheme: "exact",
    network: "eip155:84532",
    amount: path.endsWith("/pricey") ? "90000" : "10000",
    asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    payTo: "0x40252CFDF8B20Ed757D61ff157719F33Ec332402",
    maxTimeoutSeconds: 120,
    extra: { name: "USDC", version: "2" },
  };
}

function requirementV1(req: IncomingMessage) {
  return {
    scheme: "exact",
    network: "base-sepolia",
    maxAmountRequired: "10000",
    resource: `http://${req.headers.host}${req.url}`,
    description: "test item",
    mimeType: "application/json",
    payTo: "0x40252CFDF8B20Ed757D61ff157719F33Ec332402",
    maxTimeoutSeconds: 120,
    asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    extra: { name: "USDC", version: "2" },
  };
}

const upstream = createServer((req, res) => {
  const path = String(req.url);
  if (path.startsWith("/v1/")) {
    if (!req.headers["x-payment"]) {
      res.writeHead(402, { "content-type": "application/json" });
      res.end(JSON.stringify({ x402Version: 1, error: "X-PAYMENT header is required", accepts: [requirementV1(req)] }));
      return;
    }
    paid.push(path);
    const receipt = { success: true, network: "base-sepolia", transaction: "0xv1settled", payer: "0xpayer" };
    res.writeHead(200, {
      "content-type": "application/json",
      "x-payment-response": Buffer.from(JSON.stringify(receipt)).toString("base64"),
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  const signature = req.headers["payment-signature"];
  if (!signature) {
    const required = {
      x402Version: 2,
      error: "PAYMENT-SIGNATURE header is required",
      resource: { url: `http://${req.headers.host}${path}`, description: "test item", mimeType: "application/json" },
      accepts: [requirementV2(path)],
    };
    res.writeHead(402, { "content-type": "application/json", "payment-required": encodePaymentRequiredHeader(required as never) });
    res.end(JSON.stringify(required));
    return;
  }
  paid.push(path);
  signedAmounts.push(decodePaymentSignatureHeader(String(signature)).accepted.amount);
  const receipt = encodePaymentResponseHeader({
    success: true,
    network: "eip155:84532",
    transaction: "0xsettled",
    payer: "0xpayer",
  } as never);
  if (path.endsWith("/missing")) {
    res.writeHead(404, { "content-type": "application/json", "payment-response": receipt });
    res.end(JSON.stringify({ error: "SKU_NOT_FOUND" }));
  } else if (path.endsWith("/rejected")) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "INVALID_SKU" }));
  } else {
    res.writeHead(200, { "content-type": "application/json", "payment-response": receipt });
    res.end(JSON.stringify({ ok: true, sku: path.split("/").pop() }));
  }
});
await new Promise<void>((ok) => upstream.listen(0, "127.0.0.1", ok));
const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
after(() => upstream.close());

const dir = mkdtempSync(join(tmpdir(), "x402-mcp-commerce-"));
const registry = join(dir, "tools.json");
const tool = (name: string, path: string) => ({
  name,
  description: "test",
  upstream: "test-upstream",
  baseUrl,
  method: "GET",
  path,
  price: "$0.01",
  input: { sku: { type: "string", required: true } },
});
writeFileSync(
  registry,
  JSON.stringify({
    defaults: { rail: "evm", timeoutMs: 10000 },
    tools: [tool("buy_item", "/buy/{sku}"), tool("buy_item_v1", "/v1/buy/{sku}")],
  }),
);
process.env.X402_TOOLS_CONFIG = registry;
process.env.PRIVATE_KEY = generatePrivateKey(); // throwaway key, signs offline, holds nothing
process.env.MAX_SESSION_USD = "1";
process.env.MAX_PER_CALL_USD = "0.05";

const { getTool } = await import("../src/config.js");
const { callTool } = await import("../src/pay.js");
const { report } = await import("../src/wallet.js");

test("a payment that settled but whose request then failed still counts against the caps and the ledger", async () => {
  const before = report().spent;
  await assert.rejects(callTool(getTool("buy_item")!, { sku: "missing" }), (e: Error & { code?: string; status?: number }) => {
    assert.equal(e.status, 404);
    assert.match(e.message, /settled/i);
    return true;
  });
  assert.equal(paid.filter((p) => p === "/buy/missing").length, 1, "the upstream was paid exactly once");
  const state = report();
  assert.equal(Number((state.spent.usd - before.usd).toFixed(6)), 0.01);
  assert.equal(state.spent.calls - before.calls, 1);
  assert.equal(state.ledger.at(-1)!.transaction, "0xsettled");
});

test("a request the upstream rejected without settling is not counted", async () => {
  const before = report().spent;
  await assert.rejects(callTool(getTool("buy_item")!, { sku: "rejected" }), (e: Error & { status?: number }) => {
    assert.equal(e.status, 400);
    assert.match(e.message, /no payment was settled/i);
    return true;
  });
  assert.equal(paid.filter((p) => p === "/buy/rejected").length, 1, "the signed payment was sent once");
  assert.equal(report().spent.calls, before.calls);
  assert.equal(report().spent.usd, before.usd);
});

test("a paid x402 v2 call returns the artifact and the PAYMENT-RESPONSE receipt", async () => {
  const before = report().spent;
  const result = await callTool(getTool("buy_item")!, { sku: "ok" });
  assert.equal(result.paid, true);
  assert.deepEqual(result.rail, { requested: "evm", used: "evm" });
  assert.deepEqual(result.artifact, { ok: true, sku: "ok" });
  assert.equal(result.receipt?.transaction, "0xsettled");
  assert.deepEqual(result.price, { usd: 0.01, atomic: "10000", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" });
  assert.equal(signedAmounts.at(-1), "10000");
  assert.equal(report().spent.calls - before.calls, 1);
});

test("the per-call cap is checked on the requirement's amount before anything is signed", async () => {
  const before = report().spent;
  await assert.rejects(callTool(getTool("buy_item")!, { sku: "pricey" }), { code: "PER_CALL_CAP" });
  assert.equal(paid.filter((p) => p === "/buy/pricey").length, 0, "no payment reached the upstream");
  assert.equal(report().spent.calls, before.calls);
});

test("an upstream still on x402 v1 is paid with X-PAYMENT and its receipt is read", async () => {
  const result = await callTool(getTool("buy_item_v1")!, { sku: "ok" });
  assert.equal(result.paid, true);
  assert.equal(result.receipt?.transaction, "0xv1settled");
  assert.equal(result.price?.atomic, "10000");
  assert.equal(paid.filter((p) => p === "/v1/buy/ok").length, 1);
});
