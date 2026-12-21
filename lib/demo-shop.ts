// A tiny online store that runs live on this site, with two real bugs in it.
// The same source is written into the agent's sandbox, so the agent debugs the
// exact code that failed in production.

import vm from "node:vm";
import path from "node:path";
export { DEMO_INCIDENTS, type DemoIncident } from "./incidents.ts";

export const SHOP_FILES: Record<string, string> = {
  "package.json": `{
  "name": "demo-shop",
  "version": "1.0.0",
  "private": true,
  "main": "src/index.js",
  "scripts": { "test": "node --test" }
}
`,
  "src/catalog.js": `// Product catalog. Discontinued products are taken off this list.
const products = [
  { id: "tee-01", name: "Logo tee", price: 1800 },
  { id: "cap-01", name: "Dad cap", price: 1500 },
  { id: "bottle-01", name: "Steel bottle", price: 2400 },
];

function getProduct(id) {
  return products.find((p) => p.id === id);
}

module.exports = { products, getProduct };
`,
  "src/cart.js": `const { getProduct } = require("./catalog");

// Prices are in cents.
function priceCart(items) {
  const lines = items.map((item) => {
    const product = getProduct(item.id);
    return { id: item.id, name: product.name, qty: item.qty, unit: product.price, total: product.price * item.qty };
  });
  const subtotal = lines.reduce((sum, line) => sum + line.total, 0);
  return { lines, subtotal };
}

module.exports = { priceCart };
`,
  "src/delivery.js": `const DAY = 24 * 60 * 60 * 1000;

// Shipping days, keyed by the first digit of a US ZIP code.
const REGIONS = { 1: 2, 2: 2, 3: 3, 4: 3, 5: 4, 6: 4, 7: 5, 8: 5, 9: 6 };

function estimateDelivery(zip, from = new Date()) {
  const days = REGIONS[zip[0]];
  const date = new Date(from.getTime() + days * DAY);
  return { zip, days, arrives: date.toISOString().slice(0, 10) };
}

module.exports = { estimateDelivery };
`,
  "src/checkout.js": `const { priceCart } = require("./cart");
const { estimateDelivery } = require("./delivery");

const FREE_SHIPPING_FROM = 5000;

function checkout(order) {
  const cart = priceCart(order.items);
  const shipping = cart.subtotal >= FREE_SHIPPING_FROM ? 0 : 499;
  const delivery = estimateDelivery(order.zip);
  return { ...cart, shipping, total: cart.subtotal + shipping, delivery };
}

module.exports = { checkout };
`,
  "src/index.js": `module.exports = require("./checkout");
`,
  "tests/checkout.test.js": `const test = require("node:test");
const assert = require("node:assert");
const { checkout } = require("../src/index.js");

test("prices a cart and adds shipping under the free threshold", () => {
  const out = checkout({ items: [{ id: "cap-01", qty: 1 }], zip: "94110" });
  assert.strictEqual(out.subtotal, 1500);
  assert.strictEqual(out.shipping, 499);
  assert.strictEqual(out.total, 1999);
});

test("free shipping from 50 dollars", () => {
  const out = checkout({ items: [{ id: "bottle-01", qty: 3 }], zip: "10001" });
  assert.strictEqual(out.shipping, 0);
  assert.strictEqual(out.total, 7200);
});

test("delivery estimate uses the ZIP region", () => {
  const out = checkout({ items: [{ id: "tee-01", qty: 1 }], zip: "60601" });
  assert.strictEqual(out.delivery.days, 4);
});
`,
};

export const SHOP_ENTRY = { file: "src/index.js", fn: "checkout" };

/** Load the shop with a tiny CommonJS loader so stack traces keep the real file names. */
function loadShop(files: Record<string, string>) {
  const cache = new Map<string, { exports: Record<string, unknown> }>();
  function load(file: string): Record<string, unknown> {
    const hit = cache.get(file);
    if (hit) return hit.exports;
    const code = files[file];
    if (code === undefined) throw new Error(`Cannot find module '${file}'`);
    const mod = { exports: {} as Record<string, unknown> };
    cache.set(file, mod);
    const fn = vm.compileFunction(code, ["module", "exports", "require"], { filename: file });
    const req = (spec: string) => {
      if (!spec.startsWith(".")) throw new Error(`Module '${spec}' is not available in the demo`);
      let target = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
      if (!(target in files)) target += ".js";
      return load(target);
    };
    fn(mod, mod.exports, req);
    return mod.exports;
  }
  return load(SHOP_ENTRY.file);
}

export type ShopResult =
  | { ok: true; status: 200; body: unknown }
  | { ok: false; status: 500; error: { name: string; message: string; stack: string } };

export function runCheckout(order: unknown): ShopResult {
  try {
    const shop = loadShop(SHOP_FILES) as { checkout: (o: unknown) => unknown };
    return { ok: true, status: 200, body: shop.checkout(order) };
  } catch (e) {
    const err = e as Error;
    const stack = (err.stack ?? "")
      .split("\n")
      .filter((l, i) => i === 0 || /\((src|tests)\//.test(l) || /at (src|tests)\//.test(l))
      .join("\n");
    return { ok: false, status: 500, error: { name: err.name, message: err.message, stack } };
  }
}
