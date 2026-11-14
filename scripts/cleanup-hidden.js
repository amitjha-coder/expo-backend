import { prisma } from '../utils/prisma.js';
import { Meilisearch } from 'meilisearch';
import dotenv from 'dotenv';
dotenv.config();

const client = new Meilisearch({
  host: 'http://127.0.0.1:7700',
  apiKey: process.env.MEILI_MASTER_KEY || "gHl_mhYJ4BMPtqjnbccrjV5oWIEX54-zHy_pIiR2y_w",
});

async function runCleanup() {
  console.log("Connecting to PostgreSQL...");
  
  console.log("Finding products that should be hidden...");
  // Find products that are NOT active OR NOT published OR have the 'hidden' tag (case-insensitive)
  // BUT currently have isVisible set to true.
  const allVisible = await prisma.product.findMany({
    where: { isVisible: true }
  });
  
  const invalidProducts = allVisible.filter(p => {
    return p.status !== "ACTIVE" || 
           !p.publishedAt || 
           (p.tags && p.tags.some(t => t.toLowerCase() === 'hidden'));
  });

  console.log(`Found ${invalidProducts.length} products that are currently visible but should be hidden.`);

  let successCount = 0;
  for (const p of invalidProducts) {
    try {
      // 1. Update PostgreSQL
      await prisma.product.update({
        where: { id: p.id },
        data: { isVisible: false }
      });

      // 2. Delete from Meilisearch
      const meiliId = p.id || (p.shopifyId ? p.shopifyId.split('/').pop() : null);
      if (meiliId) {
         try {
           await client.index('products').deleteDocument(meiliId);
         } catch (meiliErr) {
           // It might already be deleted or not exist in Meilisearch, which is fine.
         }
      }
      
      successCount++;
    } catch (err) {
      console.error(`Failed to cleanup product ${p.title || p._id}:`, err.message);
    }
  }

  console.log(`Successfully cleaned up ${successCount} products in MongoDB and Meilisearch.`);
  process.exit(0);
}

runCleanup().catch(err => {
  console.error("Cleanup script failed:", err);
  process.exit(1);
});
