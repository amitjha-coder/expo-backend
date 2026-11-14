import { prisma } from './utils/prisma.js';
async function run() {
  const comp = await prisma.homepageComponent.findUnique({
    where: { componentId: 'ga4-search-queries' }
  });
  console.log("DB GA4 queries:", comp);
}
run();
