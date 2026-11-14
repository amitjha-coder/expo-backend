import { syncSingleProduct } from '../utils/shopifySync.js';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

async function run() {
  const storeUrl = process.env.SHOPIFY_STORE || process.env.SHOPIFYSTORE;
  const token = process.env.STOREFRONT_TOKEN || process.env.SHOPIFY_STOREFRONT_TOKEN;
  const handles = ['paschim-vihar', 'lajpat-nagar-store'];

  for (const handle of handles) {
    console.log(`\nFetching products for collection: ${handle}`);
    let hasNextPage = true;
    let endCursor = null;
    let count = 0;

    while (hasNextPage) {
      const query = `
        query {
          collection(handle: "${handle}") {
            products(first: 50${endCursor ? `, after: "${endCursor}"` : ''}) {
              pageInfo { hasNextPage endCursor }
              edges { node { id } }
            }
          }
        }
      `;

      try {
        const res = await fetch(`https://${storeUrl}/api/2024-10/graphql.json`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Shopify-Storefront-Access-Token": token },
          body: JSON.stringify({ query })
        });
        
        const json = await res.json();
        const connection = json?.data?.collection?.products;
        if (!connection) break;

        const productIds = connection.edges.map(e => e.node.id);
        
        for (const pid of productIds) {
          try {
            await syncSingleProduct(pid);
            count++;
            console.log(`[${count}] Synced product ${pid}`);
          } catch(e) {
            console.error(`Failed to sync product ${pid}:`, e.message);
          }
        }

        hasNextPage = connection.pageInfo.hasNextPage;
        endCursor = connection.pageInfo.endCursor;
      } catch (err) {
        console.error("GraphQL request failed:", err.message);
        break;
      }
    }
    console.log(`Finished syncing ${count} products for ${handle}`);
  }
}

run().catch(console.error).finally(() => process.exit(0));
