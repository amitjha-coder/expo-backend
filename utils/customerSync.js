import { prisma } from './prisma.js';
import { shopifyAdminFetch } from './shopifyAdminFetch.js';
import { isPlaceholderCustomerName, getOrnaverseToken } from './posCustomerSync.js';

/**
 * Extract and prioritize metafields from customer metafield edges
 */
export function extractCustomerMetafields(edges = []) {
  const metafields = edges.map(e => e.node).filter(Boolean);

  const findPriorityMeta = (keys) => {
    // 1. First priority: custom.* namespace
    for (const k of keys) {
      const customFound = metafields.find(m =>
        m.namespace === "custom" && m.key?.toLowerCase() === k.toLowerCase()
      );
      if (customFound?.value && String(customFound.value).trim()) {
        return { value: customFound.value, source: "custom" };
      }
    }

    // 2. Next priority: main / other namespace metafield
    for (const k of keys) {
      const mainFound = metafields.find(m =>
        m.key?.toLowerCase() === k.toLowerCase() ||
        `${m.namespace}.${m.key}`.toLowerCase() === k.toLowerCase()
      );
      if (mainFound?.value && String(mainFound.value).trim()) {
        return { value: mainFound.value, source: "main" };
      }
    }

    return { value: null, source: null };
  };

  // Check for unstructured metafield
  let unstructured = null;
  const unstructMeta = metafields.find(m =>
    m.key?.toLowerCase() === "unstructured" ||
    m.key?.toLowerCase() === "custom.unstructured" ||
    `${m.namespace}.${m.key}`.toLowerCase() === "custom.unstructured"
  );
  if (unstructMeta?.value) {
    try {
      unstructured = JSON.parse(unstructMeta.value);
    } catch {
      unstructured = { text: unstructMeta.value };
    }
  }

  // Check for nector properties
  let nectorProps = null;
  const nectorMeta = metafields.find(m => m.namespace === "nector" && m.key === "custom_properties");
  if (nectorMeta?.value) {
    try {
      nectorProps = JSON.parse(nectorMeta.value);
    } catch {}
  }

  // Direct resolved values with custom namespace priority
  const genderMeta = findPriorityMeta(["gender", "sex"]);
  const birthdayMeta = findPriorityMeta(["birthday", "birth_date", "dob", "date_of_birth"]);
  const anniversaryMeta = findPriorityMeta(["anniversary", "anniversary_date"]);
  const avatarMeta = findPriorityMeta(["avatar_url", "avatar", "profile_image", "profile_picture", "image_url"]);

  let gender = genderMeta.value;
  let birthday = birthdayMeta.value;
  let anniversary = anniversaryMeta.value;
  let avatarUrl = avatarMeta.value;

  // Fallback to unstructured if details are not available
  if (!gender && unstructured?.gender) gender = unstructured.gender;
  if (!birthday && (unstructured?.birthday || unstructured?.birth_date || unstructured?.dob || unstructured?.date_of_birth)) {
    birthday = unstructured.birthday || unstructured.birth_date || unstructured.dob || unstructured.date_of_birth;
  }
  if (!anniversary && (unstructured?.anniversary || unstructured?.anniversary_date)) {
    anniversary = unstructured.anniversary || unstructured.anniversary_date;
  }
  if (!avatarUrl && (unstructured?.avatar_url || unstructured?.avatar || unstructured?.profile_image)) {
    avatarUrl = unstructured.avatar_url || unstructured.avatar || unstructured.profile_image;
  }

  // Secondary fallback to nector properties
  if (!gender && nectorProps?.nector_user_gender && nectorProps.nector_user_gender !== "") {
    gender = nectorProps.nector_user_gender;
  }
  if (!birthday && nectorProps) {
    const nectorDob = nectorProps.nector_user_dob || nectorProps.nector_user_full_dob;
    if (nectorDob && nectorDob !== "") birthday = nectorDob;
  }
  if (!anniversary && nectorProps) {
    const nectorDoa = nectorProps.nector_user_doa || nectorProps.nector_user_full_doa;
    if (nectorDoa && nectorDoa !== "") anniversary = nectorDoa;
  }

  return {
    birthday,
    anniversary,
    gender,
    avatarUrl,
    metafields,
    unstructured,
    nectorProps
  };
}

