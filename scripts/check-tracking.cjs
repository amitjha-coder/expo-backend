require('dotenv').config();
const { MongoClient } = require('mongodb');
async function run() {
  const uri = process.env.LIVE_MONGODB_URI;
  if (!uri) throw new Error("Set LIVE_MONGODB_URI in the env file first.");
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const db = client.db('shopify-app');
    const tracking = db.collection('user_tracking');
    
    // Find recent PRODUCT_VIEW or try_at_home_click events
    const recent = await tracking.find({ 
      type: { $in: ['PRODUCT_VIEW', 'try_at_home_click'] }
    }).sort({ timestamp: -1 }).limit(10).toArray();
    
    console.log("Recent tracking events:");
    recent.forEach(r => console.log(JSON.stringify(r)));
  } finally {
    await client.close();
  }
}
run();
