// The live demo store's checkout. It runs the store's real (buggy) code, so the errors
// the on-call agent fixes are real production errors from this site.

import { runCheckout } from "@/lib/demo-shop.ts";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const order = await req.json().catch(() => null);
  const ok =
    order &&
    typeof order === "object" &&
    Array.isArray(order.items) &&
    order.items.length > 0 &&
    order.items.length <= 10 &&
    typeof order.zip === "string" &&
    /^\d{5}$/.test(order.zip) &&
    order.items.every((i: { id?: unknown; qty?: unknown }) => typeof i?.id === "string" && Number.isInteger(i?.qty) && (i.qty as number) > 0 && (i.qty as number) < 100);
  if (!ok) return Response.json({ error: "An order needs 1 to 10 items and a 5-digit ZIP code." }, { status: 400 });
  const r = runCheckout(order);
  if (r.ok) return Response.json(r.body);
  console.error(`[demo-store] ${r.error.stack}`);
  return Response.json({ error: r.error }, { status: 500 });
}
