import { prisma } from './utils/prisma.js';

async function main() {
  const now = new Date();
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(now.getTime() + istOffsetMs);
  const curYear = istNow.getUTCFullYear();
  const curMonth = istNow.getUTCMonth();
  const curDate = istNow.getUTCDate();
  const startToday = new Date(Date.UTC(curYear, curMonth, curDate, 0, 0, 0, 0) - istOffsetMs);
  
  console.log('Today start IST:', startToday.toISOString());
  
  // 1. Check shopifyCustomer records created or updated today
  const customersToday = await prisma.shopifyCustomer.findMany({
    where: {
      OR: [
        { shopifyCreatedAt: { gte: startToday } },
        { createdAt: { gte: startToday } },
        { updatedAt: { gte: startToday } },
        { shopifyUpdatedAt: { gte: startToday } }
      ]
    },
    take: 20,
    orderBy: { updatedAt: 'desc' },
  });
  
  console.log('shopify_customers found today:', customersToday.length);
  for (const c of customersToday) {
    console.log({
      id: c.id,
      shopifyId: c.shopifyId,
      name: c.displayName,
      email: c.email,
      location: c.location,
      partyName: c.partyName,
      partyCode: c.partyCode,
      defaultAddress: c.defaultAddress,
      crmCustomerId: c.crmCustomerId,
      crmData: c.crmData,
      posData: c.posData,
      createdAt: c.createdAt,
      shopifyCreatedAt: c.shopifyCreatedAt,
      updatedAt: c.updatedAt
    });
  }

  // 2. Check orders table
  const ordersToday = await prisma.order.findMany({
    where: {
      createdAt: { gte: startToday }
    },
    take: 20
  });
  console.log('orders found in DB today:', ordersToday.length);
  for (const o of ordersToday) {
    console.log({
      id: o.id,
      shopifyOrderId: o.shopifyOrderId,
      shopifyOrderName: o.shopifyOrderName,
      email: o.email,
      customerId: o.customerId,
      totalPrice: o.totalPrice,
      createdAt: o.createdAt
    });
  }

  // 3. Check latest 5 orders in DB overall
  const latestOrders = await prisma.order.findMany({
    take: 5,
    orderBy: { createdAt: 'desc' }
  });
  console.log('latest 5 orders in DB:', latestOrders.map(o => ({
    name: o.shopifyOrderName,
    created: o.createdAt,
    email: o.email
  })));

  // 4. Check latest 5 customers overall
  const latestCustomers = await prisma.shopifyCustomer.findMany({
    take: 5,
    orderBy: { updatedAt: 'desc' }
  });
  console.log('latest 5 customers in DB:', latestCustomers.map(c => ({
    name: c.displayName,
    shopifyId: c.shopifyId,
    createdAt: c.createdAt,
    shopifyCreatedAt: c.shopifyCreatedAt,
    updatedAt: c.updatedAt
  })));
}

main().catch(console.error).finally(() => prisma.$disconnect());
