import { prisma } from './prisma.js';
import { getOrnaverseToken } from './posCustomerSync.js';

// In-memory state tracking for CRM sync
export const crmSyncState = {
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

/**
 * Normalize phone number to last 10 digits for matching
 */
function extract10DigitPhone(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length >= 10) {
    return digits.slice(-10);
  }
  return null;
}

/**
 * Detect placeholder names (e.g., "User Customer", "Unlock Coupon User", or containing user/coupon/unlock)
 */
function isPlaceholderCustomerName(name) {
  if (!name || typeof name !== 'string') return false;
  const n = name.trim().toLowerCase();
  return (
    n.includes('user') ||
    n.includes('coupon') ||
    n.includes('unlock') ||
    n === 'customer'
  );
}

/**
 * Retrieve detailed customer data from Ornaverse CRM Customer Retrieve API
 */
export async function retrieveCrmCustomer(customerId) {
  if (!customerId) {
    throw new Error("Missing customerId for CRM retrieve");
  }

  const token = await getOrnaverseToken();
  const retrieveUrl = process.env.ORN_CRM_CUSTOMER_RETRIEVE_URL || "https://lucira.live.ornaverse.in/Services/CRM/Customer/Retrieve";

  const res = await fetch(retrieveUrl, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      EntityId: String(customerId)
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`CRM Customer Retrieve failed with status ${res.status}: ${errText}`);
  }

  const data = await res.json();
  return data.Entity || null;
}

/**
 * Synchronize SCM / CRM Customer List from Ornaverse into PostgreSQL (shopify_customers)
 * Endpoint: https://lucira.live.ornaverse.in/Services/CRM/Customer/List
 */
