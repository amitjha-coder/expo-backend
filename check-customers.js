import { prisma } from './utils/prisma.js';

async function checkHarsh() {
  const c1 = await prisma.shopifyCustomer.findFirst({
    where: {
      OR: [
        { shopifyId: 'gid://shopify/Customer/9729805451482' },
        { shopifyId: '9729805451482' },
        { displayName: { contains: 'Harsh', mode: 'insensitive' } },
        { firstName: { contains: 'Harsh', mode: 'insensitive' } }
      ]
    }
  });
  console.log('Customer Harsh Dohara in DB:', c1 ? {
    id: c1.id,
    shopifyId: c1.shopifyId,
    displayName: c1.displayName,
    location: c1.location,
    partyName: c1.partyName,
    tags: c1.tags,
    shopifyCreatedAt: c1.shopifyCreatedAt,
    createdAt: c1.createdAt
  } : 'NOT FOUND IN DB');

  const c2 = await prisma.shopifyCustomer.findFirst({
    where: {
      OR: [
        { shopifyId: 'gid://shopify/Customer/9147746189530' },
        { shopifyId: '9147746189530' },
        { email: 'nayanajwani18@gmail.com' }
      ]
    }
  });
  console.log('Customer Nayan in DB:', c2 ? {
    id: c2.id,
    shopifyId: c2.shopifyId,
    displayName: c2.displayName,
    location: c2.location,
    partyName: c2.partyName,
    tags: c2.tags,
    shopifyCreatedAt: c2.shopifyCreatedAt,
    createdAt: c2.createdAt
  } : 'NOT FOUND IN DB');
}

checkHarsh().catch(console.error).finally(() => prisma.$disconnect());
