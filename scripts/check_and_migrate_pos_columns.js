import { prisma } from '../utils/prisma.js';

async function main() {
  try {
    const cols = await prisma.$queryRaw`SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'shopify_customers'`;
    console.log("Current columns:", cols.map(c => c.column_name));

    // Check which columns are missing
    const colNames = new Set(cols.map(c => c.column_name));
    
    if (!colNames.has('party_id')) {
      console.log("Adding party_id column...");
      await prisma.$executeRawUnsafe(`ALTER TABLE shopify_customers ADD COLUMN IF NOT EXISTS party_id INTEGER;`);
    }
    if (!colNames.has('party_code')) {
      console.log("Adding party_code column...");
      await prisma.$executeRawUnsafe(`ALTER TABLE shopify_customers ADD COLUMN IF NOT EXISTS party_code TEXT;`);
    }
    if (!colNames.has('party_name')) {
      console.log("Adding party_name column...");
      await prisma.$executeRawUnsafe(`ALTER TABLE shopify_customers ADD COLUMN IF NOT EXISTS party_name TEXT;`);
    }
    if (!colNames.has('pos_data')) {
      console.log("Adding pos_data column...");
      await prisma.$executeRawUnsafe(`ALTER TABLE shopify_customers ADD COLUMN IF NOT EXISTS pos_data JSONB;`);
    }
    if (!colNames.has('pos_synced_at')) {
      console.log("Adding pos_synced_at column...");
      await prisma.$executeRawUnsafe(`ALTER TABLE shopify_customers ADD COLUMN IF NOT EXISTS pos_synced_at TIMESTAMP WITH TIME ZONE;`);
    }

    // Add indexes if not present
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_shopify_customers_party_id ON shopify_customers (party_id);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_shopify_customers_party_code ON shopify_customers (party_code);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_shopify_customers_party_name ON shopify_customers (party_name);`);

    console.log("Migration complete!");
    const updatedCols = await prisma.$queryRaw`SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'shopify_customers'`;
    console.log("Updated columns:", updatedCols.map(c => c.column_name));
  } catch (err) {
    console.error("Migration error:", err);
  } finally {
    await prisma.$disconnect();
  }
}

main();