export async function runCrmCustomerSync() {
  if (crmSyncState.isSyncing) {
    console.log('[CrmSync] CRM customer sync already in progress.');
    return;
  }

  crmSyncState.isSyncing = true;
  crmSyncState.syncedCount = 0;
  crmSyncState.updatedCount = 0;
  crmSyncState.createdCount = 0;
  crmSyncState.progress = 5;
  crmSyncState.step = 'Authenticating with Ornaverse SCM / CRM...';
  crmSyncState.startedAt = new Date().toISOString();
  crmSyncState.error = null;

  try {
    const token = await getOrnaverseToken();
    const listUrl = process.env.ORN_CRM_CUSTOMER_LIST_URL || "https://lucira.live.ornaverse.in/Services/CRM/Customer/List";

    let skip = 0;
    const take = 100;
    let totalCount = 0;
    let hasMore = true;
    let totalUpdated = 0;
    let totalCreated = 0;

    crmSyncState.step = 'Fetching customers from Ornaverse SCM / CRM...';

    while (hasMore) {
      const payload = {
        Skip: skip,
        Take: take,
        IncludeColumns: ["customer_type", "first_name"]
      };

      const res = await fetch(listUrl, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const errorText = await res.text();
        throw new Error(`CRM Customer List API returned status ${res.status}: ${errorText}`);
      }

      const data = await res.json();
      const entities = data.Entities || [];
      totalCount = data.TotalCount || totalCount;
      crmSyncState.totalEstimated = totalCount || (skip + entities.length);

      if (entities.length === 0) {
        hasMore = false;
        break;
      }

      for (const entity of entities) {
        const crmCustomerId = entity.customer_id ? Number(entity.customer_id) : null;
        const partyId = entity.party_id ? Number(entity.party_id) : null;
        const firstName = entity.first_name ? String(entity.first_name).trim() : null;
        const lastName = entity.last_name ? String(entity.last_name).trim() : null;
        const fullName = [firstName, lastName].filter(Boolean).join(" ");
        const email = entity.email ? String(entity.email).trim().toLowerCase() : null;
        const rawPhone = entity.phone || entity.mobile || null;
        const phone10 = extract10DigitPhone(rawPhone);

        // Find existing customer in PostgreSQL
        let existing = null;

        // 1. Match by party_id if present
        if (partyId) {
          existing = await prisma.shopifyCustomer.findFirst({
            where: { partyId: partyId }
          });
        }

        // 2. Match by crmCustomerId if already linked
        if (!existing && crmCustomerId) {
          existing = await prisma.shopifyCustomer.findFirst({
            where: {
              OR: [
                { crmCustomerId: crmCustomerId },
                { shopifyId: `crm_${crmCustomerId}` }
              ]
            }
          });
        }

        // 3. Match by email
        if (!existing && email) {
          existing = await prisma.shopifyCustomer.findFirst({
            where: { email: { equals: email, mode: 'insensitive' } }
          });
        }

        // 4. Match by 10-digit phone
        if (!existing && phone10) {
          existing = await prisma.shopifyCustomer.findFirst({
            where: {
              OR: [
                { phone: { endsWith: phone10 } },
                { phone: { contains: phone10 } }
              ]
            }
          });
        }

        if (existing) {
          // Merge CRM details into existing customer
          const updateData = {
            crmCustomerId: crmCustomerId || existing.crmCustomerId,
            crmData: entity,
            crmSyncedAt: new Date(),
            updatedAt: new Date(),
            shopifyUpdatedAt: new Date(),
          };

          // Link partyId if missing on existing
          if (!existing.partyId && partyId) {
            updateData.partyId = partyId;
          }

          // Check if existing Shopify customer has a placeholder name
          const isExistingPlaceholder =
            isPlaceholderCustomerName(existing.displayName) ||
            isPlaceholderCustomerName(existing.firstName) ||
            isPlaceholderCustomerName(existing.lastName);

          if (fullName && (!isPlaceholderCustomerName(fullName) || isExistingPlaceholder)) {
            if (isExistingPlaceholder || !existing.displayName) {
              updateData.displayName = fullName;
              const nameParts = fullName.split(/\s+/);
              updateData.firstName = nameParts[0] || fullName;
              updateData.lastName = nameParts.slice(1).join(" ") || null;
            }
          }

          // Fill missing phone
          if (!existing.phone && rawPhone) {
            updateData.phone = rawPhone;
          }

          // Fill missing email
          if (!existing.email && email) {
            updateData.email = email;
          }

          // Fill missing location / address
          const crmLocation = entity.address || (entity.pin_code ? String(entity.pin_code) : null);
          if (!existing.location && crmLocation) {
            updateData.location = crmLocation;
          }

          if (!existing.defaultAddress && (entity.address || entity.pin_code)) {
            updateData.defaultAddress = {
              address1: entity.address || null,
              zip: entity.pin_code ? String(entity.pin_code) : null,
              country: "India",
            };
          }

          // Fill missing demographics: gender, birthday, anniversary
          if (!existing.gender && entity.gender) {
            updateData.gender = entity.gender === 1 ? "Male" : entity.gender === 2 ? "Female" : String(entity.gender);
          }
          if (!existing.birthday && entity.birth_date) {
            updateData.birthday = String(entity.birth_date).split('T')[0];
          }
          if (!existing.anniversary && entity.anniversary) {
            updateData.anniversary = String(entity.anniversary).split('T')[0];
          }

          await prisma.shopifyCustomer.update({
            where: { id: existing.id },
            data: updateData,
          });

          totalUpdated++;
        } else {
          // Customer does not exist in PostgreSQL -> Create new record from CRM entity
          const newCustomerData = {
            shopifyId: crmCustomerId ? `crm_${crmCustomerId}` : `crm_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
            firstName: firstName || null,
            lastName: lastName || null,
            displayName: fullName || email || "Customer",
            email: email || null,
            phone: rawPhone || null,
            emailSubscribed: false,
            marketingState: "NOT_SUBSCRIBED",
            ordersCount: 0,
            totalSpent: 0.0,
            currency: "INR",
            defaultAddress: (entity.address || entity.pin_code) ? {
              address1: entity.address || null,
              zip: entity.pin_code ? String(entity.pin_code) : null,
              country: "India",
            } : null,
            location: entity.address || (entity.pin_code ? String(entity.pin_code) : null),
            partyId: partyId || null,
            crmCustomerId: crmCustomerId || null,
            crmData: entity,
            crmSyncedAt: new Date(),
            gender: entity.gender === 1 ? "Male" : entity.gender === 2 ? "Female" : null,
            birthday: entity.birth_date ? String(entity.birth_date).split('T')[0] : null,
            anniversary: entity.anniversary ? String(entity.anniversary).split('T')[0] : null,
            shopifyCreatedAt: entity.creation_date ? new Date(entity.creation_date) : new Date(),
            shopifyUpdatedAt: new Date(),
            createdAt: entity.creation_date ? new Date(entity.creation_date) : new Date(),
            updatedAt: new Date(),
          };

          await prisma.shopifyCustomer.create({
            data: newCustomerData,
          });

          totalCreated++;
        }

        const currentProcessed = totalUpdated + totalCreated;
        crmSyncState.syncedCount = currentProcessed;
        crmSyncState.updatedCount = totalUpdated;
        crmSyncState.createdCount = totalCreated;

        if (totalCount > 0) {
          const pct = Math.min(98, Math.round((currentProcessed / totalCount) * 92) + 5);
          crmSyncState.progress = pct;
          crmSyncState.step = `Synced ${currentProcessed.toLocaleString()} of ${totalCount.toLocaleString()} CRM customers (${totalUpdated} merged, ${totalCreated} created)...`;
        }
      }

      skip += take;
      if (skip >= totalCount) {
        hasMore = false;
      }
    }

    crmSyncState.progress = 100;
    crmSyncState.step = `Completed! ${totalUpdated} merged, ${totalCreated} new CRM customers added.`;
    crmSyncState.lastSyncedAt = new Date().toISOString();
    console.log(`[CrmSync] Completed successfully: ${totalUpdated} merged, ${totalCreated} created.`);
  } catch (err) {
    console.error('[CrmSync] Error during CRM customer sync:', err);
    crmSyncState.error = err.message || 'Unknown error';
    crmSyncState.step = `Error: ${err.message}`;
  } finally {
    crmSyncState.isSyncing = false;
  }
}
