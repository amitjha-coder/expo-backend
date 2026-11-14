import { queryBigQuery } from './utils/bigquery.js';

async function testQuery() {
  console.log("--- LimeChat Conversations ---");
  try {
    const resLimeChat = await queryBigQuery(`SELECT * FROM \`lucirajewelry-prod.limechat.conversations\` LIMIT 1`);
    console.log(JSON.stringify(resLimeChat.rows, null, 2));
  } catch(e) {
    console.error("Error querying limechat:", e.message);
  }

  console.log("\n--- Zoho Users ---");
  try {
    const resZohoUser = await queryBigQuery(`SELECT * FROM \`lucirajewelry-prod.zoho_crm.crm_users\` LIMIT 1`);
    console.log(JSON.stringify(resZohoUser.rows, null, 2));
  } catch(e) {
    console.error("Error querying zoho_crm:", e.message);
  }
}

testQuery();
