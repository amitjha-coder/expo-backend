import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
async function wipe() {
  const result = await prisma.cart.deleteMany({});
  console.log('Wiped all carts, count:', result.count);
}
wipe().catch(console.error).finally(() => prisma.$disconnect());
