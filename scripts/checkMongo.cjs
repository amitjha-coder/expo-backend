const { MongoClient } = require('mongodb');

require('dotenv').config();
// The database to check. It is a different one from LIVE_MONGODB_URI.
const uri = process.env.CHECK_MONGODB_URI;
if (!uri) throw new Error("Set CHECK_MONGODB_URI in the env file first.");

async function main() {
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const db = client.db('lucira');

    const wishlistDoc = await db.collection('wishlist').findOne({});
    console.log("--- RAW WISHLIST DOC ---");
    console.log(JSON.stringify(wishlistDoc, null, 2));

    const wishlistsDoc = await db.collection('wishlists').findOne({});
    console.log("--- GROUPED WISHLISTS DOC ---");
    console.log(JSON.stringify(wishlistsDoc, null, 2));

  } finally {
    await client.close();
  }
}

main().catch(console.error);
