import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();
async function clearWishlists() {
    await prisma.wishlist.deleteMany({});
    console.log("All wishlists cleared from Postgres.");
}
clearWishlists().then(() => process.exit(0));
