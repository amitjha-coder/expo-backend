import 'dotenv/config';
import { requireEnv } from '../utils/requireEnv.js';
import { MongoClient } from 'mongodb';
import { PrismaClient } from '@prisma/client';

const MONGODB_URI = requireEnv('MONGODB_URI', 'LIVE_MONGODB_URI');
const prisma = new PrismaClient();

async function migrateWishlists() {
  const client = new MongoClient(MONGODB_URI);

  try {
    console.log("Connecting to MongoDB...");
    await client.connect();
    const db = client.db('shopify-app');
    
    // Read from the correct PLURAL 'wishlists' collection which contains the grouped items and true dates
    const wishlistsCol = db.collection('wishlists');
    const cursor = wishlistsCol.find({ "items.0": { $exists: true } });
    
    let processed = 0;
    let updated = 0;
    let inserted = 0;

    for await (const doc of cursor) {
      processed++;
      
      const userId = doc.userId ? String(doc.userId).replace('gid://shopify/Customer/', '') : null;
      const sessionId = doc.sessionId || null;
      const listUpdatedAt = doc.updatedAt ? new Date(doc.updatedAt) : new Date();

      for (const item of doc.items) {
        if (!item.productId) continue;

        const pId = String(item.productId);
        const vId = item.variantId ? String(item.variantId) : null;
        const itemAddedAt = item.addedAt ? new Date(item.addedAt) : listUpdatedAt;

        const payload = {
          userId,
          sessionId,
          productId: pId,
          variantId: vId,
          metadata: item.metadata || { source: 'website' },
          createdAt: itemAddedAt, // Correct historical date!
          updatedAt: itemAddedAt
        };

        // Check if this item already exists in Postgres
        const existing = await prisma.wishlist.findFirst({
          where: {
            productId: pId,
            variantId: vId,
            OR: [
              userId ? { userId } : { id: -1 },
              sessionId ? { sessionId } : { id: -1 }
            ]
          }
        });

        if (existing) {
          // If it exists, update it with the correct historical dates
          await prisma.wishlist.update({
            where: { id: existing.id },
            data: { 
              createdAt: itemAddedAt, 
              updatedAt: itemAddedAt 
            }
          });
          updated++;
        } else {
          // If it doesn't exist, insert it
          await prisma.wishlist.create({ data: payload });
          inserted++;
        }
      }
    }
    
    console.log(`\nMigration Complete!`);
    console.log(`Processed ${processed} wishlist groups from MongoDB.`);
    console.log(`Inserted ${inserted} new items.`);
    console.log(`Updated dates for ${updated} existing items.`);

  } catch (error) {
    console.error("Migration failed:", error);
  } finally {
    await client.close();
    await prisma.$disconnect();
  }
}

migrateWishlists();
