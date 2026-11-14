import { prisma } from './prisma.js';
import { queryBigQuery } from './bigquery.js';

// In-memory state tracking for Zoho CRM sync
export const zohoSyncState = {
  isSyncing: false,
  syncedCount: 0,
  updatedCount: 0,
  createdCount: 0,
  totalEstimated: 0,
  progress: 0,
  step: 'Idle',
  lastSyncedAt: null,
  startedAt: null,
  error: null,
};

function extract10DigitPhone(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length >= 10) {
    return digits.slice(-10);
  }
  return null;
}

export async function runZohoCustomerSync() {
  if (zohoSyncState.isSyncing) {
    console.log('[ZohoSync] Zoho customer sync already in progress.');
    return;
  }

  zohoSyncState.isSyncing = true;
  zohoSyncState.syncedCount = 0;
  zohoSyncState.updatedCount = 0;
  zohoSyncState.createdCount = 0;
  zohoSyncState.progress = 5;
  zohoSyncState.step = 'Connecting to BigQuery for Zoho CRM data...';
  zohoSyncState.startedAt = new Date().toISOString();
  zohoSyncState.error = null;

  try {
    const query = `
      SELECT 
        meeting_id, customer_name as Contact_Name, mobile as Mobile, contact_id
      FROM \`lucirajewelry-prod.ds_imputed_reporting.zoho_meeting_journey_v\`
      WHERE customer_name IS NOT NULL
      ORDER BY meeting_created_ist DESC
      LIMIT 1000
    `;

    zohoSyncState.step = 'Fetching customers from Zoho CRM (Meeting Journeys)...';
    
    const result = await queryBigQuery(query);
    const entities = result.rows || [];
    
    zohoSyncState.totalEstimated = entities.length;
    let totalUpdated = 0;
    let totalCreated = 0;

    for (let i = 0; i < entities.length; i++) {
      const entity = entities[i];
      const zohoId = entity.contact_id || entity.meeting_id;
      const fullName = entity.Contact_Name ? String(entity.Contact_Name).trim() : null;
      const email = null; // Email not available in this view
      const rawPhone = entity.Mobile || null;
      const phone10 = extract10DigitPhone(rawPhone);

      let existing = null;

      // 1. Match by 10-digit phone
      if (phone10) {
        existing = await prisma.shopifyCustomer.findFirst({
          where: {
            OR: [
              { phone: { endsWith: phone10 } },
              { phone: { contains: phone10 } }
            ]
          }
        });
      }

      const nameParts = fullName ? fullName.split(/\s+/) : [];
      const firstName = nameParts[0] || null;
      const lastName = nameParts.slice(1).join(" ") || null;
      const address1 = null;
      const zip = null;

      if (existing) {
        const updateData = {
          crmSyncedAt: new Date(),
          updatedAt: new Date(),
        };

        if (!existing.phone && rawPhone) updateData.phone = rawPhone;
        if (!existing.email && email) updateData.email = email;
        if (!existing.displayName && fullName) {
          updateData.displayName = fullName;
          updateData.firstName = firstName;
          updateData.lastName = lastName;
        }

        if (!existing.defaultAddress && (address1 || zip)) {
          updateData.defaultAddress = {
            address1: address1,
            zip: zip,
            city: entity.Address_City || null,
            country: "India",
          };
        }

        await prisma.shopifyCustomer.update({
          where: { id: existing.id },
          data: updateData,
        });

        totalUpdated++;
      } else {
        const newCustomerData = {
          shopifyId: `zoho_${zohoId}_${Math.random().toString(36).substr(2, 6)}`,
          firstName: firstName,
          lastName: lastName,
          displayName: fullName || email || "Customer",
          email: email,
          phone: rawPhone,
          emailSubscribed: false,
          marketingState: "NOT_SUBSCRIBED",
          ordersCount: 0,
          totalSpent: 0.0,
          currency: "INR",
          defaultAddress: (address1 || zip) ? {
            address1: address1,
            zip: zip,
            city: entity.Address_City || null,
            country: "India",
          } : null,
          crmSyncedAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        };

        await prisma.shopifyCustomer.create({
          data: newCustomerData,
        });

        totalCreated++;
      }

      const currentProcessed = totalUpdated + totalCreated;
      zohoSyncState.syncedCount = currentProcessed;
      zohoSyncState.updatedCount = totalUpdated;
      zohoSyncState.createdCount = totalCreated;

      if (i % 10 === 0) {
        const pct = Math.min(98, Math.round((currentProcessed / zohoSyncState.totalEstimated) * 92) + 5);
        zohoSyncState.progress = pct;
        zohoSyncState.step = `Synced ${currentProcessed.toLocaleString()} of ${zohoSyncState.totalEstimated.toLocaleString()} Zoho customers (${totalUpdated} merged, ${totalCreated} created)...`;
      }
    }

    zohoSyncState.progress = 100;
    zohoSyncState.step = `Completed! ${totalUpdated} merged, ${totalCreated} new Zoho customers added.`;
    zohoSyncState.lastSyncedAt = new Date().toISOString();
    console.log(`[ZohoSync] Completed successfully: ${totalUpdated} merged, ${totalCreated} created.`);
  } catch (err) {
    console.error('[ZohoSync] Error during Zoho customer sync:', err);
    zohoSyncState.error = err.message || 'Unknown error';
    zohoSyncState.step = `Error: ${err.message}`;
  } finally {
    zohoSyncState.isSyncing = false;
  }
}
