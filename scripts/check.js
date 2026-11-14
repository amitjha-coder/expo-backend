import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();
async function check() {
  const items = await prisma.wishlist.findMany();
  console.log("Total wishlists in Postgres:", items.length);
  for(const i of items) { console.log(`userId: ${i.userId}, productId: ${i.productId}`); }
}
check().then(()=>process.exit(0));
