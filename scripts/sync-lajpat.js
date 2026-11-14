import { shopifyAdminFetch } from '../utils/shopifyAdminFetch.js';
import { syncSingleCollection } from '../utils/shopifySync.js';
import { prisma } from '../utils/prisma.js';
import dotenv from 'dotenv';
import path from 'path';
dotenv.config({ path: path.resolve(process.cwd(), '.env') });

async function run() {
  const handles = ['lajpat-nagar-store', 'paschim-vihar'];
  for (const handle of handles) {
    const query = `
      query getCollectionByHandle($handle: String!) {
        collectionByHandle(handle: $handle) {
          id
        }
      }
    `;
    const res = await shopifyAdminFetch(query, { handle });
    if (res?.collectionByHandle?.id) {
      console.log(`Syncing ${handle} (ID: ${res.collectionByHandle.id})`);
      await syncSingleCollection(res.collectionByHandle.id);
      console.log(`Successfully synced ${handle}`);
    } else {
      console.log(`Collection ${handle} not found in Shopify`);
    }
  }
  await prisma.$disconnect();
}

run().catch(console.error);
