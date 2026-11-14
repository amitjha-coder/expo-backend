import { Meilisearch } from 'meilisearch';
import dotenv from 'dotenv';
dotenv.config({ path: '../.env' }); // or whichever env file is used

const meiliClient = new Meilisearch({
  host: "http://127.0.0.1:7700",
  apiKey: process.env.MEILI_MASTER_KEY || "gHl_mhYJ4BMPtqjnbccrjV5oWIEX54-zHy_pIiR2y_w",
});

async function main() {
  console.log("Fetching documents from Meilisearch...");
  const limit = 1000;
  let offset = 0;
  let totalFixed = 0;
  let hasMore = true;

  while (hasMore) {
    const res = await meiliClient.index('products').getDocuments({ limit, offset });
    if (res.results.length === 0) {
      hasMore = false;
      break;
    }

    const updates = [];
    for (const doc of res.results) {
      if (!doc._vectors || !doc._vectors.default) {
        // Document is missing the vector field, so we must explicitly opt-out
        updates.push({
          id: doc.id,
          _vectors: { default: null }
        });
      }
    }

    if (updates.length > 0) {
      console.log(`Found ${updates.length} documents missing vectors. Patching...`);
      const task = await meiliClient.index('products').updateDocuments(updates);
      // Wait for task without relying on SDK methods
      await new Promise(r => setTimeout(r, 2000));
      totalFixed += updates.length;
    }

    offset += limit;
  }

  console.log(`\nFinished! Patched ${totalFixed} documents with null vectors.`);
  
  console.log("Now enabling the embedder settings safely...");
  try {
    const task = await meiliClient.index("products").updateSettings({
      embedders: {
        default: { source: 'userProvided', dimensions: 512 }
      }
    });
    // Wait for task without relying on SDK methods
    await new Promise(r => setTimeout(r, 2000));
    console.log("Embedder 'default' configured successfully!");
  } catch (err) {
    console.error("Failed to configure embedder:", err.message);
  }

  process.exit(0);
}

main().catch(console.error);
