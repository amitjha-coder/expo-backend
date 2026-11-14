import dotenv from 'dotenv';
dotenv.config();
import { shopifyAdminRestFetch } from './utils/shopify.js';

async function main() {
  const res = await shopifyAdminRestFetch('orders/7178464985306.json');
  const order = res?.data?.order;
  console.log("Order #2955 line items:", JSON.stringify(order?.line_items, null, 2));
}

main().then(() => process.exit(0)).catch(console.error);
