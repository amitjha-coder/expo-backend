import dotenv from 'dotenv';
dotenv.config();
import { getOrnaverseToken } from './utils/posCustomerSync.js';
import { prisma } from './utils/prisma.js';

async function checkOrders() {
  const token = await getOrnaverseToken();

  // Try POS Invoice / Transaction List endpoints in Ornaverse
  const endpoints = [
    "https://lucira.live.ornaverse.in/Services/POS/Invoice/List",
    "https://lucira.live.ornaverse.in/Services/POS/SalesInvoice/List",
    "https://lucira.live.ornaverse.in/Services/POS/Transaction/List",
    "https://lucira.live.ornaverse.in/Services/Sales/Invoice/List"
  ];

  for (const ep of endpoints) {
    try {
      const res = await fetch(ep, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`
        },
        body: JSON.stringify({
          ContainsText: "Harsh",
          Take: 10,
          Skip: 0
        })
      });
      console.log(ep, "Status:", res.status);
      if (res.ok) {
        const data = await res.json();
        console.log(ep, "Data keys:", Object.keys(data), "Count:", data.Entities?.length || data.TotalCount);
      }
    } catch (e) {
      console.log(ep, "Error:", e.message);
    }
  }

  // Also check PostgreSQL orders for Harsh
  const dbOrders = await prisma.order.findMany({
    where: {
      OR: [
        { customerId: 'gid://shopify/Customer/9729805451482' },
        { customerId: '3357' },
        { id: { contains: '7178464985306' } }
      ]
    }
  });
  console.log("DB Orders for Harsh:", dbOrders);
}

checkOrders().then(() => prisma.$disconnect()).catch(console.error);
