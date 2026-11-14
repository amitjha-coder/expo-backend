const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function run() {
  const events = await prisma.analyticsEvent.findMany({
    orderBy: { timestamp: 'desc' },
    take: 5
  });
  console.log(events);
}
run();
