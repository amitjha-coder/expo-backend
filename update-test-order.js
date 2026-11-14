import dotenv from 'dotenv';
dotenv.config();
import { prisma } from './utils/prisma.js';
import { shopifyAdminRestFetch } from './utils/shopify.js';

async function updateAndTest() {
  // Fetch Order #2955 from Shopify to ensure items are populated
  const res = await shopifyAdminRestFetch('orders/7178464985306.json');
  const shopifyOrder = res?.data?.order;

  if (shopifyOrder) {
    await prisma.order.upsert({
      where: { id: `shopify_${shopifyOrder.id}` },
      update: {
        shopifyOrderId: String(shopifyOrder.id),
        shopifyOrderName: shopifyOrder.name,
        totalAmount: parseFloat(shopifyOrder.total_price || 0),
        status: shopifyOrder.financial_status || 'paid',
        items: shopifyOrder.line_items || [],
        shippingAddress: shopifyOrder.shipping_address || null,
        billingAddress: shopifyOrder.billing_address || null,
        customer: shopifyOrder.customer || null,
        createdAt: new Date(shopifyOrder.created_at)
      },
      create: {
        id: `shopify_${shopifyOrder.id}`,
        shopifyOrderId: String(shopifyOrder.id),
        shopifyOrderName: shopifyOrder.name,
        customerId: `gid://shopify/Customer/${shopifyOrder.customer?.id}`,
        email: shopifyOrder.customer?.email || null,
        totalAmount: parseFloat(shopifyOrder.total_price || 0),
        status: shopifyOrder.financial_status || 'paid',
        items: shopifyOrder.line_items || [],
        shippingAddress: shopifyOrder.shipping_address || null,
        billingAddress: shopifyOrder.billing_address || null,
        customer: shopifyOrder.customer || null,
        createdAt: new Date(shopifyOrder.created_at)
      }
    });
    console.log("Updated order 2955 with line items.");
  }

  // Now test querying for customer Harsh Dohara
  const searchText = "Harsh Dohara";
  const matchedCustomer = await prisma.shopifyCustomer.findFirst({
    where: {
      OR: [
        { displayName: { contains: searchText, mode: "insensitive" } },
        { partyName: { contains: searchText, mode: "insensitive" } },
        { partyId: 3357 }
      ]
    }
  });
  console.log("Matched Customer:", matchedCustomer?.id, matchedCustomer?.shopifyId);

  const dbOrders = await prisma.order.findMany({
    where: {
      OR: [
        { customerId: matchedCustomer?.shopifyId },
        { email: matchedCustomer?.email },
        { id: `shopify_7178464985306` }
      ]
    }
  });
  console.log("Found DB orders:", dbOrders.map(o => ({
    name: o.shopifyOrderName,
    amount: o.totalAmount,
    status: o.status,
    itemsCount: Array.isArray(o.items) ? o.items.length : 0
  })));
}

updateAndTest().then(() => prisma.$disconnect()).catch(console.error);
