import dotenv from 'dotenv';
dotenv.config();

async function checkShopifyOrdersToday() {
  const domain = process.env.SHOPIFY_STORE || process.env.SHOPIFYSTORE || "luciraonline.myshopify.com";
  const shopDomain = domain.includes('.') ? domain : `${domain}.myshopify.com`;
  const token = process.env.ADMIN_TOKEN || process.env.SHOPIFY_ADMIN_TOKEN;

  console.log('Fetching orders from Shopify Admin API...');
  // 2026-09-21 00:00:00 IST is 2026-09-20T18:30:00Z
  const url = `https://${shopDomain}/admin/api/2024-01/orders.json?status=any&created_at_min=2026-09-20T18:30:00Z&limit=50`;
  const res = await fetch(url, {
    headers: {
      'X-Shopify-Access-Token': token,
      'Content-Type': 'application/json'
    }
  });

  const data = await res.json();
  console.log('Total orders today in Shopify:', data.orders?.length);
  if (data.orders) {
    for (const o of data.orders) {
      console.log({
        id: o.id,
        name: o.name,
        created_at: o.created_at,
        source_name: o.source_name,
        app_id: o.app_id,
        location_id: o.location_id,
        tags: o.tags,
        customer: o.customer ? {
          id: o.customer.id,
          first_name: o.customer.first_name,
          last_name: o.customer.last_name,
          email: o.customer.email,
          phone: o.customer.phone,
          created_at: o.customer.created_at
        } : null,
        shipping_address: o.shipping_address ? {
          city: o.shipping_address.city,
          province: o.shipping_address.province,
          zip: o.shipping_address.zip
        } : null
      });
    }
  }
}

checkShopifyOrdersToday().catch(console.error);
