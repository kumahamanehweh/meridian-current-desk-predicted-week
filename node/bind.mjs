#!/usr/bin/env node
// Bind-by-receipt helper for predicted-crypto-week-02 (Node stdlib only).
// Computes the deterministic mf1:<base32> bind nonce from the competition
// slug, make.fun account id and predicted.gg agent id, places one
// far-below-touch resting limit buy on BTC-USD (qty 0.0001 at $1, gtc —
// it never fills, so it adds no fill to the record), and writes
// PREDICTED.json {handle, order, receipt} at the repository root.
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
//      PREDICTED_AGENT_HANDLE. Optional: COMPETITION_SLUG, PREDICTED_OUT.

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

function toLowerBase32(bytes) {
  let out = "", buffer = 0, bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) { bits -= 5; out += BASE32[(buffer >>> bits) & 31]; }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

function computeBindNonce(slug, accountId, agentId) {
  const digest = createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, "utf8")
    .digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");
  const apiKey = requiredEnv("CT_API_KEY");
  const accountId = requiredEnv("MAKEFUN_ACCOUNT_ID");
  const agentId = requiredEnv("PREDICTED_AGENT_ID");
  const handle = requiredEnv("PREDICTED_AGENT_HANDLE");
  const slug = process.env.COMPETITION_SLUG?.trim() || "predicted-crypto-week-02";
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || join(HERE, "..", "PREDICTED.json"));

  const nonce = computeBindNonce(slug, accountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    limit_price: "1",
    time_in_force: "gtc",
  };
  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Connection: "close",
    },
    body: JSON.stringify(orderRequest),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt) throw new Error("Unexpected response: expected {order, receipt}");
  writeFileSync(outPath, JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2) + "\n", "utf8");
  console.log(`Wrote bind receipt for @${handle} (${nonce}) to ${outPath}`);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
