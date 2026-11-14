const { MongoClient } = require('mongodb');

const uri = "mongodb+srv://lucira:j0FvE1P5gX42VqM6@lucira.7t2c8.mongodb.net/?retryWrites=true&w=majority&appName=lucira";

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
