import { prisma } from '../utils/prisma.js';
import { Meilisearch } from 'meilisearch';
import fetch from 'node-fetch';
import { generateImageEmbedding } from '../utils/ai.js';
import dotenv from 'dotenv';
dotenv.config();

const meiliClient = new Meilisearch({
  host: "http://127.0.0.1:7700",
  apiKey: process.env.MEILI_MASTER_KEY || "gHl_mhYJ4BMPtqjnbccrjV5oWIEX54-zHy_pIiR2y_w",
});

async function main() {
  console.log("Connecting to PostgreSQL...");
  const products = await prisma.product.findMany({ where: { isVisible: true } });

  console.log(`Found ${products.length} products. Configuring Meilisearch...`);

  // 1. Configure Meilisearch for Vector Search
  try {
    await meiliClient.updateExperimentalFeatures({ vectorStore: true });
    await meiliClient.index('products').updateSettings({
      embedders: {
        default: {
          source: 'userProvided',
          dimensions: 512, // CLIP output dimension
        }
      }
    });
    console.log("Meilisearch vector search enabled successfully.");
  } catch (err) {
    console.error("Warning: Failed to update Meilisearch settings (is it v1.12+?):", err.message);
  }

  // 2. Process each product
  let successCount = 0;
  for (let i = 0; i < products.length; i++) {
    const product = products[i];
    console.log(`[${i + 1}/${products.length}] Processing product: ${product.title}`);

    // Find a valid image URL
    let imageUrl = null;
    if (product.media?.edges?.length > 0) {
      imageUrl = product.media.edges.find(e => e.node?.image?.url)?.node?.image?.url;
    } else if (Array.isArray(product.media)) {
      imageUrl = product.media.find(m => m?.image?.url)?.image?.url || product.media.find(m => m.url)?.url;
    } else if (typeof product.image === 'string') {
      imageUrl = product.image;
    }

    if (!imageUrl) {
      console.log(`  -> Skipped (No valid image found). Nulling vector to satisfy Meilisearch requirements.`);
      try {
        await meiliClient.index('products').updateDocuments([{
          id: product.id,
          _vectors: { default: null }
        }]);
      } catch (e) {}
      continue;
    }

    try {
      // Download the image
      const response = await fetch(imageUrl);
      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      // Generate embedding
      const embedding = await generateImageEmbedding(buffer);

      await prisma.product.update({
        where: { id: product.id },
        data: { imageEmbedding: embedding }
      });

      // Prepare Meilisearch Document
      const meiliDoc = {
        id: product.id,
        title: product.title,
        handle: product.handle,
        _vectors: {
          default: embedding
        }
      };

      await meiliClient.index('products').updateDocuments([meiliDoc]);
      console.log(`  -> Successfully backfilled vector!`);
      successCount++;
    } catch (err) {
      console.error(`  -> Failed to process image:`, err.message);
      // Nullify vector on failure as well
      try {
        await meiliClient.index('products').updateDocuments([{
          id: product.id,
          _vectors: { default: null }
        }]);
      } catch (e) {}
    }
  }

  console.log(`\nBackfill complete! Successfully embedded ${successCount} out of ${products.length} products.`);
  process.exit(0);
}

main().catch(console.error);