/**
 * Synchronize customer updates directly to Ornaverse POS if customer has valid party_id and party_code
 */
export async function syncCustomerToPos(savedCustomer) {
  if (!savedCustomer) return;

  const partyId = savedCustomer.partyId;
  const partyCode = savedCustomer.partyCode;

  const isUuid = (val) => !val || /^[0-9a-f]{8}-[0-9a-f]{4}/i.test(String(val).trim());
  const hasValidPosIds = Boolean(partyId && partyCode && !isUuid(partyId) && !isUuid(partyCode));

  if (!hasValidPosIds) {
    return;
  }

  const combinedPartyName = [savedCustomer.firstName, savedCustomer.lastName].filter(Boolean).join(' ').trim() || savedCustomer.partyName || savedCustomer.displayName || 'Customer';
  const cleanEmail = savedCustomer.email ? String(savedCustomer.email).trim().toLowerCase() : '';

  try {
    const token = await getOrnaverseToken();
    const updateUrl = "https://lucira.live.ornaverse.in/Services/POS/Customer/Update";

    const rawPosData = (savedCustomer.posData && typeof savedCustomer.posData === 'object' && !Array.isArray(savedCustomer.posData))
      ? savedCustomer.posData
      : {};

    const posPayload = {
      Entity: {
        ...rawPosData,
        party_id: Number(partyId),
        party_code: String(partyCode).trim(),
        party_type: "9",
        party_name: combinedPartyName,
        email: cleanEmail || (rawPosData.email || ''),
      },
      EntityId: Number(partyId),
    };

    console.log(`[Webhook -> POS Update] Updating Customer #${partyId} (${partyCode}) in Ornaverse POS: name="${combinedPartyName}", email="${cleanEmail}"`);

    const res = await fetch(updateUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`,
      },
      body: JSON.stringify(posPayload),
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error(`[Webhook -> POS Update] Failed with status ${res.status}:`, errText);
    } else {
      const data = await res.json().catch(() => ({}));
      console.log(`[Webhook -> POS Update] Successfully updated Customer #${partyId} in Ornaverse POS!`);

      const updatedPosEntity = (data && data.Entity) ? data.Entity : posPayload.Entity;
      await prisma.shopifyCustomer.update({
        where: { id: savedCustomer.id },
        data: {
          partyName: combinedPartyName,
          posData: updatedPosEntity,
          shopifyUpdatedAt: new Date(),
        },
      });
    }
  } catch (posErr) {
    console.error(`[Webhook -> POS Update] Error updating Ornaverse POS:`, posErr.message);
  }
}

/**
 * Synchronize a single customer from Shopify GraphQL into PostgreSQL.
 * If GraphQL is unavailable, gracefully uses webhook payload data.
 */
