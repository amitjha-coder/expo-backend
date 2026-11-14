import fetch from "node-fetch";

export const shopifyFetch = async (query, variables = {}) => {
  try {
    const res = await fetch(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2024-10/graphql.json`,
      {
        method: "POST",
        headers: {
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query, variables }),
      }
    );

    const json = await res.json();

    // 🔴 Log Shopify errors but DO NOT crash the server
    if (json.errors) {
      console.error("Shopify GraphQL Errors:", json.errors);
      return null;
    }

    if (!res.ok) {
      console.error("Shopify HTTP Error:", res.status, json);
      return null;
    }

    return json.data;
  } catch (err) {
    console.error("Shopify Fetch Failed:", err.message);
    return null;
  }
};
