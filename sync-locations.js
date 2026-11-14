import { prisma } from './utils/prisma.js';
import dotenv from 'dotenv';
dotenv.config();

async function syncShopifyLocations() {
  const domain = process.env.SHOPIFY_STORE || process.env.SHOPIFYSTORE;
  const token = process.env.ADMIN_TOKEN || process.env.SHOPIFY_ADMIN_TOKEN;
  
  if (!domain || !token) {
    console.error("Missing Shopify credentials");
    return;
  }

  const res = await fetch(`https://${domain}/admin/api/2024-01/locations.json`, {
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": token,
    }
  });

  const data = await res.json();
  const locations = data.locations || [];
  console.log(`Fetched ${locations.length} locations from Shopify`);

  for (const loc of locations) {
    const gid = `gid://shopify/Location/${loc.id}`;
    let displayName = loc.name;
    if (displayName.includes("Divinecarat")) displayName = "Malad";
    else if (displayName === "BO1") displayName = "Borivali";
    else if (displayName === "CS1") displayName = "Chembur";
    else if (displayName === "PS1") displayName = "Pune";
    else if (displayName === "NOS18") displayName = "Noida";

    const storeData = {
      id: gid,
      name: displayName,
      city: loc.city || "",
      address: [loc.address1, loc.address2].filter(Boolean).join(", "),
      state: loc.province || "",
      pincode: loc.zip || null,
      phone: loc.phone || null,
      isActive: loc.active !== false,
    };

    await prisma.store.upsert({
      where: { id: gid },
      update: storeData,
      create: storeData,
    });
    console.log(`Upserted store: ${loc.id} -> ${displayName} (${loc.city})`);
  }

  const allStores = await prisma.store.findMany();
  console.log("Current stores in DB:", allStores.map(s => ({ id: s.id, name: s.name, city: s.city })));
}

syncShopifyLocations().catch(console.error).finally(() => prisma.$disconnect());
