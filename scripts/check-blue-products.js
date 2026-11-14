const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function test() {
  const products = await prisma.product.findMany({
    where: {
      title: { contains: 'Blue', mode: 'insensitive' }
    },
    select: { id: true, title: true, type: true }
  });
  console.log("Products with 'Blue' in title:", products.length);
  console.log(products.slice(0, 10));
}

test().finally(() => prisma.$disconnect());
