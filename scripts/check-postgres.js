import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

async function checkPostgres() {
  const items = await prisma.wishlist.findMany();
  console.log("Total items in Postgres:", items.length);
  for (const item of items) {
      console.log({ userId: item.userId, sessionId: item.sessionId, productId: item.productId });
  }
}
checkPostgres().then(() => process.exit(0));