export async function syncSingleCustomer(rawId, payload = null) {
  let numericId = String(rawId || "").replace(/\D/g, "");
  if (!numericId && payload?.id) {
    numericId = String(payload.id).replace(/\D/g, "");
  }

  if (!numericId) {
    throw new Error("Missing customer ID for syncSingleCustomer");
  }

  const shopifyId = `gid://shopify/Customer/${numericId}`;

  const CUSTOMER_QUERY = `
    query GetCustomer($id: ID!) {
      customer(id: $id) {
        id
        firstName
        lastName
        displayName
        email
        phone
        numberOfOrders
        amountSpent {
          amount
          currencyCode
        }
        emailMarketingConsent {
          marketingState
          marketingOptInLevel
        }
        defaultAddress {
          address1
          address2
          city
          province
          zip
          country
        }
        metafields(first: 50) {
          edges {
            node {
              id
              namespace
              key
              value
              type
            }
          }
        }
        createdAt
        updatedAt
        note
        tags
      }
    }
  `;

  let c = null;
  let shopifyFound = false;
  let shopifyResponded = false;
  try {
    const res = await shopifyAdminFetch(CUSTOMER_QUERY, { id: shopifyId });
    if (res && 'customer' in res) {
      shopifyResponded = true;
      c = res.customer;
      if (c && c.id) shopifyFound = true;
    }
  } catch (err) {
    console.warn(`[CustomerSync] GraphQL fetch warning for ${shopifyId}:`, err.message);
  }

  // 1. Preferred: Upsert from GraphQL enriched customer data
  if (shopifyFound && c && c.id) {
    const marketingState = c.emailMarketingConsent?.marketingState || null;
    const emailSubscribed = marketingState === "SUBSCRIBED" || marketingState === "PENDING";
    const ordersCount = parseInt(c.numberOfOrders || "0", 10) || 0;
    const totalSpent = parseFloat(c.amountSpent?.amount || "0") || 0.0;
    const currency = c.amountSpent?.currencyCode || "INR";

    const city = c.defaultAddress?.city;
    const province = c.defaultAddress?.province;
    const country = c.defaultAddress?.country;
    let location = null;
    if (city || province || country) {
      const parts = [];
      if (city && province) parts.push(`${city} ${province}`);
      else if (city) parts.push(city);
      else if (province) parts.push(province);
      if (country) parts.push(country);
      location = parts.join(", ");
    }

    const { birthday, anniversary, gender, avatarUrl, metafields, unstructured, nectorProps } =
      extractCustomerMetafields(c.metafields?.edges || []);

    const phone = c.phone || (nectorProps?.nector_user_mobile && nectorProps.nector_user_mobile !== "nullnull" ? `+${nectorProps.nector_user_mobile}` : null);

    // Check if customer already exists in PostgreSQL to preserve POS-enriched data
    const existingCustomer = await prisma.shopifyCustomer.findFirst({
      where: {
        OR: [
          { shopifyId: c.id },
          ...(numericId ? [{ shopifyId: numericId }, { shopifyId: `gid://shopify/Customer/${numericId}` }] : [])
        ]
      }
    });

    // Check if customer name from Shopify is a placeholder (user customer, unlock coupon user, etc.)
    const isShopifyNamePlaceholder =
      isPlaceholderCustomerName(c.displayName) ||
      isPlaceholderCustomerName(c.firstName) ||
      isPlaceholderCustomerName(c.lastName);

    let resolvedDisplayName = c.displayName || [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email || "Customer";
    let resolvedFirstName = c.firstName || null;
    let resolvedLastName = c.lastName || null;
    let resolvedPartyId = existingCustomer?.partyId || null;
    let resolvedPartyCode = existingCustomer?.partyCode || null;
    let resolvedPartyName = existingCustomer?.partyName || null;
    let resolvedPosData = existingCustomer?.posData || null;
    let resolvedPosSyncedAt = existingCustomer?.posSyncedAt || null;
    let resolvedCrmCustomerId = existingCustomer?.crmCustomerId || null;
    let resolvedCrmData = existingCustomer?.crmData || null;
    let resolvedCrmSyncedAt = existingCustomer?.crmSyncedAt || null;

    if (isShopifyNamePlaceholder && existingCustomer?.partyName && !isPlaceholderCustomerName(existingCustomer.partyName)) {
      resolvedDisplayName = existingCustomer.partyName;
      const parts = existingCustomer.partyName.trim().split(/\s+/);
      resolvedFirstName = parts[0] || existingCustomer.partyName;
      resolvedLastName = parts.slice(1).join(" ") || null;
    } else {
      const realShopifyName = [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || c.displayName;
      if (realShopifyName && !isShopifyNamePlaceholder) {
        resolvedDisplayName = realShopifyName;
        resolvedFirstName = c.firstName || null;
        resolvedLastName = c.lastName || null;
        if (resolvedPartyId && resolvedPartyCode) {
          resolvedPartyName = realShopifyName;
        }
      }
    }

    if (phone) {
      // Look up POS / CRM customer by 10-digit phone
      const p10 = phone.replace(/\D/g, "").slice(-10);
      if (p10 && p10.length === 10) {
        if (isShopifyNamePlaceholder) {
          const matchedPos = await prisma.shopifyCustomer.findFirst({
            where: {
              partyId: { not: null },
              partyName: { not: null },
              OR: [
                { phone: { endsWith: p10 } },
                { phone: { contains: p10 } }
              ]
            }
          });
          if (matchedPos?.partyName && !isPlaceholderCustomerName(matchedPos.partyName)) {
            resolvedPartyId = matchedPos.partyId;
            resolvedPartyCode = matchedPos.partyCode;
            resolvedPartyName = matchedPos.partyName;
            resolvedPosData = matchedPos.posData;
            resolvedPosSyncedAt = matchedPos.posSyncedAt || new Date();
            resolvedDisplayName = matchedPos.partyName;
            const parts = matchedPos.partyName.trim().split(/\s+/);
            resolvedFirstName = parts[0] || matchedPos.partyName;
            resolvedLastName = parts.slice(1).join(" ") || null;
          }
        }

        if (!resolvedCrmCustomerId) {
          const matchedCrm = await prisma.shopifyCustomer.findFirst({
            where: {
              crmCustomerId: { not: null },
              OR: [
                { phone: { endsWith: p10 } },
                { phone: { contains: p10 } }
              ]
            }
          });
          if (matchedCrm?.crmCustomerId) {
            resolvedCrmCustomerId = matchedCrm.crmCustomerId;
            resolvedCrmData = matchedCrm.crmData;
            resolvedCrmSyncedAt = matchedCrm.crmSyncedAt || new Date();
          }
        }
      }
    }

    const customerData = {
      shopifyId: c.id,
      firstName: resolvedFirstName,
      lastName: resolvedLastName,
      displayName: resolvedDisplayName,
      email: c.email || existingCustomer?.email || null,
      phone: phone || existingCustomer?.phone || null,
      partyId: resolvedPartyId,
      partyCode: resolvedPartyCode,
      partyName: resolvedPartyName,
      posData: resolvedPosData,
      posSyncedAt: resolvedPosSyncedAt,
      crmCustomerId: resolvedCrmCustomerId,
      crmData: resolvedCrmData,
      crmSyncedAt: resolvedCrmSyncedAt,
      emailSubscribed,
      marketingState,
      ordersCount,
      totalSpent,
      currency,
      defaultAddress: c.defaultAddress || existingCustomer?.defaultAddress || null,
      location: location || existingCustomer?.location || null,
      birthday,
      anniversary,
      gender,
      note: c.note || null,
      tags: Array.isArray(c.tags) ? c.tags : [],
      metafields,
      unstructured,
      rawData: {
        ...c,
        avatarUrl,
        metafields: undefined,
      },
      shopifyCreatedAt: c.createdAt ? new Date(c.createdAt) : null,
      shopifyUpdatedAt: c.updatedAt ? new Date(c.updatedAt) : new Date(),
    };

    const saved = await prisma.shopifyCustomer.upsert({
      where: { shopifyId: c.id },
      update: customerData,
      create: customerData,
    });

    console.log(`[CustomerSync] Upserted customer ${shopifyId} (${saved.displayName}) via webhook.`);
    // Automatically sync customer to Ornaverse POS if customer has valid partyId & partyCode
    await syncCustomerToPos(saved);
    return saved;
  }

  // 2. Fallback: Upsert directly from webhook payload if GraphQL is unavailable
  if (payload && (payload.id || numericId)) {
    const rawAddress = payload.default_address || payload.addresses?.[0] || null;
    const city = rawAddress?.city;
    const province = rawAddress?.province;
    const country = rawAddress?.country;
    let location = null;
    if (city || province || country) {
      const parts = [];
      if (city && province) parts.push(`${city} ${province}`);
      else if (city) parts.push(city);
      else if (province) parts.push(province);
      if (country) parts.push(country);
      location = parts.join(", ");
    }

    const emailSubscribed =
      payload.accepts_marketing === true ||
      payload.email_marketing_consent?.state === "subscribed";

    const existingCustomer = await prisma.shopifyCustomer.findFirst({
      where: {
        OR: [
          { shopifyId },
          ...(numericId ? [{ shopifyId: numericId }, { shopifyId: `gid://shopify/Customer/${numericId}` }] : [])
        ]
      }
    });

    const rawName = [payload.first_name, payload.last_name].filter(Boolean).join(" ");
    const isPayloadPlaceholder =
      isPlaceholderCustomerName(rawName) ||
      isPlaceholderCustomerName(payload.first_name) ||
      isPlaceholderCustomerName(payload.last_name);

    let resolvedFallbackName = rawName || payload.email || "Customer";
    let resolvedFallbackFirst = payload.first_name || null;
    let resolvedFallbackLast = payload.last_name || null;
    let fallbackPartyId = existingCustomer?.partyId || null;
    let fallbackPartyCode = existingCustomer?.partyCode || null;
    let fallbackPartyName = existingCustomer?.partyName || null;
    let fallbackPosData = existingCustomer?.posData || null;
    let fallbackPosSyncedAt = existingCustomer?.posSyncedAt || null;
    let fallbackCrmCustomerId = existingCustomer?.crmCustomerId || null;
    let fallbackCrmData = existingCustomer?.crmData || null;
    let fallbackCrmSyncedAt = existingCustomer?.crmSyncedAt || null;

    if (isPayloadPlaceholder && existingCustomer?.partyName && !isPlaceholderCustomerName(existingCustomer.partyName)) {
      resolvedFallbackName = existingCustomer.partyName;
      const parts = existingCustomer.partyName.trim().split(/\s+/);
      resolvedFallbackFirst = parts[0] || existingCustomer.partyName;
      resolvedFallbackLast = parts.slice(1).join(" ") || null;
    } else {
      const realPayloadName = [payload.first_name, payload.last_name].filter(Boolean).join(" ").trim() || rawName;
      if (realPayloadName && !isPayloadPlaceholder) {
        resolvedFallbackName = realPayloadName;
        resolvedFallbackFirst = payload.first_name || null;
        resolvedFallbackLast = payload.last_name || null;
        if (fallbackPartyId && fallbackPartyCode) {
          fallbackPartyName = realPayloadName;
        }
      }
    }

    if (payload.phone) {
      const p10 = String(payload.phone).replace(/\D/g, "").slice(-10);
      if (p10 && p10.length === 10) {
        if (isPayloadPlaceholder) {
          const matchedPos = await prisma.shopifyCustomer.findFirst({
            where: {
              partyId: { not: null },
              partyName: { not: null },
              OR: [
                { phone: { endsWith: p10 } },
                { phone: { contains: p10 } }
              ]
            }
          });
          if (matchedPos?.partyName && !isPlaceholderCustomerName(matchedPos.partyName)) {
            fallbackPartyId = matchedPos.partyId;
            fallbackPartyCode = matchedPos.partyCode;
            fallbackPartyName = matchedPos.partyName;
            fallbackPosData = matchedPos.posData;
            fallbackPosSyncedAt = matchedPos.posSyncedAt || new Date();
            resolvedFallbackName = matchedPos.partyName;
            const parts = matchedPos.partyName.trim().split(/\s+/);
            resolvedFallbackFirst = parts[0] || matchedPos.partyName;
            resolvedFallbackLast = parts.slice(1).join(" ") || null;
          }
        }

        if (!fallbackCrmCustomerId) {
          const matchedCrm = await prisma.shopifyCustomer.findFirst({
            where: {
              crmCustomerId: { not: null },
              OR: [
                { phone: { endsWith: p10 } },
                { phone: { contains: p10 } }
              ]
            }
          });
          if (matchedCrm?.crmCustomerId) {
            fallbackCrmCustomerId = matchedCrm.crmCustomerId;
            fallbackCrmData = matchedCrm.crmData;
            fallbackCrmSyncedAt = matchedCrm.crmSyncedAt || new Date();
          }
        }
      }
    }

    const customerData = {
      shopifyId,
      firstName: resolvedFallbackFirst,
      lastName: resolvedFallbackLast,
      displayName: resolvedFallbackName,
      email: payload.email || existingCustomer?.email || null,
      phone: payload.phone || existingCustomer?.phone || null,
      partyId: fallbackPartyId,
      partyCode: fallbackPartyCode,
      partyName: fallbackPartyName,
      posData: fallbackPosData,
      posSyncedAt: fallbackPosSyncedAt,
      crmCustomerId: fallbackCrmCustomerId,
      crmData: fallbackCrmData,
      crmSyncedAt: fallbackCrmSyncedAt,
      emailSubscribed,
      marketingState: payload.email_marketing_consent?.state || (payload.accepts_marketing ? "SUBSCRIBED" : "NOT_SUBSCRIBED"),
      ordersCount: parseInt(payload.orders_count || "0", 10) || 0,
      totalSpent: parseFloat(payload.total_spent || "0") || 0.0,
      currency: payload.currency || "INR",
      defaultAddress: rawAddress ? {
        address1: rawAddress.address1 || null,
        address2: rawAddress.address2 || null,
        city: rawAddress.city || null,
        province: rawAddress.province || null,
        zip: rawAddress.zip || null,
        country: rawAddress.country || null,
      } : (existingCustomer?.defaultAddress || null),
      location: location || existingCustomer?.location || null,
      note: payload.note || null,
      tags: typeof payload.tags === "string" ? payload.tags.split(",").map(t => t.trim()) : (Array.isArray(payload.tags) ? payload.tags : []),
      shopifyCreatedAt: payload.created_at ? new Date(payload.created_at) : null,
      shopifyUpdatedAt: payload.updated_at ? new Date(payload.updated_at) : new Date(),
    };

    const saved = await prisma.shopifyCustomer.upsert({
      where: { shopifyId },
      update: customerData,
      create: customerData,
    });

    console.log(`[CustomerSync] Upserted customer from webhook payload ${shopifyId} (${saved.displayName}).`);
    // Automatically sync customer to Ornaverse POS if customer has valid partyId & partyCode
    await syncCustomerToPos(saved);
    return saved;
  }

  // 3. If Shopify confirmed customer does not exist and no payload, treat as deleted
  if (shopifyResponded && c === null) {
    console.log(`[CustomerSync] Customer ${shopifyId} not found in Shopify (likely deleted). Cleaning up from PostgreSQL.`);
    await deleteSingleCustomer(shopifyId);
    return { shopifyId, deleted: true };
  }

  throw new Error(`Customer ${shopifyId} could not be resolved from GraphQL or payload.`);
}

/**
 * Delete a customer from PostgreSQL upon customers/delete webhook
 */
export async function deleteSingleCustomer(rawId) {
  const numericId = String(rawId || "").replace(/\D/g, "");
  const gid = `gid://shopify/Customer/${numericId}`;

  const deleted = await prisma.shopifyCustomer.deleteMany({
    where: {
      OR: [
        { shopifyId: gid },
        { shopifyId: numericId },
        { shopifyId: String(rawId) },
      ]
    }
  });

  console.log(`[CustomerSync] Deleted customer ${rawId} from PostgreSQL (records deleted: ${deleted.count}).`);
  return deleted;
}
