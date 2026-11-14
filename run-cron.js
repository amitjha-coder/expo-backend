import { updateAnalyticalSection } from './cron/updateAnalyticalSection.js';
import { runGa4Sync } from './cron/ga4Sync.js';

(async () => {
  console.log("Triggering cron manually...");
  await runGa4Sync();
  await updateAnalyticalSection();
  console.log("Done.");
  process.exit(0);
})();
