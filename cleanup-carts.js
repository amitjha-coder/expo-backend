import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

async function cleanup() {
  const allCarts = await prisma.cart.findMany({
    orderBy: { updatedAt: 'desc' }
  });

  const seenUsers = new Set();
  let deleted = 0;

  for (const cart of allCarts) {
    if (!cart.userId) continue;

    if (seenUsers.has(cart.userId)) {
      await prisma.cart.delete({ where: { id: cart.id } });
      deleted++;
      console.log('Deleted duplicate cart for user', cart.userId);
    } else {
      seenUsers.add(cart.userId);
    }
  }

  console.log('Total deleted:', deleted);
}

cleanup().catch(console.error).finally(() => prisma.$disconnect());
