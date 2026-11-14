const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function run() {
  const c = await prisma.shopifyCustomer.findFirst({
    where: { displayName: { contains: 'Bikash' } }
  });
  console.log('Customer:', c?.id, c?.displayName);

  if (c) {
    const orders = await prisma.order.findMany({
      where: { customerId: c.shopifyId }
    });
    console.log('Postgres Orders:', orders.map(o => o.shopifyOrderName));
    orders.forEach(o => {
       console.log('Items:', JSON.stringify(o.items));
    });
  }
}

run().then(() => prisma.$disconnect());
