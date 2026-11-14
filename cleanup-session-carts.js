import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

async function cleanup() {
  const allCarts = await prisma.cart.findMany({
    orderBy: { updatedAt: 'desc' }
  });

  const seenSessions = new Set();
  let deleted = 0;

  for (const cart of allCarts) {
    if (!cart.sessionId || cart.userId) continue;

    if (seenSessions.has(cart.sessionId)) {
      await prisma.cart.delete({ where: { id: cart.id } });
      deleted++;
    } else {
      seenSessions.add(cart.sessionId);
    }
  }

  console.log('Total session carts deleted:', deleted);
}

cleanup().catch(console.error).finally(() => prisma.$disconnect());
