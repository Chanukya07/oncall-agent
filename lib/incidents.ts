// Demo incidents shown on the page. No Node imports here: the browser loads this file.

export type DemoIncident = {
  id: string;
  title: string;
  customer: string;
  route: string;
  order: { items: { id: string; qty: number }[]; zip: string };
};

export const DEMO_INCIDENTS: DemoIncident[] = [
  {
    id: "removed-product",
    title: "Checkout fails for a saved cart",
    customer: "Priya's saved cart: 2 logo tees and a mug she added last month",
    route: "POST /api/shop/checkout",
    order: { items: [{ id: "tee-01", qty: 2 }, { id: "mug-01", qty: 1 }], zip: "94110" },
  },
  {
    id: "boston-zip",
    title: "Checkout fails for a Boston address",
    customer: "Sam orders a cap to ZIP 02139 in Cambridge, MA",
    route: "POST /api/shop/checkout",
    order: { items: [{ id: "cap-01", qty: 1 }], zip: "02139" },
  },
];
