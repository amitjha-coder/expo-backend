import { MongoClient } from 'mongodb';
import { PrismaClient } from '@prisma/client';

const MONGODB_URI = process.env.LIVE_MONGODB_URI || "mongodb+srv://lucira_db_user:admin1985@cluster0.f1hn1yl.mongodb.net/shopify-app";
const prisma = new PrismaClient();

async function fixStaleWishlists() {
  const client = new MongoClient(MONGODB_URI);
  try {
    await client.connect();
    const db = client.db('shopify-app');
    const wishlistsCol = db.collection('wishlists');
    
    const cursor = wishlistsCol.find({ "items.0": { $exists: true } });
    
    // Build a map of valid items
    const validKeys = new Set();
    
    for await (const doc of cursor) {
      const userId = doc.userId ? String(doc.userId).replace('gid://shopify/Customer/', '') : null;
      const sessionId = doc.sessionId || null;
      
      for (const item of doc.items) {
        if (!item.productId) continue;
        const pId = String(item.productId);
        
        if (userId) validKeys.add(`U_${userId}_${pId}`);
        if (sessionId) validKeys.add(`S_${sessionId}_${pId}`);
      }
    }
    
    console.log("Valid keys in Mongo:", validKeys.size);
    
    // Now get all from Postgres
    const pgItems = await prisma.wishlist.findMany();
    let deleted = 0;
    
    for (const pgItem of pgItems) {
        const uKey = pgItem.userId ? `U_${pgItem.userId.replace('gid://shopify/Customer/', '')}_${pgItem.productId}` : null;
        const sKey = pgItem.sessionId ? `S_${pgItem.sessionId}_${pgItem.productId}` : null;
        
        let isValid = false;
        if (uKey && validKeys.has(uKey)) isValid = true;
        if (sKey && validKeys.has(sKey)) isValid = true;
        
        if (!isValid) {
            await prisma.wishlist.delete({ where: { id: pgItem.id } });
            deleted++;
        }
    }
    
    console.log(`Deleted ${deleted} stale items from Postgres that are no longer in Mongo.`);
  } catch(e) {
    console.error(e);
  } finally {
    await client.close();
    await prisma.$disconnect();
  }
}

fixStaleWishlists();
