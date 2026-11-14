// utils/shopifyClientFilter.js
import fetch from "node-fetch";

export async function shopifyClientFilter(query, variables = {}) {
  const res = await fetch(
    `https://${process.env.SHOPIFY_STORE}/api/2025-10/graphql.json`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Storefront-Access-Token":
          process.env.STOREFRONT_TOKEN,
      },
      body: JSON.stringify({ query, variables }),
    }
  );

  const json = await res.json();

  if (json.errors) {
    console.error("Storefront API error:", json.errors);
    throw new Error("Storefront API failed");
  }

  return json.data;
}
