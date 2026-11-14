import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

async function main() {
  console.log('Adding CRM columns to shopify_customers table...');
  await prisma.$executeRawUnsafe(`ALTER TABLE shopify_customers ADD COLUMN IF NOT EXISTS crm_customer_id INTEGER;`);
  await prisma.$executeRawUnsafe(`ALTER TABLE shopify_customers ADD COLUMN IF NOT EXISTS crm_data JSONB;`);
  await prisma.$executeRawUnsafe(`ALTER TABLE shopify_customers ADD COLUMN IF NOT EXISTS crm_synced_at TIMESTAMP WITH TIME ZONE;`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_shopify_customers_crm_customer_id ON shopify_customers (crm_customer_id);`);

  const cols = await prisma.$queryRaw`
    SELECT column_name, data_type 
    FROM information_schema.columns 
    WHERE table_name = 'shopify_customers' AND column_name LIKE 'crm%'
  `;
  console.log('Migrated columns successfully:', cols);
  await prisma.$disconnect();
}

main().catch(console.error);
