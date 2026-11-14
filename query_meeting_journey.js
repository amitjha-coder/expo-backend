import { queryBigQuery } from './utils/bigquery.js';

async function fetchMeetingJourney() {
  try {
    const query = `
      SELECT * 
      FROM \`lucirajewelry-prod.ds_imputed_reporting.zoho_meeting_journey_v\` 
      LIMIT 1
    `;
    console.log("Querying ds_imputed_reporting.zoho_meeting_journey_v...");
    const result = await queryBigQuery(query);
    
    if (result.rows && result.rows.length > 0) {
      console.log("Columns:", Object.keys(result.rows[0]));
      console.log("\nSample Row Data:");
      console.log(JSON.stringify(result.rows[0], null, 2));
    } else {
      console.log("The view/table is empty or returned no results.");
    }
  } catch (error) {
    console.error("Error querying table:", error.message);
  }
}

fetchMeetingJourney();
