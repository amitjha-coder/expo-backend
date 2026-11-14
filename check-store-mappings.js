import { prisma } from './utils/prisma.js';

async function checkStoreMappings() {
  const samples = await prisma.shopifyCustomer.findMany({
    where: {
      posData: { not: null }
    },
    take: 50,
    select: {
      partyCode: true,
      posData: true
    }
  });

  const companyMap = new Map();
  for (const s of samples) {
    if (s.posData && s.posData.company_id) {
      const key = `${s.posData.company_id} - ${s.posData.mailing_name || ''}`;
      companyMap.set(key, (companyMap.get(key) || 0) + 1);
    }
  }
  console.log('POS company_id and mailing_name distribution:', Object.fromEntries(companyMap));
}

checkStoreMappings().catch(console.error).finally(() => prisma.$disconnect());
