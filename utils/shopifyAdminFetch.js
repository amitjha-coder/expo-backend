const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const shopifyAdminFetch = async (query, variables = {}, retries = 3) => {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(
        `https://${process.env.SHOPIFY_STORE}/admin/api/2024-10/graphql.json`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
          },
          body: JSON.stringify({ query, variables }),
        }
      );

      const json = await res.json();

      if (json.errors) {
        const errorMsg = json.errors.map(e => e.message).join(', ');
        
        if (errorMsg.toLowerCase().includes('throttled')) {
          console.warn(`[Shopify API] Throttled. Retrying in ${2000 * (i + 1)}ms... (Attempt ${i + 1}/${retries})`);
          await sleep(2000 * (i + 1));
          continue;
        }
        
        console.error("Admin API error:", errorMsg);
        throw new Error(`Admin API failed: ${errorMsg}`);
      }

      return json.data;
    } catch (err) {
      if (i < retries - 1 && (err.message.includes('fetch') || err.message.includes('network') || err.message.includes('Throttled'))) {
        console.warn(`[Shopify API] Network error/Throttled: ${err.message}. Retrying in ${2000 * (i + 1)}ms...`);
        await sleep(2000 * (i + 1));
        continue;
      }
      throw err;
    }
  }
  
  throw new Error("Admin API failed: Max retries exceeded due to throttling");
};
