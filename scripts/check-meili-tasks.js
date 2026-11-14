import { Meilisearch } from 'meilisearch';
import dotenv from 'dotenv';
dotenv.config();

const meiliClient = new Meilisearch({
  host: process.env.MEILI_HOST || "http://127.0.0.1:7700",
  apiKey: process.env.MEILI_MASTER_KEY || "gHl_mhYJ4BMPtqjnbccrjV5oWIEX54-zHy_pIiR2y_w",
});

async function main() {
  console.log("Checking Meilisearch task queue for errors...");
  
  try {
    const tasks = await meiliClient.getTasks({ limit: 10 });
    const failedTasks = tasks.results.filter(t => t.status === 'failed');
    const processingTasks = tasks.results.filter(t => t.status === 'processing' || t.status === 'enqueued');
    
    console.log(`\nCurrently processing/enqueued tasks: ${processingTasks.length}`);
    if (processingTasks.length > 0) {
      console.log("Meilisearch is STILL INDEXING your products in the background. Please wait a minute or two!");
    }

    console.log(`\nRecently failed tasks: ${failedTasks.length}`);
    if (failedTasks.length > 0) {
      console.log("\nSome tasks FAILED! Here are the errors:");
      failedTasks.forEach(t => {
        console.log(`Task UID: ${t.uid}`);
        console.log(`Error: ${t.error?.message}`);
      });
    } else if (processingTasks.length === 0) {
      console.log("\nAll tasks succeeded! Meilisearch should be fully populated.");
      
      // Let's do a quick test search
      const res = await meiliClient.index('products').search('halo', { limit: 5 });
      console.log(`\nTest search for 'halo' returned ${res.hits.length} results.`);
      if (res.hits.length > 0) {
        console.log("If the website still shows 0 products, the issue is Prisma filtering.");
      }
    }

  } catch (err) {
    console.error("Failed to fetch Meilisearch tasks:", err.message);
  }
}

main().catch(console.error).finally(() => process.exit(0));
