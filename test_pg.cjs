const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
async function run() {
  const o = await prisma.order.findFirst({ where: { shopifyOrderName: '#3147' } });
  console.log(o);
}
run();
