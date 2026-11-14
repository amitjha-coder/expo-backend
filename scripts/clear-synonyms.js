import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function clearSynonyms() {
  try {
    console.log("Emptying the search_synonyms table to allow schema migration...");
    // Using raw query to delete all rows to avoid schema mismatch issues if Prisma client is outdated
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE search_synonyms;`);
    console.log("✅ Successfully cleared search_synonyms table.");
  } catch (err) {
    console.error('Failed to clear synonyms table:', err);
  } finally {
    await prisma.$disconnect();
  }
}

clearSynonyms();
