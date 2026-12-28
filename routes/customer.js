import { shopifyStorefrontFetch, shopifyAdminFetch, shopifyAdminRestFetch } from "../utils/shopify.js";
import { prisma } from "../utils/prisma.js";
import { posSyncState, runPosCustomerSync, isPlaceholderCustomerName, getOrnaverseToken } from "../utils/posCustomerSync.js";
import { crmSyncState, runCrmCustomerSync, retrieveCrmCustomer } from "../utils/crmCustomerSync.js";
import { zohoSyncState, runZohoCustomerSync } from "../utils/zohoCustomerSync.js";
import {
  getOrderStatusDb,
  getClickPostTrackingUrl,
  extractCpIdFromUrl,
  isDeliveredText,
  isCancelledStatusText,
  resolveOrderStageStatus,
  resolveOrderTrackingInfo,
} from "../utils/orderStatusHelper.js";
import { findInvoiceForOrder, findInvoicesForOrders, renderInvoicePdf, getOrderSpecs } from "../utils/ornaverseInvoice.js";

const ADDRESS_FIELDS = `
  id
  address1
  address2
  city
  company
  country
  firstName
  lastName
  phone
  province
  zip
  formatted(withName: true, withCompany: true)
`;

const ADMIN_ADDRESS_FIELDS = `
  id
  address1
  address2
  city
  company
  country
  firstName
  lastName
  phone
  province
  zip
  formatted
`;

function getErrorMessage(errors = []) {
  return errors[0]?.message || "Unable to process request";
}

/**
 * Shopify parses a bare 10-digit number as North American (+1), so Indian mobiles
 * typed without a country code were saved as "+1 99673 37489". Send E.164 +91 for
 * India addresses, and repair already-saved "+1<Indian mobile>" values on read.
 */
function normalizeIndianPhone(phone, country) {
  const raw = String(phone || "").trim();
  if (!raw) return "";
  const isIndia = !country || /^(india|in|ind)$/i.test(String(country).trim());
  if (!isIndia) return raw;
  const digits = raw.replace(/\D/g, "");
  let local = null;
  if (digits.length === 10) local = digits;
  else if (digits.length === 12 && digits.startsWith("91")) local = digits.slice(2);
  else if (digits.length === 11 && (digits.startsWith("0") || digits.startsWith("1"))) local = digits.slice(1);
  return local && /^[6-9]/.test(local) ? `+91${local}` : raw;
}

function normalizeAddress(address) {
  if (!address) return null;
  return {
    id: address.id,
    firstName: address.firstName || "",
    lastName: address.lastName || "",
    company: address.company || "",
    address1: address.address1 || "",
    address2: address.address2 || "",
    city: address.city || "",
    province: address.province || "",
    zip: address.zip || "",
    country: address.country || "",
    phone: normalizeIndianPhone(address.phone, address.country),
    formatted: Array.isArray(address.formatted) ? address.formatted.filter(Boolean) : [],
  };
}

function buildAddressInput(payload = {}) {
  return {
    firstName: payload.firstName?.trim() || "",
    lastName: payload.lastName?.trim() || "",
    company: payload.company?.trim() || "",
    address1: payload.address1?.trim() || "",
    address2: payload.address2?.trim() || "",
    city: payload.city?.trim() || "",
    province: payload.province?.trim() || "",
    zip: payload.zip?.trim() || "",
    country: payload.country?.trim() || "",
    phone: normalizeIndianPhone(payload.phone, payload.country),
  };
}

async function getCustomerId(customerAccessToken) {
  const data = await shopifyStorefrontFetch(`
    query($customerAccessToken: String!) {
      customer(customerAccessToken: $customerAccessToken) { id }
    }
  `, { customerAccessToken });
  return data?.customer?.id;
}

async function fetchCustomerAddresses(customerAccessToken, customerId = null) {
  let data;
  
  if (customerId) {
    data = await shopifyAdminFetch(
      `
        query CustomerAddresses($id: ID!) {
          customer(id: $id) {
            id
            firstName
            lastName
            email
            phone
            defaultAddress { ${ADMIN_ADDRESS_FIELDS} }
            addresses(first: 50) { ${ADMIN_ADDRESS_FIELDS} }
          }
        }
      `,
      { id: customerId }
    );
  } else {
    data = await shopifyStorefrontFetch(
      `
        query CustomerAddresses($customerAccessToken: String!) {
          customer(customerAccessToken: $customerAccessToken) {
            id
            firstName
            lastName
            email
            phone
            defaultAddress { ${ADDRESS_FIELDS} }
            addresses(first: 50) { edges { node { ${ADDRESS_FIELDS} } } }
          }
        }
      `,
      { customerAccessToken }
    );
  }

  const customer = data?.customer;
  if (!customer) throw new Error("Customer not found");

  const addressList = Array.isArray(customer.addresses) 
    ? customer.addresses 
    : (customer.addresses?.edges || []).map(({ node }) => node);

  const addressIds = addressList.map(node => node?.id).filter(Boolean);
  let metaMap = new Map();

  try {
    const metaRows = addressIds.length
      ? await prisma.customerAddressMeta.findMany({ where: { addressId: { in: addressIds } } })
      : [];
    metaMap = new Map(metaRows.map((row) => [row.addressId, row.gstin || ""]));
  } catch (error) {
    console.error("GSTIN metadata read error:", error);
  }

  const defaultAddressId = customer.defaultAddress?.id || null;
  const addresses = addressList.map(node => {
    const normalized = normalizeAddress(node);
    return {
      ...normalized,
      gstin: metaMap.get(normalized?.id) || "",
      isDefault: normalized?.id === defaultAddressId,
    };
  });

  return {
    customer: {
      id: customer.id,
      firstName: customer.firstName || "",
      lastName: customer.lastName || "",
      email: customer.email || "",
      phone: customer.phone || "",
    },
    defaultAddressId,
    addresses,
  };
}

async function setDefaultAddress(customerAccessToken, addressId, customerId = null) {
  if (customerId) {
    const numericCustomerId = customerId.replace("gid://shopify/Customer/", "").split("?")[0];
    const numericAddressId = addressId.replace("gid://shopify/MailingAddress/", "").split("?")[0];
    const SHOP = process.env.SHOPIFYSTORE || "luciraonline";
    const res = await fetch(`https://${SHOP}.myshopify.com/admin/api/2024-10/customers/${numericCustomerId}/addresses/${numericAddressId}/default.json`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": process.env.ADMIN_TOKEN }
    });
    if (!res.ok) throw new Error("Failed to set default address");
    return;
  }

  const data = await shopifyStorefrontFetch(
    `
      mutation CustomerDefaultAddressUpdate($customerAccessToken: String!, $addressId: ID!) {
        customerDefaultAddressUpdate(customerAccessToken: $customerAccessToken, addressId: $addressId) {
          customer { id }
          customerUserErrors { field message }
        }
      }
    `,
    { customerAccessToken, addressId }
  );
  const errors = data.customerDefaultAddressUpdate?.customerUserErrors || [];
  if (errors.length) throw new Error(getErrorMessage(errors));
}

export default async function customerRoutes(fastify) {
  fastify.addHook("preHandler", async (request, reply) => {
    if (request.url.includes("/api/customer")) {
      const authHeader = request.headers.authorization;
      if (authHeader && authHeader.startsWith("Bearer ")) {
        const sessionToken = authHeader.split(" ")[1];
        
        // Fast-path: if they somehow still send a Shopify customerAccessToken,
        // we could try to look it up, but we want to enforce local sessionTokens.
        try {
          const session = await prisma.session.findUnique({ where: { sessionToken } });
          if (session && session.customerId) {
            if (session.expiresAt && new Date(session.expiresAt) < new Date()) {
              await prisma.session.delete({ where: { sessionToken } }).catch(() => {});
            } else {
              request.customerId = `gid://shopify/Customer/${session.customerId}`;
            }
          } else {
            // For backward compatibility (if user hasn't logged out yet)
            request.customerAccessToken = sessionToken;
          }
        } catch(e) {
           console.error("Session lookup error:", e);
        }
      }
    }
  });

  fastify.get('/profile/avatar', async (request, reply) => {
    try {
      if (!request.customerId && !request.customerAccessToken) return reply.status(401).send({ error: "Unauthorized" });

      const customerId = request.customerId || await getCustomerId(request.customerAccessToken);
      if (!customerId) return reply.status(404).send({ error: "Customer not found" });

      const profile = await prisma.customerProfile.findUnique({ where: { customerId } });
      if (profile?.avatarUrl) {
        return reply.send({ avatar: profile.avatarUrl });
      }

      const avatarRecord = await prisma.customerAvatar.findUnique({ where: { userId: customerId } });
      if (avatarRecord?.avatarUrl) {
        return reply.send({ avatar: avatarRecord.avatarUrl });
      }

      return reply.send({ avatar: null });
    } catch (e) {
      console.error("[Backend GET /profile/avatar] Error:", e);
      return reply.send({ avatar: null });
    }
  });

  fastify.post('/profile/avatar', async (request, reply) => {
    try {
      if (!request.customerId && !request.customerAccessToken) return reply.status(401).send({ error: "Unauthorized" });

      const customerId = request.customerId || await getCustomerId(request.customerAccessToken);
      if (!customerId) return reply.status(404).send({ error: "Customer not found" });

      const fileData = await request.file();
      if (!fileData) return reply.status(400).send({ error: "No file uploaded" });

      const buffer = await fileData.toBuffer();
      const base64Image = `data:${fileData.mimetype};base64,${buffer.toString('base64')}`;

      await prisma.customerProfile.upsert({
        where: { customerId },
        update: { avatarUrl: base64Image, updatedAt: new Date() },
        create: { customerId, avatarUrl: base64Image, updatedAt: new Date() }
      });

      return reply.send({ success: true, url: base64Image });
    } catch (err) {
      console.error("[Backend POST /customer/profile/avatar] Error:", err);
      return reply.status(500).send({ error: err.message });
    }
  });

  fastify.get("/profile", async (request, reply) => {
    try {
      if (!request.customerId && !request.customerAccessToken) return reply.status(401).send({ error: "Unauthorized" });

      if (request.customerId) {
        // Use Admin API
        const data = await shopifyAdminFetch(`
          query($id: ID!) {
            customer(id: $id) {
              id firstName lastName email phone
              defaultAddress { phone }
            }
          }
        `, { id: request.customerId });
        if (!data?.customer) return reply.status(404).send({ error: "Customer not found" });
        return reply.send({
          customer: {
            ...data.customer,
            phone: data.customer.phone || data.customer.defaultAddress?.phone || null
          }
        });
      }

      // Backward compatibility using Storefront API
      try {
        const data = await shopifyStorefrontFetch(`
          query($customerAccessToken: String!) {
            customer(customerAccessToken: $customerAccessToken) {
              id firstName lastName email phone
              defaultAddress { phone }
            }
          }
        `, { customerAccessToken: request.customerAccessToken });

        if (!data?.customer) return reply.status(404).send({ error: "Customer not found" });

        return reply.send({
          customer: {
            ...data.customer,
            phone: data.customer.phone || data.customer.defaultAddress?.phone || null
          }
        });
      } catch (err) {
        if (err.message && err.message.includes("unauthenticated_read_customers")) {
          return reply.status(401).send({ error: "Storefront token lacks required scopes. Re-login required." });
        }
        throw err;
      }
    } catch (error) {
      return reply.status(500).send({ error: error.message });
    }
  });

  fastify.patch("/profile", async (request, reply) => {
    try {
      if (!request.customerId && !request.customerAccessToken) return reply.status(401).send({ error: "Unauthorized" });

      const rawCustomerId = request.customerId || await getCustomerId(request.customerAccessToken);
      const customerId = rawCustomerId ? rawCustomerId.split("?")[0] : null;
      if (!customerId) return reply.status(404).send({ error: "Customer not found" });

      const { firstName, lastName, phone } = request.body;

      const data = await shopifyAdminFetch(`
        mutation customerUpdate($input: CustomerInput!) {
          customerUpdate(input: $input) {
            customer { id firstName lastName phone }
            userErrors { field message }
          }
        }
      `, { input: { id: customerId, firstName, lastName, phone } });

      if (data?.customerUpdate?.userErrors?.length > 0) {
        return reply.status(400).send({ error: data.customerUpdate.userErrors[0].message });
      }

      return reply.send({ customer: data.customerUpdate.customer });
    } catch (error) {
      return reply.status(500).send({ error: error.message });
    }
  });

  fastify.get("/addresses", async (request, reply) => {
    try {
      if (!request.customerId && !request.customerAccessToken) return reply.status(401).send({ error: "Unauthorized" });
      return reply.send(await fetchCustomerAddresses(request.customerAccessToken, request.customerId));
    } catch (error) {
      return reply.send({ customer: null, defaultAddressId: null, addresses: [] });
    }
  });

  fastify.post("/address/create", async (request, reply) => {
    try {
      if (!request.customerId && !request.customerAccessToken) return reply.status(401).send({ error: "Unauthorized" });

      const body = request.body;
      let addressId;

      if (request.customerId) {
        const numericCustomerId = request.customerId.replace("gid://shopify/Customer/", "").split("?")[0];
        const addressData = {
          first_name: body.address.firstName,
          last_name: body.address.lastName,
          address1: body.address.address1,
          address2: body.address.address2,
          city: body.address.city,
          province: body.address.province,
          zip: body.address.zip,
          country: body.address.country,
          phone: normalizeIndianPhone(body.address.phone, body.address.country),
          company: body.address.company,
        };
        const { data } = await shopifyAdminRestFetch(`customers/${numericCustomerId}/addresses.json`, {}, { method: "POST", body: { address: addressData } });
        if (!data?.customer_address) return reply.status(400).send({ error: "Failed to create address" });
        addressId = `gid://shopify/MailingAddress/${data.customer_address.id}`;
      } else {
        const data = await shopifyStorefrontFetch(
          `
            mutation CustomerAddressCreate($customerAccessToken: String!, $address: MailingAddressInput!) {
              customerAddressCreate(customerAccessToken: $customerAccessToken, address: $address) {
                customerAddress { id }
                customerUserErrors { field message }
              }
            }
          `,
          { customerAccessToken: request.customerAccessToken, address: buildAddressInput(body.address) }
        );
        const payload = data.customerAddressCreate;
        const errors = payload?.customerUserErrors || [];
        if (errors.length) return reply.status(400).send({ error: getErrorMessage(errors) });
        addressId = payload?.customerAddress?.id;
      }

      if (body.makeDefault && addressId) {
        await setDefaultAddress(request.customerAccessToken, addressId, request.customerId);
      }

      if (addressId && body.address?.gstin) {
        await prisma.customerAddressMeta.upsert({
          where: { addressId },
          update: { gstin: body.address.gstin, updatedAt: new Date() },
          create: { addressId, gstin: body.address.gstin, updatedAt: new Date() }
        });
      }

      return reply.send(await fetchCustomerAddresses(request.customerAccessToken, request.customerId));
    } catch (error) {
      return reply.status(500).send({ error: error.message || "Failed to add address" });
    }
  });

  fastify.post("/address/update", async (request, reply) => {
    try {
      if (!request.customerId && !request.customerAccessToken) return reply.status(401).send({ error: "Unauthorized" });

      const body = request.body;
      if (!body.addressId) return reply.status(400).send({ error: "Address id required" });

      if (body.mode === "default") {
        await setDefaultAddress(request.customerAccessToken, body.addressId, request.customerId);
        return reply.send(await fetchCustomerAddresses(request.customerAccessToken, request.customerId));
      }

      if (request.customerId) {
        const numericCustomerId = request.customerId.replace("gid://shopify/Customer/", "").split("?")[0];
        const numericAddressId = body.addressId.replace("gid://shopify/MailingAddress/", "").split("?")[0];
        const addressData = {
          first_name: body.address.firstName,
          last_name: body.address.lastName,
          address1: body.address.address1,
          address2: body.address.address2,
          city: body.address.city,
          province: body.address.province,
          zip: body.address.zip,
          country: body.address.country,
          phone: normalizeIndianPhone(body.address.phone, body.address.country),
          company: body.address.company,
        };
        const { data } = await shopifyAdminRestFetch(`customers/${numericCustomerId}/addresses/${numericAddressId}.json`, {}, { method: "PUT", body: { address: addressData } });
        if (!data?.customer_address) return reply.status(400).send({ error: "Failed to update address" });
      } else {
        const data = await shopifyStorefrontFetch(
          `
            mutation CustomerAddressUpdate($customerAccessToken: String!, $id: ID!, $address: MailingAddressInput!) {
              customerAddressUpdate(customerAccessToken: $customerAccessToken, id: $id, address: $address) {
                customerAddress { id }
                customerUserErrors { field message }
              }
            }
          `,
          { customerAccessToken: request.customerAccessToken, id: body.addressId, address: buildAddressInput(body.address) }
        );
        const payload = data.customerAddressUpdate;
        const errors = payload?.customerUserErrors || [];
        if (errors.length) return reply.status(400).send({ error: getErrorMessage(errors) });
      }

      if (body.makeDefault) {
        await setDefaultAddress(request.customerAccessToken, body.addressId, request.customerId);
      }

      if (body.address?.gstin) {
        await prisma.customerAddressMeta.upsert({
          where: { addressId: body.addressId },
          update: { gstin: body.address.gstin, updatedAt: new Date() },
          create: { addressId: body.addressId, gstin: body.address.gstin, updatedAt: new Date() }
        });
      }

      return reply.send(await fetchCustomerAddresses(request.customerAccessToken, request.customerId));
    } catch (error) {
      return reply.status(500).send({ error: error.message || "Failed to update address" });
    }
  });

  fastify.post("/address/delete", async (request, reply) => {
    try {
      if (!request.customerId && !request.customerAccessToken) return reply.status(401).send({ error: "Unauthorized" });

      const { addressId } = request.body;
      if (!addressId) return reply.status(400).send({ error: "Address id required" });

      if (request.customerId) {
        const numericCustomerId = request.customerId.replace("gid://shopify/Customer/", "").split("?")[0];
        const numericAddressId = addressId.replace("gid://shopify/MailingAddress/", "").split("?")[0];
        await shopifyAdminRestFetch(`customers/${numericCustomerId}/addresses/${numericAddressId}.json`, {}, { method: "DELETE" });
      } else {
        const data = await shopifyStorefrontFetch(
          `
            mutation CustomerAddressDelete($customerAccessToken: String!, $id: ID!) {
              customerAddressDelete(customerAccessToken: $customerAccessToken, id: $id) {
                deletedCustomerAddressId
                customerUserErrors { field message }
              }
            }
          `,
          { customerAccessToken: request.customerAccessToken, id: addressId }
        );
        const errors = data.customerAddressDelete?.customerUserErrors || [];
        if (errors.length) return reply.status(400).send({ error: getErrorMessage(errors) });
      }

      await prisma.customerAddressMeta.deleteMany({ where: { addressId } });

      return reply.send(await fetchCustomerAddresses(request.customerAccessToken, request.customerId));
    } catch (error) {
      return reply.status(500).send({ error: error.message || "Failed to remove address" });
    }
  });

  fastify.get("/orders", async (request, reply) => {
    try {
      if (!request.customerId && !request.customerAccessToken) return reply.status(401).send({ error: "Unauthorized" });

      const customerId = request.customerId || await getCustomerId(request.customerAccessToken);
      if (!customerId) return reply.status(404).send({ error: "Customer not found" });

      const numericCustomerId = customerId.split('/').pop();
      
      const cursor = request.query.cursor;
      const limit = parseInt(request.query.limit) || 5;
      
      const params = { limit };
      if (cursor) {
        params.page_info = cursor;
      } else {
        params.customer_id = numericCustomerId;
        params.status = 'any';
      }

      const { data, linkHeader } = await shopifyAdminRestFetch('orders.json', params);

      let nextCursor = null;
      if (linkHeader) {
        const links = linkHeader.split(',');
        const nextLink = links.find(l => l.includes('rel="next"'));
        if (nextLink) {
          const urlMatch = nextLink.match(/page_info=([^>]+)>/);
          if (urlMatch) nextCursor = urlMatch[1];
        }
      }

      const ordersRaw = data.orders || [];

      const representativeItems = ordersRaw.map(order => {
        const sortedItems = [...(order.line_items || [])].sort((a, b) => {
          const aIsInsurance = a.name.toLowerCase().includes('insurance');
          const bIsInsurance = b.name.toLowerCase().includes('insurance');
          if (aIsInsurance && !bIsInsurance) return 1;
          if (!aIsInsurance && bIsInsurance) return -1;
          return parseFloat(b.price || 0) - parseFloat(a.price || 0);
        });
        return sortedItems[0];
      });

      const productIds = [...new Set(representativeItems.map(item => item?.product_id).filter(Boolean))];
      let productImages = {};
      if (productIds.length > 0) {
        try {
          const { data: productsData } = await shopifyAdminRestFetch('products.json', { ids: productIds.join(',') });
          (productsData.products || []).forEach(p => { productImages[p.id] = p.image?.src; });
        } catch (e) {
           fastify.log.error("Failed to fetch product images", e);
        }
      }

      // Fetch custom order statuses from MongoDB (synced from ERP / ClickPost / WebEngage webhooks)
      // Match by orderNumber, RVP suffix, documentNo, AND order_workflows.documentNo (same as /orders/:id)
      const orderNumbers = ordersRaw.map((o) => String(o.order_number || o.name || "").replace(/^[#\s]+/, "").trim()).filter(Boolean);
      const orderIdsNum = ordersRaw.map((o) => Number(o.id)).filter((n) => !Number.isNaN(n));
      const customStatusesMap = {};
      try {
        const db = await getOrderStatusDb();
        if (db && orderNumbers.length > 0) {
          const wfDocToOrderNum = new Map();
          const wfDocs = await db.collection("order_workflows").find({
            $or: [
              { orderNumber: { $in: orderNumbers.concat(orderNumbers.map((n) => `#${n}`)) } },
              ...(orderIdsNum.length ? [{ orderId: { $in: orderIdsNum } }] : []),
            ],
          }).toArray();
          const wfDocNos = [];
          for (const wf of wfDocs) {
            const num = String(wf.orderNumber || "").replace(/^[#\s]+/, "").trim();
            if (wf.documentNo && num) {
              wfDocNos.push(wf.documentNo);
              wfDocToOrderNum.set(wf.documentNo, num);
            }
          }

          const customStatuses = await db.collection("order_statuses").find({
            $or: [
              { orderNumber: { $in: orderNumbers.concat(orderNumbers.map((n) => `${n}RVP`)) } },
              { documentNo: { $in: orderNumbers.map((n) => `#${n}`).concat(orderNumbers).concat(wfDocNos) } },
              { reference_number: { $in: orderNumbers.map((n) => `${n}RVP`) } },
            ],
          }).toArray();
          customStatuses.forEach((cs) => {
            const fromWf = cs.documentNo ? wfDocToOrderNum.get(cs.documentNo) : null;
            const rawNum = fromWf || cs.orderNumber || String(cs.documentNo || "").replace(/^[#\s]+/, "").trim();
            const baseNum = String(rawNum || "").replace(/rvp$/i, "").trim();
            if (baseNum && (!customStatusesMap[baseNum] || cs.clickpost_status_bucket != null || cs.is_rvp)) {
              customStatusesMap[baseNum] = cs;
            }
          });
        }
      } catch (dbErr) {
        fastify.log.warn("[Backend /customer/orders] Custom order status lookup failed (non-fatal):", dbErr.message);
      }

      // OrnaVerse invoices for all listed orders in one batch call (non-fatal)
      let invoicesByOrderId = new Map();
      try {
        invoicesByOrderId = await findInvoicesForOrders(ordersRaw.filter((o) => !o.cancelled_at).map((o) => o.id));
      } catch (invErr) {
        fastify.log.warn("[Backend /customer/orders] Invoice batch lookup failed (non-fatal):", invErr.message);
      }

      const isInsuranceItem = (item) =>
        (item?.name || "").toLowerCase().includes("insurance") || String(item?.variant_id || "") === "47709366026458";
      const propValue = (props, key) =>
        (Array.isArray(props) ? props.find((p) => (p.name || p.key) === key)?.value : props?.[key]) || null;

      const orders = ordersRaw.map((order, index) => {
        const repItem = representativeItems[index];
        const orderNumStr = String(order.order_number || order.name || "").replace(/^[#\s]+/, "").trim();
        const customStatus = customStatusesMap[orderNumStr] || null;
        const { finalStatus, customStatusText, isReverse, isCancelled } = resolveOrderStageStatus(order, customStatus);
        const effectiveReasonDesc =
          finalStatus === "Delivered" && !isDeliveredText(customStatusText)
            ? "Delivered"
            : (customStatusText && !isCancelledStatusText(customStatusText) ? customStatusText : null);

        return {
          id: order.admin_graphql_api_id,
          orderNumber: orderNumStr || order.name,
          customerEmail: order.customer?.email || "",
          date: new Date(order.processed_at).toLocaleDateString('en-IN', { year: 'numeric', month: 'long', day: 'numeric' }),
          processedAt: order.processed_at,
          status: finalStatus,
          isReverse,
          customStatus,
          reason_status_description: effectiveReasonDesc,
          erpStatus: customStatus?.reason_status_description || null,
          documentDate: customStatus?.documentDate || null,
          cancelledAt: order.cancelled_at || null,
          cancelReason: order.cancel_reason || null,
          fulfillmentStatus: order.fulfillment_status || (isCancelled ? 'CANCELLED' : 'UNFULFILLED'),
          fulfillments: (order.fulfillments || []).map((f) => ({
            id: f.id,
            status: f.status,
            shipmentStatus: f.shipment_status || null,
            trackingNumber: f.tracking_number || (f.tracking_numbers && f.tracking_numbers[0]) || null,
          })),
          financialStatus: order.financial_status || 'PENDING',
          amount: new Intl.NumberFormat('en-IN', { style: 'currency', currency: order.currency }).format(order.total_price),
          product: repItem?.name || "Jewelry Item",
          image: propValue(repItem?.properties, '_byj_preview') || ((repItem?.product_id && productImages[repItem.product_id]) ? productImages[repItem.product_id] : "/images/product/1.jpg"),
          lineItems: [...(order.line_items || [])]
            .filter((item) => !propValue(item.properties, '_byj_parent') && !(propValue(item.properties, '_byj_group_id') && !propValue(item.properties, '_byj_preview')))
            .map((item) => ({
              title: item.name || item.title,
              quantity: item.quantity,
              price: { amount: item.price, currencyCode: order.currency },
              image: (item.product_id && productImages[item.product_id]) ? productImages[item.product_id] : "/images/product/1.jpg",
              product_id: item.product_id,
              variantId: item.variant_id,
              sku: item.sku,
              properties: item.properties,
            })),
          isInsured: (order.line_items || []).some(isInsuranceItem),
          invoice: invoicesByOrderId.has(String(order.id))
            ? { available: true, ...invoicesByOrderId.get(String(order.id)) }
            : { available: false },
        };
      });

      return reply.send({ orders, nextCursor });
    } catch (error) {
      fastify.log.error("Orders Error:", error);
      return reply.status(500).send({ error: error.message });
    }
  });

  fastify.get('/orders/:id', async (request, reply) => {
    try {
      if (!request.customerId && !request.customerAccessToken) {
        return reply.status(401).send({ error: "Unauthorized" });
      }

      let rawCustomerId;
      try {
        rawCustomerId = request.customerId || await getCustomerId(request.customerAccessToken);
      } catch (err) {
        if (err.message && err.message.includes("unauthenticated_read_customers")) {
          return reply.status(401).send({ error: "Storefront token lacks required scopes. Re-login required." });
        }
        throw err;
      }

      const customerId = rawCustomerId ? rawCustomerId.split("?")[0] : null;
      if (!customerId) return reply.status(404).send({ error: "Customer not found" });

      const numericCustomerId = customerId.split('/').pop();
      const { id } = request.params;

      let customerEmail = null;
      let customerPhone = null;
      try {
        const { data: adminCustomer } = await shopifyAdminRestFetch(`customers/${numericCustomerId}.json`, {});
        customerEmail = adminCustomer?.customer?.email;
        customerPhone = adminCustomer?.customer?.phone;
      } catch (e) {
        fastify.log.warn("Failed to fetch customer details from Admin API", e);
      }

      const { data } = await shopifyAdminRestFetch(`orders/${id}.json`, {});
      
      const orderRaw = data?.order;
      if (!orderRaw) {
        fastify.log.error("Order not found on Shopify:", data);
        return reply.code(404).send({ error: "Order not found on Shopify" });
      }

      const orderEmail = orderRaw.email || orderRaw.contact_email;
      const orderPhone = orderRaw.phone;

      const isOwner = 
        (orderRaw.customer?.id?.toString() === numericCustomerId) || 
        (orderEmail && customerEmail && orderEmail.toLowerCase() === customerEmail.toLowerCase()) ||
        (orderPhone && customerPhone && orderPhone.replace(/\D/g, '') === customerPhone.replace(/\D/g, ''));

      if (!isOwner) {
        fastify.log.error("Customer mismatch:", { expectedId: numericCustomerId, actualId: orderRaw.customer?.id, expectedEmail: customerEmail, actualEmail: orderEmail });
        return reply.code(404).send({ error: "Order does not belong to this customer" });
      }

      const productIds = [...new Set(orderRaw.line_items.map(item => item.product_id).filter(Boolean))];
      let productImages = {};
      if (productIds.length > 0) {
        try {
          const { data: productsData } = await shopifyAdminRestFetch('products.json', { ids: productIds.join(',') });
          (productsData.products || []).forEach(p => { productImages[p.id] = p.image?.src; });
        } catch (e) {
          fastify.log.error("Failed to fetch product images for order details", e);
        }
      }

      const orderNumStr = String(orderRaw.order_number || orderRaw.name || "").replace(/^[#\s]+/, "").trim();
      let customStatus = null;
      try {
        const db = await getOrderStatusDb();
        if (db && orderNumStr) {
          const queryCriteria = [
            { orderNumber: orderNumStr },
            { documentNo: `#${orderNumStr}` },
            { documentNo: orderNumStr },
          ];
          const wf = await db.collection("order_workflows").findOne({
            $or: [
              { orderNumber: `#${orderNumStr}` },
              { orderNumber: orderNumStr },
              ...(orderRaw.id ? [{ orderId: Number(orderRaw.id) }] : []),
            ],
          });
          if (wf?.documentNo) {
            queryCriteria.push({ documentNo: wf.documentNo });
          }
          customStatus = await db.collection("order_statuses").findOne({ $or: queryCriteria });
        }
      } catch (dbErr) {
        fastify.log.warn("[Backend /customer/orders/:id] Custom status lookup failed (non-fatal):", dbErr.message);
      }

      const stageResolved = resolveOrderStageStatus(orderRaw, customStatus);
      const { trackingInfo, cpId, finalStatus } = resolveOrderTrackingInfo(
        orderRaw,
        customStatus,
        orderNumStr,
        stageResolved.finalStatus,
        stageResolved.isReverse
      );

      let invoice = { available: false };
      let specs = null;
      if (!stageResolved.isCancelled && orderRaw.id) {
        let foundInv = null;
        try {
          foundInv = await findInvoiceForOrder(orderRaw.id, orderRaw.order_number);
          if (foundInv) {
            invoice = { available: true, documentNo: foundInv.documentNo, documentDate: foundInv.documentDate };
          }
        } catch (invErr) {
          fastify.log.warn("[Backend /customer/orders/:id] Invoice lookup failed (non-fatal):", invErr.message);
        }
        try {
          specs = await getOrderSpecs(orderRaw.id, orderRaw.order_number, foundInv);
        } catch (specErr) {
          fastify.log.warn("[Backend /customer/orders/:id] Specs lookup failed (non-fatal):", specErr.message);
        }
      }

      const effectiveReasonDesc =
        finalStatus === "Delivered" && !isDeliveredText(stageResolved.customStatusText)
          ? "Delivered"
          : (stageResolved.customStatusText && !isCancelledStatusText(stageResolved.customStatusText) ? stageResolved.customStatusText : null);

      const order = {
        id: orderRaw.admin_graphql_api_id,
        orderNumber: orderNumStr || orderRaw.name,
        customerEmail: orderRaw.customer?.email || "",
        processedAt: orderRaw.processed_at,
        cancelledAt: orderRaw.cancelled_at || null,
        cancelReason: orderRaw.cancel_reason || null,
        status: finalStatus,
        customStatus: customStatus || null,
        reason_status_description: effectiveReasonDesc,
        erpStatus: customStatus?.reason_status_description || null,
        invoice,
        specs,
        documentDate: customStatus?.documentDate || null,
        statusHistory: customStatus?.history || [],
        trackingInfo,
        isReverse: stageResolved.isReverse,
        fulfillmentStatus: orderRaw.fulfillment_status || (stageResolved.isCancelled ? 'CANCELLED' : 'UNFULFILLED'),
        fulfillments: (orderRaw.fulfillments || []).map((f) => {
          const wb = f.tracking_number || (f.tracking_numbers && f.tracking_numbers[0]) || "";
          const urlCpId =
            extractCpIdFromUrl(f.tracking_url) ||
            (Array.isArray(f.tracking_urls) ? f.tracking_urls.map(extractCpIdFromUrl).find(Boolean) : null);
          const fulfillmentCpId =
            urlCpId ||
            cpId ||
            f.courier_partner_id ||
            (String(f.tracking_company || "").toLowerCase().includes("sequel") ? (stageResolved.isReverse ? 165 : 29) : null);
          return {
            id: f.id,
            status: f.status,
            shipmentStatus: f.shipment_status || null,
            updatedAt: f.updated_at || null,
            trackingCompany: f.tracking_company,
            trackingNumber: f.tracking_number,
            trackingNumbers: f.tracking_numbers || (f.tracking_number ? [f.tracking_number] : []),
            trackingUrl: wb ? getClickPostTrackingUrl(wb, fulfillmentCpId, stageResolved.isReverse) : f.tracking_url,
            trackingUrls: wb ? [getClickPostTrackingUrl(wb, fulfillmentCpId, stageResolved.isReverse)] : (f.tracking_urls || (f.tracking_url ? [f.tracking_url] : [])),
          };
        }),
        financialStatus: orderRaw.financial_status || 'PENDING',
        paymentMethods: (orderRaw.payment_gateway_names || []).filter(Boolean),
        totalPrice: { amount: orderRaw.total_price, currencyCode: orderRaw.currency },
        subtotalPrice: { amount: orderRaw.subtotal_price, currencyCode: orderRaw.currency },
        totalTax: { amount: orderRaw.total_tax, currencyCode: orderRaw.currency },
        totalDiscounts: orderRaw.total_discounts,
        shippingAddress: orderRaw.shipping_address ? {
          firstName: orderRaw.shipping_address.first_name,
          lastName: orderRaw.shipping_address.last_name,
          address1: orderRaw.shipping_address.address1,
          address2: orderRaw.shipping_address.address2,
          city: orderRaw.shipping_address.city,
          province: orderRaw.shipping_address.province,
          zip: orderRaw.shipping_address.zip,
          country: orderRaw.shipping_address.country,
          phone: orderRaw.shipping_address.phone
        } : null,
        lineItems: orderRaw.line_items.map(item => ({
          title: item.name || item.title,
          quantity: item.quantity,
          price: { amount: item.price, currencyCode: orderRaw.currency },
          image: (item.product_id && productImages[item.product_id]) ? productImages[item.product_id] : "/images/product/1.jpg",
          product_id: item.product_id,
          variantId: item.variant_id,
          variantTitle: item.variant_title,
          sku: item.sku,
          properties: item.properties
        }))
      };

      return reply.send({ success: true, order });
    } catch (err) {
      fastify.log.error("[Backend /customer/orders/:id] Fetch failed:", err);
      return reply.code(500).send({ error: "Failed to fetch order details" });
    }
  });

  // GET /api/customer/orders/:id/invoice
  // Streams the OrnaVerse invoice PDF ("New Invoice Format") for this order, matching website.
  fastify.get("/orders/:id/invoice", async (request, reply) => {
    try {
      if (!request.customerId && !request.customerAccessToken) {
        return reply.status(401).send({ error: "Unauthorized" });
      }

      let rawCustomerId;
      try {
        rawCustomerId = request.customerId || await getCustomerId(request.customerAccessToken);
      } catch (err) {
        if (err.message && err.message.includes("unauthenticated_read_customers")) {
          return reply.status(401).send({ error: "Storefront token lacks required scopes. Re-login required." });
        }
        throw err;
      }

      const customerId = rawCustomerId ? rawCustomerId.split("?")[0] : null;
      if (!customerId) return reply.status(404).send({ error: "Customer not found" });

      const numericCustomerId = customerId.split("/").pop();
      const { id } = request.params;

      let customerEmail = null;
      let customerPhone = null;
      try {
        const { data: adminCustomer } = await shopifyAdminRestFetch(`customers/${numericCustomerId}.json`, {});
        customerEmail = adminCustomer?.customer?.email;
        customerPhone = adminCustomer?.customer?.phone;
      } catch (e) {
        fastify.log.warn("[Backend /customer/orders/:id/invoice] Failed to fetch customer details", e?.message || e);
      }

      let orderRaw = null;
      try {
        const { data } = await shopifyAdminRestFetch(`orders/${id}.json`, {});
        orderRaw = data?.order;
      } catch (_fetchErr) {
        try {
          const { data } = await shopifyAdminRestFetch(`orders.json?name=${encodeURIComponent("#" + id)}&status=any`, {});
          orderRaw = data?.orders?.[0];
        } catch (fallbackErr) {
          fastify.log.warn("[Backend /customer/orders/:id/invoice] Order fallback search failed:", fallbackErr?.message || fallbackErr);
        }
      }

      if (!orderRaw) {
        return reply.code(404).send({ error: "Order not found" });
      }

      const orderEmail = orderRaw.email || orderRaw.contact_email;
      const orderPhone = orderRaw.phone;
      const isOwner =
        (orderRaw.customer?.id?.toString() === numericCustomerId) ||
        (orderEmail && customerEmail && orderEmail.toLowerCase() === customerEmail.toLowerCase()) ||
        (orderPhone && customerPhone && orderPhone.replace(/\D/g, "") === customerPhone.replace(/\D/g, ""));

      if (!isOwner) {
        return reply.code(404).send({ error: "Order not found" });
      }
      if (orderRaw.cancelled_at) {
        return reply.code(404).send({ error: "Invoice is not available for a cancelled order" });
      }

      const invoice = await findInvoiceForOrder(orderRaw.id, orderRaw.order_number);
      if (!invoice) {
        return reply.code(404).send({ error: "Invoice is not available for this order yet" });
      }

      const pdf = await renderInvoicePdf(invoice.transactionId, invoice.source);
      const safeName = String(invoice.documentNo || `order-${orderRaw.order_number}`).replace(/[^A-Za-z0-9._-]/g, "_");

      return reply
        .header("Content-Type", "application/pdf")
        .header("Content-Disposition", `attachment; filename="Lucira-Invoice-${safeName}.pdf"`)
        .header("Access-Control-Expose-Headers", "Content-Disposition")
        .header("Cache-Control", "private, no-store")
        .send(pdf);
    } catch (err) {
      fastify.log.error("[Backend /customer/orders/:id/invoice] Failed:", err);
      return reply.code(502).send({ error: "Could not generate the invoice right now. Please try again shortly." });
    }
  });

  fastify.get("/dashboard-stats", async (request, reply) => {
     // A dummy implementation.
     return reply.send({
       totalOrders: 0,
       totalSpent: "₹0",
       nectorCoins: 0
     });
  });

  fastify.post("/nector-checkout", async (request, reply) => {
    try {
      const { userId, amount } = request.body;
      if (!userId) {
        return reply.status(400).send({ error: "userId is required" });
      }
      
      const numericId = String(userId).match(/\d+/)?.[0] || userId;
      const customerId = `shopify-${numericId}`;
      const webhookKey = process.env.NECTOR_WEBHOOK_KEY || "1b00001c-26f4-4b62-a601-4f874e63f108";
      
      const nectorRes = await fetch(`https://platform.nector.io/api/open/integrations/customcheckoutwebhook/${webhookKey}`, {
        method: "POST",
        headers: { "x-source": "web", "Content-Type": "application/json" },
        body: JSON.stringify({
          customer_id: customerId,
          action: "list",
          amount: Math.max(Number(amount) || 1, 1)
        }),
      });

      const data = await nectorRes.json();
      return reply.send(data);
    } catch (error) {
      fastify.log.error("Nector Checkout Proxy Error:", error);
      return reply.status(500).send({ error: "Failed to fetch Nector promotions" });
    }
  });

  fastify.get("/customer-oneview/shopify-order-metrics", async (request, reply) => {
    try {
      const customerId = String(request.query.shopifyCustomerId || "").trim();
      const numericCustomerId = customerId.match(/\d+/)?.[0];
      if (!numericCustomerId) return reply.code(400).send({ success: false, error: "Invalid Shopify customer ID" });

      const { data } = await shopifyAdminRestFetch("orders.json", {
        customer_id: numericCustomerId,
        status: "any",
        limit: 250,
        fields: "id,name,total_price,financial_status,cancelled_at,processed_at,created_at",
      });
      const orders = Array.isArray(data?.orders) ? data.orders : [];
      const getAmount = (order) => Number.parseFloat(order.total_price || 0) || 0;
      const cancelledOrders = orders.filter(order => Boolean(order.cancelled_at) || ["cancelled", "voided"].includes(String(order.financial_status || "").toLowerCase()));
      const amounts = orders.map(getAmount);
      const highestOrder = orders.reduce((highest, order) => getAmount(order) > getAmount(highest) ? order : highest, orders[0] || null);

      return reply.send({
        success: true,
        totalOrders: orders.length,
        cancelledOrders: cancelledOrders.length,
        totalAmount: amounts.reduce((sum, amount) => sum + amount, 0),
        highestOrderAmount: highestOrder ? getAmount(highestOrder) : 0,
        highestOrderName: highestOrder?.name || null,
      });
    } catch (error) {
      fastify.log.error("Customer OneView Shopify order metrics error:", error);
      return reply.code(502).send({ success: false, error: "Failed to fetch Shopify order metrics" });
    }
  });

  fastify.get("/customer-oneview/referral-history", async (request, reply) => {
    try {
      const customerId = String(request.query.customerId || "").trim();
      if (!customerId) return reply.code(400).send({ success: false, error: "customerId is required" });

      const numericId = customerId.match(/\d+/)?.[0];
      if (!numericId) return reply.code(400).send({ success: false, error: "Invalid Shopify customer ID" });
      const nectorCustomerId = `shopify-${numericId}`;
      const referralResponse = await fetch(
        `https://refer-earn-385594025448.asia-south1.run.app?customer_id=${encodeURIComponent(nectorCustomerId)}`,
        { headers: { Accept: "application/json" }, cache: "no-store" }
      );
      const referralData = referralResponse.ok ? await referralResponse.json() : {};

      const webhookKey = process.env.NECTOR_WEBHOOK_KEY || "1b00001c-26f4-4b62-a601-4f874e63f108";
      const pointsResponse = await fetch(`https://platform.nector.io/api/open/integrations/customcheckoutwebhook/${webhookKey}`, {
        method: "POST",
        headers: { "x-source": "web", "Content-Type": "application/json" },
        body: JSON.stringify({ customer_id: nectorCustomerId, action: "list", amount: 317352 }),
      });
      const pointsPayload = await pointsResponse.json();
      const pointsData = pointsPayload?.data || pointsPayload || {};
      const parseNectorNumber = (value) => {
        const parsed = Number(String(value ?? "0").replace(/,/g, "").trim());
        return Number.isFinite(parsed) ? parsed : 0;
      };
      return reply.send({
        success: true,
        totalTransactions: parseNectorNumber(referralData.total_referrals),
        coinsEarned: parseNectorNumber(referralData.coins_earned),
        coinsBalance: parseNectorNumber(referralData.coins_balance ?? pointsData.points_balance),
        history: Array.isArray(referralData.history) ? referralData.history : [],
      });
    } catch (error) {
      fastify.log.error("Customer OneView referral history error:", error);
      return reply.code(502).send({ success: false, error: "Failed to fetch referral history" });
    }
  });

  // ── Occasions API ── //
  function formatOccasionRow(row) {
    if (!row) return null;
    return {
      ...row,
      id: row.id,
      occasion_id: row.id,
      customerId: row.customerId,
      relationshipName: row.relationshipName || "",
      relationship_name: row.relationshipName || "",
      occasionName: row.occasionName || "",
      occasion_name: row.occasionName || "",
      occasionTitle: row.occasionTitle || "",
      occasion_title: row.occasionTitle || "",
      eventDate: row.eventDate || "",
      event_date: row.eventDate || "",
    };
  }

  fastify.get("/occasions", async (request, reply) => {
    try {
      const rawId = request.query?.customerId || request.customerId;
      const simpleId = extractNumericCustomerId(rawId);
      if (!simpleId) return reply.code(400).send({ error: "customerId is required" });
      const gid = `gid://shopify/Customer/${simpleId}`;

      const occasions = await prisma.customerOccasion.findMany({
        where: {
          OR: [{ customerId: String(simpleId) }, { customerId: gid }],
        },
        orderBy: { createdAt: "desc" },
      });
      return reply.send({ success: true, data: occasions.map(formatOccasionRow) });
    } catch (error) {
      fastify.log.error("GET /occasions Error:", error);
      return reply.code(500).send({ error: "Failed to fetch occasions" });
    }
  });

  fastify.post("/occasions", async (request, reply) => {
    try {
      const { customerId: bodyCustomerId, relationship_name, occasion_name, occasion_title, event_date } = request.body || {};
      const rawId = bodyCustomerId || request.customerId;
      const simpleId = extractNumericCustomerId(rawId);
      if (!simpleId) return reply.code(400).send({ error: "customerId is required" });
      
      const newOccasion = await prisma.customerOccasion.create({
        data: {
          customerId: String(simpleId),
          relationshipName: String(relationship_name || "").trim(),
          occasionName: String(occasion_name || "").trim(),
          occasionTitle: String(occasion_title || "").trim(),
          eventDate: String(event_date || "").trim(),
        },
      });
      return reply.send({ success: true, data: formatOccasionRow(newOccasion) });
    } catch (error) {
      fastify.log.error("POST /occasions Error:", error);
      return reply.code(500).send({ error: "Failed to create occasion" });
    }
  });

  fastify.delete("/occasions/:id", async (request, reply) => {
    try {
      const { id } = request.params;
      const rawId = request.query?.customerId || request.customerId;
      const simpleId = extractNumericCustomerId(rawId);
      
      const occasion = await prisma.customerOccasion.findUnique({ where: { id } });
      if (!occasion) return reply.code(404).send({ error: "Occasion not found" });
      if (extractNumericCustomerId(occasion.customerId) !== String(simpleId)) {
        return reply.code(403).send({ error: "Unauthorized" });
      }

      await prisma.customerOccasion.delete({ where: { id } });
      return reply.send({ success: true, message: "Deleted successfully" });
    } catch (error) {
      fastify.log.error("DELETE /occasions Error:", error);
      return reply.code(500).send({ error: "Failed to delete occasion" });
    }
  });

  // ── Progress API (Synced with Shopify lucira_profile metafields + local DB) ── //
  function extractNumericCustomerId(rawId = "") {
    const str = String(rawId || "").trim();
    if (!str) return "";
    const cleaned = str.replace("gid://shopify/Customer/", "").split("?")[0];
    const match = cleaned.match(/\d+/);
    return match ? match[0] : cleaned;
  }

  function normalizeProfileDateServer(raw) {
    const str = String(raw || "").trim();
    if (!str) return "";
    const datePart = str.split("T")[0].trim();
    const parts = datePart.split(/[-/]/).map((p) => p.trim());
    if (parts.length === 3) {
      if (parts[0].length === 4 && /^\d{4}$/.test(parts[0])) {
        return `${parts[0]}-${parts[1].padStart(2, "0")}-${parts[2].padStart(2, "0")}`;
      }
      if (parts[2].length === 4 && /^\d{4}$/.test(parts[2])) {
        return `${parts[2]}-${parts[1].padStart(2, "0")}-${parts[0].padStart(2, "0")}`;
      }
    }
    const parsed = new Date(str);
    if (!Number.isNaN(parsed.getTime()) && parsed.getFullYear() > 1900) {
      const y = parsed.getFullYear();
      const m = String(parsed.getMonth() + 1).padStart(2, "0");
      const d = String(parsed.getDate()).padStart(2, "0");
      return `${y}-${m}-${d}`;
    }
    return "";
  }

  function normalizeGenderServer(raw) {
    const v = String(raw || "").trim().toLowerCase();
    if (v === "male" || v === "m") return "Male";
    if (v === "female" || v === "f") return "Female";
    if (v === "other" || v === "others") return "Other";
    return "";
  }

  function normalizeMaritalStatusServer(raw, isMarriedBool) {
    const v = String(raw || "").trim().toLowerCase();
    if (v === "married") return "Married";
    if (v === "unmarried" || v === "single") return "Unmarried";
    if (typeof isMarriedBool === "boolean") {
      return isMarriedBool ? "Married" : "Unmarried";
    }
    return "";
  }

  function normalizeProfessionServer(raw) {
    const v = String(raw || "").trim();
    if (!v) return "";
    const match = ["Homemaker", "Student", "Salaried", "Business", "Other"].find(
      (p) => p.toLowerCase() === v.toLowerCase()
    );
    return match || v;
  }

  function parseCustomerNoteFields(noteStr = "") {
    const out = {};
    if (!noteStr || typeof noteStr !== "string") return out;
    for (const part of noteStr.split(";")) {
      const idx = part.indexOf(":");
      if (idx > 0) {
        const key = part.slice(0, idx).trim().toLowerCase();
        const val = part.slice(idx + 1).trim();
        if (val) out[key] = val;
      }
    }
    return out;
  }

  function normalizeProfileFormServer(raw = {}, extra = {}) {
    const src = raw?.step_1 && typeof raw.step_1 === "object" ? raw.step_1 : raw || {};
    const gender = normalizeGenderServer(src.gender ?? extra.gender);
    const marital_status = normalizeMaritalStatusServer(
      src.marital_status ?? extra.marital_status,
      typeof src.is_married === "boolean" ? src.is_married : extra.is_married
    );
    const date_of_birth = normalizeProfileDateServer(
      src.date_of_birth || src.dob || src.birthday || extra.date_of_birth
    );
    const rawAnniversary = normalizeProfileDateServer(
      src.anniversary_date || src.doa || src.anniversary || extra.anniversary_date
    );
    const anniversary_date = marital_status === "Unmarried" ? "" : rawAnniversary;
    const pincode = String(src.pincode || extra.pincode || "").trim();
    const profession = normalizeProfessionServer(src.profession || extra.profession);
    const first_name = String(src.first_name || extra.first_name || "").trim();
    const last_name = String(src.last_name || extra.last_name || "").trim();
    const email = String(src.email || extra.email || "").trim();
    const mobile_number = String(src.mobile_number || src.phone || extra.mobile_number || "").trim();

    return {
      ...(first_name ? { first_name } : {}),
      ...(last_name ? { last_name } : {}),
      ...(email ? { email } : {}),
      ...(mobile_number ? { mobile_number } : {}),
      gender,
      date_of_birth,
      marital_status,
      anniversary_date,
      pincode,
      profession,
    };
  }

  async function fetchShopifyCustomerProgress(simpleId) {
    if (!simpleId) return null;
    const gid = `gid://shopify/Customer/${simpleId}`;
    try {
      const data = await shopifyAdminFetch(
        `
          query getCustomerProfileProgress($id: ID!) {
            customer(id: $id) {
              id
              firstName
              lastName
              email
              phone
              note
              defaultAddress { zip }
              gender: metafield(namespace: "lucira_profile", key: "gender") { value }
              dob: metafield(namespace: "lucira_profile", key: "date_of_birth") { value }
              marital: metafield(namespace: "lucira_profile", key: "marital_status") { value }
              anniversary: metafield(namespace: "lucira_profile", key: "anniversary_date") { value }
              pincode: metafield(namespace: "lucira_profile", key: "pincode") { value }
              profession: metafield(namespace: "lucira_profile", key: "profession") { value }
              complete: metafield(namespace: "lucira_profile", key: "profile_complete") { value }
              step1About: metafield(namespace: "lucira_profile", key: "profile_step1_about") { value }
              allData: metafield(namespace: "lucira_profile", key: "profile_all_data") { value }
              rewardedSteps: metafield(namespace: "lucira_profile", key: "profile_rewarded_steps") { value }
              customBirthday: metafield(namespace: "custom", key: "birthday") { value }
              customAnniversary: metafield(namespace: "custom", key: "anniversary") { value }
            }
          }
        `,
        { id: gid }
      );

      const c = data?.customer;
      if (!c) return null;

      let step1Json = {};
      if (c.step1About?.value) {
        try {
          step1Json = JSON.parse(c.step1About.value) || {};
        } catch {}
      }
      if (!Object.keys(step1Json).length && c.allData?.value) {
        try {
          const parsedAll = JSON.parse(c.allData.value) || {};
          step1Json = parsedAll.step_1 && typeof parsedAll.step_1 === "object" ? parsedAll.step_1 : parsedAll;
        } catch {}
      }

      let rewardedSteps = [];
      if (c.rewardedSteps?.value) {
        try {
          const parsedSteps = JSON.parse(c.rewardedSteps.value);
          if (Array.isArray(parsedSteps)) rewardedSteps = parsedSteps;
        } catch {}
      }

      const noteFields = parseCustomerNoteFields(c.note);

      const formData = normalizeProfileFormServer(
        {
          gender: c.gender?.value || step1Json.gender || noteFields.gender,
          date_of_birth: c.dob?.value || step1Json.date_of_birth || c.customBirthday?.value || noteFields.dob,
          marital_status: c.marital?.value || step1Json.marital_status || noteFields.marital_status,
          is_married: step1Json.is_married,
          anniversary_date:
            c.anniversary?.value || step1Json.anniversary_date || c.customAnniversary?.value || noteFields.anniversary_date,
          pincode: c.pincode?.value || step1Json.pincode || noteFields.pincode || c.defaultAddress?.zip,
          profession: c.profession?.value || step1Json.profession || noteFields.profession,
          first_name: step1Json.first_name || c.firstName,
          last_name: step1Json.last_name || c.lastName,
          email: step1Json.email || c.email,
          mobile_number: step1Json.mobile_number || c.phone,
        },
        {}
      );

      const explicitComplete = String(c.complete?.value || "").toLowerCase() === "true";
      const step1Rewarded = rewardedSteps.includes(1) || rewardedSteps.includes("1");
      const hasRequiredFields = Boolean(
        formData.gender &&
          formData.date_of_birth &&
          formData.pincode &&
          formData.marital_status &&
          (formData.marital_status !== "Married" || formData.anniversary_date)
      );

      return {
        profileComplete: explicitComplete || step1Rewarded || hasRequiredFields,
        rewardGranted: explicitComplete || step1Rewarded,
        formData,
      };
    } catch (err) {
      fastify.log.warn("Shopify progress fetch failed:", err?.message || err);
      return null;
    }
  }

  fastify.get("/progress", async (request, reply) => {
    try {
      const rawCustomerId =
        request.query?.customerId ||
        request.customerId ||
        (request.customerAccessToken ? await getCustomerId(request.customerAccessToken).catch(() => null) : null);

      const simpleId = extractNumericCustomerId(rawCustomerId);
      if (!simpleId) return reply.code(400).send({ error: "customerId is required" });

      const gid = `gid://shopify/Customer/${simpleId}`;

      const [dbProgress, shopifyProgress] = await Promise.all([
        (async () => {
          try {
            return (
              (await prisma.customerProgress.findUnique({ where: { customerId: String(simpleId) } })) ||
              (await prisma.customerProgress.findUnique({ where: { customerId: gid } }))
            );
          } catch (dbErr) {
            fastify.log.warn("DB customerProgress read warning:", dbErr?.message || dbErr);
            return null;
          }
        })(),
        fetchShopifyCustomerProgress(simpleId),
      ]);

      const dbForm = normalizeProfileFormServer(dbProgress?.formData || {});
      const shopifyForm = shopifyProgress?.formData || {};

      // Merge: prefer Shopify metafield values when present, falling back to local DB values
      const mergedFormData = normalizeProfileFormServer({
        first_name: shopifyForm.first_name || dbForm.first_name || "",
        last_name: shopifyForm.last_name || dbForm.last_name || "",
        email: shopifyForm.email || dbForm.email || "",
        mobile_number: shopifyForm.mobile_number || dbForm.mobile_number || "",
        gender: shopifyForm.gender || dbForm.gender || "",
        date_of_birth: shopifyForm.date_of_birth || dbForm.date_of_birth || "",
        marital_status: shopifyForm.marital_status || dbForm.marital_status || "",
        anniversary_date: shopifyForm.anniversary_date || dbForm.anniversary_date || "",
        pincode: shopifyForm.pincode || dbForm.pincode || "",
        profession: shopifyForm.profession || dbForm.profession || "",
      });

      const hasRequiredFields = Boolean(
        mergedFormData.gender &&
          mergedFormData.date_of_birth &&
          mergedFormData.pincode &&
          mergedFormData.marital_status &&
          (mergedFormData.marital_status !== "Married" || mergedFormData.anniversary_date)
      );

      const profileComplete = Boolean(
        shopifyProgress?.profileComplete || dbProgress?.profileComplete || hasRequiredFields
      );
      const rewardGranted = Boolean(shopifyProgress?.rewardGranted || dbProgress?.rewardGranted);

      // Best-effort backfill local DB when Shopify has profile data not yet in Postgres
      if (shopifyProgress && (profileComplete || Object.values(mergedFormData).some(Boolean))) {
        try {
          await prisma.customerProgress.upsert({
            where: { customerId: String(simpleId) },
            update: {
              profileComplete,
              rewardGranted,
              formData: mergedFormData,
            },
            create: {
              customerId: String(simpleId),
              profileComplete,
              rewardGranted,
              formData: mergedFormData,
            },
          });
        } catch {}
      }

      const progressPayload = {
        customerId: String(simpleId),
        profileComplete,
        rewardGranted,
        formData: mergedFormData,
      };

      return reply.send({
        success: true,
        profile_complete: profileComplete,
        form_data: { step_1: mergedFormData },
        data: progressPayload,
      });
    } catch (error) {
      fastify.log.error("GET /progress Error:", error);
      return reply.code(500).send({ error: "Failed to fetch progress" });
    }
  });

  fastify.post("/progress", async (request, reply) => {
    try {
      const { customerId: bodyCustomerId, formData: rawFormData, profileComplete = true } = request.body || {};
      const rawCustomerId =
        bodyCustomerId ||
        request.customerId ||
        (request.customerAccessToken ? await getCustomerId(request.customerAccessToken).catch(() => null) : null);

      const simpleId = extractNumericCustomerId(rawCustomerId);
      if (!simpleId) return reply.code(400).send({ error: "customerId is required" });

      const gid = `gid://shopify/Customer/${simpleId}`;

      // Check existing state from DB and Shopify so we merge fields and don't double-grant rewards
      const [existingDb, existingShopify] = await Promise.all([
        (async () => {
          try {
            return (
              (await prisma.customerProgress.findUnique({ where: { customerId: String(simpleId) } })) ||
              (await prisma.customerProgress.findUnique({ where: { customerId: gid } }))
            );
          } catch {
            return null;
          }
        })(),
        fetchShopifyCustomerProgress(simpleId),
      ]);

      const priorForm = {
        ...(existingShopify?.formData || {}),
        ...normalizeProfileFormServer(existingDb?.formData || {}),
      };

      const incoming = rawFormData?.step_1 && typeof rawFormData.step_1 === "object" ? rawFormData.step_1 : rawFormData || {};
      const normalizedForm = normalizeProfileFormServer({
        ...priorForm,
        ...incoming,
      });

      const alreadyRewarded = Boolean(existingDb?.rewardGranted || existingShopify?.rewardGranted);
      const isComplete = Boolean(profileComplete);

      // 1. Save metafields to Shopify under `lucira_profile` namespace (same schema as website)
      try {
        const metafieldsInput = [
          {
            ownerId: gid,
            namespace: "lucira_profile",
            key: "profile_complete",
            type: "boolean",
            value: isComplete ? "true" : "false",
          },
        ];

        const textFields = [
          ["gender", normalizedForm.gender],
          ["date_of_birth", normalizedForm.date_of_birth],
          ["marital_status", normalizedForm.marital_status],
          ["pincode", normalizedForm.pincode],
          ["profession", normalizedForm.profession],
        ];

        if (normalizedForm.marital_status === "Married" && normalizedForm.anniversary_date) {
          textFields.push(["anniversary_date", normalizedForm.anniversary_date]);
        }

        for (const [key, val] of textFields) {
          if (val !== undefined && val !== null && String(val).trim() !== "") {
            metafieldsInput.push({
              ownerId: gid,
              namespace: "lucira_profile",
              key,
              type: "single_line_text_field",
              value: String(val).trim(),
            });
          }
        }

        const step1Payload = {
          gender: normalizedForm.gender ? normalizedForm.gender.toLowerCase() : "",
          date_of_birth: normalizedForm.date_of_birth || "",
          marital_status: normalizedForm.marital_status || "",
          is_married: normalizedForm.marital_status === "Married",
          anniversary_date: normalizedForm.marital_status === "Married" ? normalizedForm.anniversary_date || "" : "",
          pincode: normalizedForm.pincode || "",
          profession: normalizedForm.profession || "",
          ...(normalizedForm.first_name ? { first_name: normalizedForm.first_name } : {}),
          ...(normalizedForm.last_name ? { last_name: normalizedForm.last_name } : {}),
          ...(normalizedForm.email ? { email: normalizedForm.email } : {}),
          ...(normalizedForm.mobile_number ? { mobile_number: normalizedForm.mobile_number } : {}),
        };

        metafieldsInput.push({
          ownerId: gid,
          namespace: "lucira_profile",
          key: "profile_step1_about",
          type: "json",
          value: JSON.stringify(step1Payload),
        });

        await shopifyAdminFetch(
          `
            mutation setCustomerProfileMetafields($metafields: [MetafieldsSetInput!]!) {
              metafieldsSet(metafields: $metafields) {
                metafields { key value }
                userErrors { field message }
              }
            }
          `,
          { metafields: metafieldsInput }
        );

        if (normalizedForm.marital_status !== "Married" || !normalizedForm.anniversary_date) {
          await shopifyAdminFetch(
            `
              mutation clearCustomerAnniversary($metafields: [MetafieldIdentifierInput!]!) {
                metafieldsDelete(metafields: $metafields) {
                  deletedMetafields { key }
                  userErrors { field message }
                }
              }
            `,
            {
              metafields: [{ ownerId: gid, namespace: "lucira_profile", key: "anniversary_date" }],
            }
          ).catch(() => {});
        }
      } catch (shopifyErr) {
        fastify.log.error("Failed to save lucira_profile metafields to Shopify:", shopifyErr);
      }

      // 2. Save to local Postgres DB (best-effort so DB schema issues never break profile saving)
      let rewardGranted = alreadyRewarded;
      try {
        await prisma.customerProgress.upsert({
          where: { customerId: String(simpleId) },
          update: {
            profileComplete: isComplete,
            rewardGranted,
            formData: normalizedForm,
          },
          create: {
            customerId: String(simpleId),
            profileComplete: isComplete,
            rewardGranted,
            formData: normalizedForm,
          },
        });
      } catch (dbErr) {
        fastify.log.warn("DB customerProgress upsert warning:", dbErr?.message || dbErr);
      }

      // 3. Grant 500 Nector points if profile is complete and reward not yet granted
      if (isComplete && !alreadyRewarded) {
        fastify.log.info(`Granting 500 Nector points to customer ${simpleId} for profile completion.`);
        try {
          const NECTOR_API_KEY = process.env.NECTOR_API_KEY;
          const NECTOR_TRIGGER_ID = process.env.NECTOR_PROFILE_TRIGGER_ID || "bd5142d5-390f-4d32-b988-0d906049b868";
          if (NECTOR_API_KEY) {
            const nectorRes = await fetch("https://platform.nector.io/api/v2/merchant/activities", {
              method: "POST",
              headers: {
                "x-apikey": NECTOR_API_KEY,
                "x-source": "web",
                "Content-Type": "application/json",
                Accept: "application/json",
              },
              body: JSON.stringify({
                trigger_id: NECTOR_TRIGGER_ID,
                customer_id: `shopify-${simpleId}`,
              }),
            });
            if (nectorRes.ok) {
              rewardGranted = true;
            }
          }
          if (rewardGranted) {
            try {
              await prisma.customerProgress.update({
                where: { customerId: String(simpleId) },
                data: { rewardGranted: true },
              });
            } catch {}
          }
        } catch (e) {
          fastify.log.error("Failed to grant Nector points:", e);
        }
      }

      const progressPayload = {
        customerId: String(simpleId),
        profileComplete: isComplete,
        rewardGranted,
        formData: normalizedForm,
      };

      return reply.send({
        success: true,
        profile_complete: isComplete,
        form_data: { step_1: normalizedForm },
        data: progressPayload,
      });
    } catch (error) {
      fastify.log.error("POST /progress Error:", error);
      return reply.code(500).send({ error: "Failed to update progress" });
    }
  });
  fastify.delete("/account", async (request, reply) => {
    try {
      if (!request.customerId && !request.customerAccessToken) return reply.status(401).send({ error: "Unauthorized" });

      const customerId = request.customerId || await getCustomerId(request.customerAccessToken);
      if (!customerId) return reply.status(404).send({ error: "Customer not found" });

      const numericCustomerId = customerId.replace("gid://shopify/Customer/", "").split("?")[0];
      const SHOP = process.env.SHOPIFYSTORE || "luciraonline";
      const res = await fetch(`https://${SHOP}.myshopify.com/admin/api/2024-10/customers/${numericCustomerId}.json`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": process.env.ADMIN_TOKEN }
      });
      
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Shopify API error: ${errText}`);
      }

      await prisma.session.deleteMany({ where: { customerId: numericCustomerId } });
      await prisma.customerProfile.deleteMany({ where: { customerId } });
      await prisma.customerAvatar.deleteMany({ where: { userId: customerId } });
      await prisma.customerOccasion.deleteMany({ where: { customerId } });
      await prisma.customerProgress.deleteMany({ where: { customerId } });

      return reply.send({ success: true, message: "Account deleted successfully" });
    } catch (error) {
      fastify.log.error("DELETE /account Error:", error);
      return reply.code(500).send({ error: "Failed to delete account" });
    }
  });

  fastify.post("/customer-oneview/list", async (request, reply) => {
    try {
      const { ContainsText, Take = 25 } = request.body || {};
      const queryText = (ContainsText || "").trim();
      const takeNum = Math.min(100, Math.max(1, parseInt(Take, 10) || 25));

      const where = {};
      if (queryText) {
        const p10 = queryText.replace(/\D/g, "").slice(-10);
        const orConditions = [
          { displayName: { contains: queryText, mode: "insensitive" } },
          { partyName: { contains: queryText, mode: "insensitive" } },
          { firstName: { contains: queryText, mode: "insensitive" } },
          { lastName: { contains: queryText, mode: "insensitive" } },
          { email: { contains: queryText, mode: "insensitive" } },
          { phone: { contains: queryText, mode: "insensitive" } },
          { partyCode: { contains: queryText, mode: "insensitive" } },
          { location: { contains: queryText, mode: "insensitive" } },
        ];

        if (p10 && p10.length >= 4) {
          orConditions.push({ phone: { contains: p10 } });
        }
        const num = Number(queryText);
        if (!isNaN(num) && Number.isInteger(num) && num > 0 && num <= 2147483647) {
          orConditions.push({ partyId: num });
        }
        orConditions.push({ shopifyId: { contains: queryText, mode: "insensitive" } });
        where.OR = orConditions;
      }

      // Query unified customers directly from PostgreSQL
      const customers = await prisma.shopifyCustomer.findMany({
        where,
        take: takeNum,
        orderBy: { updatedAt: "desc" },
      });

      // Map to Entity format expected by Customer OneView UI
      const entities = customers.map((c) => {
        const rawAddr = (c.defaultAddress && typeof c.defaultAddress === 'object' && !Array.isArray(c.defaultAddress)) ? c.defaultAddress : {};
        const isPlaceholder = (n) => {
          if (!n || typeof n !== "string") return false;
          const s = n.trim().toLowerCase();
          return s.includes("user") || s.includes("coupon") || s.includes("unlock") || s === "customer";
        };
        const isPlaceholderEmail = (email) => {
          if (!email || typeof email !== 'string') return true;
          const s = email.trim().toLowerCase();
          return (
            s.includes('test@') ||
            s.includes('test#') ||
            s.includes('dummy') ||
            s.includes('noemail') ||
            s.includes('sample') ||
            s.includes('abc@') ||
            !s.includes('@') ||
            s === 'null' ||
            s === 'undefined'
          );
        };
        const resolvedName =
          (c.partyName && !isPlaceholder(c.partyName) ? c.partyName : null) ||
          (!isPlaceholder(c.displayName) ? c.displayName : null) ||
          c.partyName ||
          c.displayName ||
          [c.firstName, c.lastName].filter(Boolean).join(" ") ||
          c.email ||
          "Customer";

        const city = rawAddr.city || (c.location?.split(",")?.[0]?.trim()) || "";
        const province = rawAddr.province || (c.location?.split(",")?.[1]?.trim()) || "";
        const country = rawAddr.country || (c.location?.split(",")?.[2]?.trim()) || "India";
        const safePosData = (c.posData && typeof c.posData === 'object' && !Array.isArray(c.posData)) ? c.posData : {};

        const resolvedEmail =
          (!isPlaceholderEmail(c.email) ? c.email : null) ||
          (!isPlaceholderEmail(safePosData.email) ? safePosData.email : null) ||
          c.email ||
          "";

        return {
          ...safePosData,
          party_id: c.partyId || null,
          party_code: c.partyCode || null,
          party_name: resolvedName,
          first_name: c.firstName || "",
          last_name: c.lastName || "",
          name: resolvedName,
          customer_name: resolvedName,
          mobile: c.phone || safePosData.mobile || safePosData.phone || "",
          phone: c.phone || safePosData.phone || safePosData.mobile || "",
          email: resolvedEmail,
          city_name: city,
          state_name: province,
          country_name: country,
          creation_date: c.shopifyCreatedAt || c.createdAt,
          orders_count: c.ordersCount || 0,
          total_spent: c.totalSpent || 0,
          id: c.id,
          shopify_id: c.shopifyId,
          posData: safePosData,
        };
      });

      return reply.send({
        success: true,
        TotalCount: entities.length,
        Entities: entities,
        EntityList: entities
      });
    } catch (error) {
      fastify.log.error("POST /customer-oneview/list Error:", error);
      return reply.code(500).send({ error: "Failed to fetch customer data from PostgreSQL", details: error.message });
    }
  });

  fastify.post("/customer-oneview/retrieve", async (request, reply) => {
    try {
      const { EntityId, partyId, phone, mobile } = request.body || {};
      const targetPartyNum = partyId ? Number(partyId) : null;
      const validPartyId = targetPartyNum && !isNaN(targetPartyNum) && Number.isInteger(targetPartyNum) && targetPartyNum > 0 && targetPartyNum <= 2147483647 ? targetPartyNum : null;

      const cleanPhone = (phone || mobile) ? String(phone || mobile).replace(/\D/g, "").slice(-10) : null;

      const rawNum = Number(EntityId);
      const numId = validPartyId || (!isNaN(rawNum) && Number.isInteger(rawNum) && rawNum > 0 && rawNum <= 2147483647 ? rawNum : null);
      const rawPhoneDigits = String(EntityId).replace(/\D/g, "").slice(-10);
      const phoneDigits = (cleanPhone && cleanPhone.length >= 7) ? cleanPhone : (rawPhoneDigits.length >= 7 ? rawPhoneDigits : null);

      if (!EntityId && !validPartyId && !cleanPhone) {
        return reply.code(400).send({ error: "EntityId, partyId, or phone is required" });
      }

      // Check PostgreSQL first: prioritize exact POS partyId match first!
      let dbCustomer = null;
      if (numId) {
        dbCustomer = await prisma.shopifyCustomer.findFirst({ where: { partyId: numId } });
      }

      // Priority 2: Mobile / phone match
      if (!dbCustomer && phoneDigits) {
        dbCustomer = await prisma.shopifyCustomer.findFirst({
          where: { phone: { contains: phoneDigits } }
        });
        if (dbCustomer && numId && !dbCustomer.partyId) {
          try {
            await prisma.shopifyCustomer.update({
              where: { id: dbCustomer.id },
              data: { partyId: numId }
            });
            dbCustomer.partyId = numId;
          } catch (e) {}
        }
      }

      if (!dbCustomer) {
        dbCustomer = await prisma.shopifyCustomer.findFirst({
          where: {
            OR: [
              { partyCode: String(EntityId) },
              { id: String(EntityId) },
              { shopifyId: String(EntityId) },
              { shopifyId: { contains: String(EntityId) } },
              { shopifyId: `gid://shopify/Customer/${EntityId}` },
              ...(numId ? [{ crmCustomerId: numId }] : []),
              ...(phoneDigits && phoneDigits.length >= 7 ? [{ phone: { contains: phoneDigits } }] : [])
            ]
          }
        });
      }

      // If found in PostgreSQL, return immediately from database (Shopify + POS + CRM data)
      if (dbCustomer) {
        const rawAddr = (dbCustomer.defaultAddress && typeof dbCustomer.defaultAddress === 'object' && !Array.isArray(dbCustomer.defaultAddress)) ? dbCustomer.defaultAddress : {};
        const isPlaceholder = (n) => {
          if (!n || typeof n !== "string") return false;
          const s = n.trim().toLowerCase();
          return s.includes("user") || s.includes("coupon") || s.includes("unlock") || s === "customer";
        };
        const isPlaceholderEmail = (email) => {
          if (!email || typeof email !== 'string') return true;
          const s = email.trim().toLowerCase();
          return (
            s.includes('test@') ||
            s.includes('test#') ||
            s.includes('dummy') ||
            s.includes('noemail') ||
            s.includes('sample') ||
            s.includes('abc@') ||
            !s.includes('@') ||
            s === 'null' ||
            s === 'undefined'
          );
        };
        const resolvedName =
          (dbCustomer.partyName && !isPlaceholder(dbCustomer.partyName) ? dbCustomer.partyName : null) ||
          (!isPlaceholder(dbCustomer.displayName) ? dbCustomer.displayName : null) ||
          dbCustomer.partyName ||
          dbCustomer.displayName ||
          [dbCustomer.firstName, dbCustomer.lastName].filter(Boolean).join(" ") ||
          dbCustomer.email ||
          "Customer";

        const city = rawAddr.city || (dbCustomer.location?.split(",")?.[0]?.trim()) || "";
        const province = rawAddr.province || (dbCustomer.location?.split(",")?.[1]?.trim()) || "";
        const country = rawAddr.country || (dbCustomer.location?.split(",")?.[2]?.trim()) || "India";
        const safePosData = (dbCustomer.posData && typeof dbCustomer.posData === 'object' && !Array.isArray(dbCustomer.posData)) ? dbCustomer.posData : {};
        const safeCrmData = (dbCustomer.crmData && typeof dbCustomer.crmData === 'object' && !Array.isArray(dbCustomer.crmData)) ? dbCustomer.crmData : {};

        const resolvedEmail =
          (!isPlaceholderEmail(dbCustomer.email) ? dbCustomer.email : null) ||
          (!isPlaceholderEmail(safePosData.email) ? safePosData.email : null) ||
          (!isPlaceholderEmail(safeCrmData.email) ? safeCrmData.email : null) ||
          dbCustomer.email ||
          "";

        const entity = {
          ...safePosData,
          ...safeCrmData,
          party_id: dbCustomer.partyId || null,
          party_code: dbCustomer.partyCode || null,
          party_name: resolvedName,
          first_name: dbCustomer.firstName || "",
          last_name: dbCustomer.lastName || "",
          customer_name: resolvedName,
          name: resolvedName,
          mobile: dbCustomer.phone || safePosData.mobile || safePosData.phone || safeCrmData.mobile || "",
          phone: dbCustomer.phone || safePosData.phone || safePosData.mobile || safeCrmData.mobile || "",
          email: resolvedEmail,
          gender: dbCustomer.gender || safePosData.gender || safeCrmData.gender || "",
          birthday: dbCustomer.birthday || safePosData.birthday || safeCrmData.birthday || safePosData.birth_date || "",
          anniversary: dbCustomer.anniversary || safePosData.anniversary || safeCrmData.anniversary || "",
          city_name: city,
          state_name: province,
          country_name: country,
          address_line_1: rawAddr.address1 || "",
          address_line_2: rawAddr.address2 || "",
          pin_code: rawAddr.zip || "",
          creation_date: dbCustomer.shopifyCreatedAt || dbCustomer.createdAt,
          shopify_customer_id: dbCustomer.shopifyId,
          orders_count: dbCustomer.ordersCount || 0,
          total_spent: dbCustomer.totalSpent || 0,
          currency: dbCustomer.currency || "INR",
          tags: dbCustomer.tags || [],
          note: dbCustomer.note || "",
          account_status: "Active",
          id: dbCustomer.id,
          shopify_id: dbCustomer.shopifyId,
          posData: safePosData,
          crmData: safeCrmData,
        };
        return reply.send({ success: true, Entity: entity, Entities: [entity], EntityList: [entity] });
      }

      // If not in PostgreSQL, fallback to Ornaverse POS API
      let ornaData = null;
      if (numId && process.env.ORN_CLIENT_ID && process.env.ORN_SECRET) {
        try {
          const body = new URLSearchParams({
            grant_type: "client_credentials",
            client_id: process.env.ORN_CLIENT_ID,
            scope: "profile email",
            client_secret: process.env.ORN_SECRET,
            username: process.env.ORN_USERNAME,
            password: process.env.ORN_PASSWORD,
          });

          const tokenRes = await fetch("https://lucira.live.ornaverse.in/connect/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: body.toString(),
          });

          if (tokenRes.ok) {
            const tokenData = await tokenRes.json();
            const token = tokenData.access_token;
            const response = await fetch("https://lucira.live.ornaverse.in/Services/POS/Customer/Retrieve", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`
              },
              body: JSON.stringify({ EntityId: numId })
            });
            if (response.ok) {
              ornaData = await response.json();
            }
          }
        } catch (e) {
          fastify.log.warn("Ornaverse POS retrieve fallback error:", e.message);
        }
      }

      if (ornaData && (ornaData.Entity || (ornaData.Entities && ornaData.Entities.length > 0))) {
        return reply.send(ornaData);
      }

      return reply.code(404).send({ error: "Customer not found in PostgreSQL or POS" });
    } catch (error) {
      fastify.log.error("POST /customer-oneview/retrieve Error:", error);
      return reply.code(500).send({ error: "Failed to fetch customer details" });
    }
  });

  // Ornaverse & Database Orders Integration
  fastify.post("/customer-oneview/orders/list", async (request, reply) => {
    try {
      const payload = request.body || {};
      const searchText = (payload.ContainsText || payload.customerName || payload.party_name || "").trim();
      const customerId = payload.CustomerId || payload.customerId || payload.id;

      let ornaverseEntities = [];
      try {
        const body = new URLSearchParams({
          'grant_type': 'client_credentials',
          'client_id': process.env.ORN_CLIENT_ID,
          'scope': 'profile email',
          'client_secret': process.env.ORN_SECRET,
          username: process.env.ORN_USERNAME,
          password: process.env.ORN_PASSWORD,
        });

        const tokenRes = await fetch("https://lucira.live.ornaverse.in/connect/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        });

        if (tokenRes.ok) {
          const token = (await tokenRes.json()).access_token;
          const response = await fetch("https://lucira.live.ornaverse.in/Services/MarketPlace/Order/List", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": `Bearer ${token}`
            },
            body: JSON.stringify(payload)
          });
          if (response.ok) {
            const data = await response.json();
            ornaverseEntities = data.Entities || data.EntityList || [];
          }
        }
      } catch (err) {
        fastify.log.warn("Ornaverse order list fetch failed:", err.message);
      }

      // Query PostgreSQL orders table
      const customerOrConditions = [];
      if (searchText) {
        customerOrConditions.push({ displayName: { contains: searchText, mode: "insensitive" } });
        customerOrConditions.push({ partyName: { contains: searchText, mode: "insensitive" } });
        customerOrConditions.push({ firstName: { contains: searchText, mode: "insensitive" } });
        customerOrConditions.push({ email: { contains: searchText, mode: "insensitive" } });
        customerOrConditions.push({ phone: { contains: searchText, mode: "insensitive" } });
        const numId = parseInt(searchText, 10);
        if (!isNaN(numId) && numId > 0 && numId <= 2147483647) {
          customerOrConditions.push({ partyId: numId });
        }
      }
      if (customerId) {
        customerOrConditions.push({ shopifyId: String(customerId) });
        customerOrConditions.push({ id: String(customerId) });
        const numCid = parseInt(customerId, 10);
        if (!isNaN(numCid) && numCid > 0 && numCid <= 2147483647) {
          customerOrConditions.push({ partyId: numCid });
        }
      }

      let matchedCustomers = [];
      if (customerOrConditions.length > 0) {
        matchedCustomers = await prisma.shopifyCustomer.findMany({
          where: { OR: customerOrConditions },
          take: 10
        }).catch(() => []);
      }

      const candidateCustomerIds = matchedCustomers.map(c => c.shopifyId).filter(Boolean);
      const candidateEmails = matchedCustomers.map(c => c.email).filter(Boolean);

      const dbOrderConditions = [];
      if (candidateCustomerIds.length > 0) {
        dbOrderConditions.push({ customerId: { in: candidateCustomerIds } });
      }
      if (candidateEmails.length > 0) {
        dbOrderConditions.push({ email: { in: candidateEmails } });
      }
      if (searchText) {
        dbOrderConditions.push({ shopifyOrderName: { contains: searchText, mode: "insensitive" } });
        dbOrderConditions.push({ orderNumber: { contains: searchText, mode: "insensitive" } });
      }

      let dbOrders = [];
      if (dbOrderConditions.length > 0) {
        dbOrders = await prisma.order.findMany({
          where: { OR: dbOrderConditions },
          orderBy: { createdAt: "desc" },
          take: payload.Take || 25
        }).catch(() => []);
      }

      const mappedDbOrders = dbOrders.map((o, idx) => {
        const orderNumber = o.shopifyOrderName || o.orderNumber || (o.shopifyOrderId ? `#${o.shopifyOrderId}` : `ORD-${idx + 1}`);
        return {
          transaction_id: o.shopifyOrderId || o.id,
          document_no: orderNumber,
          marketplace_order_no: orderNumber,
          document_date: o.createdAt ? o.createdAt.toISOString() : new Date().toISOString(),
          net_amount: o.totalAmount || o.totalPrice || 0,
          cod_amount: 0,
          status: o.status === 'paid' ? 'POSTED' : (o.status ? o.status.toUpperCase() : 'POSTED'),
          document_status: 1,
          line_items: Array.isArray(o.items) && o.items.length > 0 ? o.items.map(item => ({
            product_name: item.title || item.name || 'Jewelry Item',
            sku: item.sku || '—',
            quantity: item.quantity || 1,
            price: parseFloat(item.price || 0),
            total: parseFloat(item.price || 0) * (item.quantity || 1)
          })) : [{ product_name: 'Jewelry Item', quantity: 1, price: o.totalAmount || 0, total: o.totalAmount || 0 }],
          party_name: o.customer?.displayName || searchText || 'Customer',
          source: 'Shopify / POS'
        };
      });

      // Deduplicate orders
      const seenNos = new Set();
      const allMerged = [];
      for (const ord of [...mappedDbOrders, ...ornaverseEntities]) {
        const no = String(ord.document_no || ord.marketplace_order_no || ord.transaction_id || '');
        if (no && !seenNos.has(no)) {
          seenNos.add(no);
          allMerged.push(ord);
        }
      }

      return reply.send({
        Entities: allMerged,
        TotalCount: allMerged.length,
        Skip: 0,
        Take: allMerged.length
      });
    } catch (error) {
      fastify.log.error("POST /customer-oneview/orders/list Error:", error);
      return reply.status(500).send({ error: "Failed to list customer orders." });
    }
  });

  fastify.post("/customer-oneview/orders/retrieve", async (request, reply) => {
    try {
      const { EntityId } = request.body || {};
      if (!EntityId) {
        return reply.code(400).send({ error: "EntityId is required" });
      }

      // Check PostgreSQL orders table first
      const dbOrder = await prisma.order.findFirst({
        where: {
          OR: [
            { shopifyOrderId: String(EntityId) },
            { id: String(EntityId) },
            { shopifyOrderName: String(EntityId) }
          ]
        }
      }).catch(() => null);

      if (dbOrder) {
        const orderNumber = dbOrder.shopifyOrderName || dbOrder.orderNumber || `#${dbOrder.shopifyOrderId || dbOrder.id}`;
        return reply.send({
          Entity: {
            transaction_id: dbOrder.shopifyOrderId || dbOrder.id,
            document_no: orderNumber,
            document_date: dbOrder.createdAt ? dbOrder.createdAt.toISOString() : new Date().toISOString(),
            net_amount: dbOrder.totalAmount || dbOrder.totalPrice || 0,
            status: dbOrder.status === 'paid' ? 'POSTED' : (dbOrder.status ? dbOrder.status.toUpperCase() : 'POSTED'),
            line_items: Array.isArray(dbOrder.items) && dbOrder.items.length > 0 ? dbOrder.items.map(i => ({
              product_name: i.title || i.name,
              sku: i.sku || '—',
              quantity: i.quantity || 1,
              price: parseFloat(i.price || 0),
              total: parseFloat(i.price || 0) * (i.quantity || 1)
            })) : [{ product_name: 'Jewelry Item', quantity: 1, price: dbOrder.totalAmount || 0 }],
            shipping_address: dbOrder.shippingAddress,
            billing_address: dbOrder.billingAddress,
            payment_method: dbOrder.paymentMethod,
            customer: dbOrder.customer
          }
        });
      }

      // Fallback: Get Ornaverse Token
      const body = new URLSearchParams({
        'grant_type': 'client_credentials',
        'client_id': process.env.ORN_CLIENT_ID,
        'scope': 'profile email',
        'client_secret': process.env.ORN_SECRET,
        username: process.env.ORN_USERNAME,
        password: process.env.ORN_PASSWORD,
      });

      const tokenRes = await fetch("https://lucira.live.ornaverse.in/connect/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });

      if (!tokenRes.ok) throw new Error("Failed to get Ornaverse token");
      const token = (await tokenRes.json()).access_token;

      // Make API Call to Order Retrieve
      const response = await fetch("https://lucira.live.ornaverse.in/Services/MarketPlace/Order/Retrieve", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`
        },
        body: JSON.stringify({ EntityId })
      });
      
      const data = await response.json();
      return reply.send(data);
    } catch (error) {
      fastify.log.error("POST /customer-oneview/orders/retrieve Error:", error);
      return reply.status(500).send({ error: "Failed to retrieve order details." });
    }
  });

  // MongoDB Cart Integration
  fastify.post("/customer-oneview/cart", async (request, reply) => {
    try {
      const { customerId, mobile, email } = request.body;
      const { MongoClient } = await import("mongodb");
      const client = new MongoClient(process.env.LIVE_MONGODB_URI);
      await client.connect();
      const db = client.db("shopify-app");
      
      const query = { $or: [] };
      if (customerId) {
        const rawId = String(customerId).trim();
        query.$or.push({ userId: rawId });
        query.$or.push({ userId: `gid://shopify/Customer/${rawId.replace("gid://shopify/Customer/", "")}` });
        query.$or.push({ userId: rawId.replace("gid://shopify/Customer/", "") });
      }
      // Usually cart and wishlist don't use email/mobile in live, but we can try if there's no customerId

      let cartItems = [];
      if (query.$or.length > 0) {
        const carts = await db.collection("carts").find(query).toArray();
        cartItems = carts.flatMap(c => c.items || []);
      }
      
      await client.close();
      return reply.send(cartItems);
    } catch (error) {
      fastify.log.error("POST /customer-oneview/cart Error:", error);
      if (error.code === 'ERR_MODULE_NOT_FOUND' || error.message?.includes('Cannot find package')) {
        return reply.code(500).send({ error: "mongodb package is not installed on the server." });
      }
      return reply.code(500).send({ error: "Failed to fetch cart data" });
    }
  });

  // Live Wishlist Integration (Live MongoDB wishlists collection + PostgreSQL prisma.wishlist)
  fastify.post("/customer-oneview/wishlist", async (request, reply) => {
    try {
      const { customerId, email, mobile, partyId, partyCode, shopifyCustomerId } = request.body || {};
      
      let resolvedShopifyId = shopifyCustomerId || null;
      let dbCustomer = null;

      // 1. Resolve customer from PostgreSQL shopifyCustomer
      const customerQueries = [];
      if (partyId) {
        const numPartyId = Number(partyId);
        if (!isNaN(numPartyId)) customerQueries.push({ partyId: numPartyId });
      }
      if (partyCode) customerQueries.push({ partyCode: String(partyCode).trim() });
      if (customerId) {
        const numCustId = Number(customerId);
        if (!isNaN(numCustId)) customerQueries.push({ partyId: numCustId });
        customerQueries.push({ partyCode: String(customerId).trim() });
        customerQueries.push({ id: String(customerId).trim() });
        customerQueries.push({ shopifyId: String(customerId).trim() });
        customerQueries.push({ shopifyId: `gid://shopify/Customer/${String(customerId).trim()}` });
      }
      if (email && email.trim()) {
        customerQueries.push({ email: { equals: email.trim(), mode: 'insensitive' } });
      }
      if (mobile && mobile.trim()) {
        const cleanMobile = mobile.replace(/\D/g, '').slice(-10);
        if (cleanMobile.length >= 7) {
          customerQueries.push({ phone: { contains: cleanMobile } });
        }
      }

      if (customerQueries.length > 0) {
        try {
          dbCustomer = await prisma.shopifyCustomer.findFirst({
            where: { OR: customerQueries }
          });
          if (dbCustomer && dbCustomer.shopifyId) {
            resolvedShopifyId = dbCustomer.shopifyId;
          }
        } catch (dbErr) {
          fastify.log.warn("Failed to find customer in shopifyCustomer:", dbErr.message);
        }
      }

      // 2. Fallback to Shopify API lookup via email if still not resolved
      if (!resolvedShopifyId && email && email.trim()) {
        try {
          const data = await shopifyAdminFetch(`
            query { customers(first: 1, query: "email:${email.trim()}") { edges { node { id } } } }
          `);
          resolvedShopifyId = data.customers?.edges?.[0]?.node?.id;
        } catch (e) {
          fastify.log.error("Shopify wishlist email lookup failed:", e.message);
        }
      }

      const candidateUserIds = new Set();
      if (resolvedShopifyId) {
        const rawId = String(resolvedShopifyId).trim().replace("gid://shopify/Customer/", "");
        candidateUserIds.add(rawId);
        candidateUserIds.add(`gid://shopify/Customer/${rawId}`);
      }
      if (shopifyCustomerId) {
        const rawId = String(shopifyCustomerId).trim().replace("gid://shopify/Customer/", "");
        candidateUserIds.add(rawId);
        candidateUserIds.add(`gid://shopify/Customer/${rawId}`);
      }
      if (customerId) {
        const rawId = String(customerId).trim().replace("gid://shopify/Customer/", "");
        candidateUserIds.add(rawId);
        candidateUserIds.add(`gid://shopify/Customer/${rawId}`);
      }
      if (partyCode) candidateUserIds.add(String(partyCode).trim());
      if (partyId) candidateUserIds.add(String(partyId).trim());
      if (dbCustomer) {
        if (dbCustomer.partyId) candidateUserIds.add(String(dbCustomer.partyId));
        if (dbCustomer.partyCode) candidateUserIds.add(String(dbCustomer.partyCode));
        if (dbCustomer.id) candidateUserIds.add(String(dbCustomer.id));
      }

      const targetEmail = email || dbCustomer?.email;
      const rawCombinedWishlist = [];

      // 3. Query live MongoDB wishlists collection
      try {
        const { MongoClient } = await import("mongodb");
        const client = new MongoClient(process.env.LIVE_MONGODB_URI);
        await client.connect();
        const db = client.db("shopify-app");

        const mongoWishlistOr = [];
        if (candidateUserIds.size > 0) {
          mongoWishlistOr.push({ userId: { $in: Array.from(candidateUserIds) } });
          mongoWishlistOr.push({ customerId: { $in: Array.from(candidateUserIds) } });
        }
        if (targetEmail && targetEmail.trim()) {
          mongoWishlistOr.push({ email: { $regex: new RegExp(`^${targetEmail.trim()}$`, "i") } });
          mongoWishlistOr.push({ "customer.email": { $regex: new RegExp(`^${targetEmail.trim()}$`, "i") } });
        }

        if (mongoWishlistOr.length > 0) {
          const mongoDocs = await db.collection("wishlists").find({ $or: mongoWishlistOr }).toArray();
          for (const doc of mongoDocs) {
            const docItems = Array.isArray(doc.items) ? doc.items : [];
            for (const it of docItems) {
              rawCombinedWishlist.push({
                id: it.id || it.variantId || it.productId || doc._id,
                productId: it.productId,
                variantId: it.variantId,
                title: it.title || it.productTitle,
                image: it.image,
                price: it.price,
                comparePrice: it.comparePrice,
                handle: it.productHandle || it.handle,
                createdAt: it.addedAt || it.createdAt || doc.updatedAt || doc.createdAt,
                updatedAt: it.updatedAt || doc.updatedAt || doc.createdAt,
                metadata: {
                  deviceType: it.deviceType || 'Desktop Web',
                  source: 'storefront_live',
                  size: it.size,
                  color: it.color
                }
              });
            }
          }
        }
        await client.close();
      } catch (mErr) {
        fastify.log.warn("Failed to query MongoDB wishlists:", mErr.message);
      }

      // 4. Query PostgreSQL prisma.wishlist for historical items
      if (candidateUserIds.size > 0) {
        try {
          const pgItems = await prisma.wishlist.findMany({
            where: { userId: { in: Array.from(candidateUserIds) } },
            orderBy: { createdAt: 'desc' }
          });
          for (const it of pgItems) {
            rawCombinedWishlist.push({
              id: it.id,
              productId: it.productId,
              variantId: it.variantId,
              title: it.metadata?.title || it.metadata?.productTitle,
              image: it.metadata?.image,
              price: it.metadata?.price,
              comparePrice: it.metadata?.comparePrice,
              handle: it.metadata?.handle,
              createdAt: it.createdAt,
              updatedAt: it.updatedAt,
              metadata: it.metadata
            });
          }
        } catch (pgErr) {
          fastify.log.warn("Failed to query PostgreSQL wishlist:", pgErr.message);
        }
      }

      // 5. Deduplicate and collect product/variant references
      const productOrConditions = [];
      const variantIds = [];

      for (const item of rawCombinedWishlist) {
        if (item.productId) {
          const rawProdId = String(item.productId).replace("gid://shopify/Product/", "").trim();
          productOrConditions.push({ shopifyId: rawProdId });
          productOrConditions.push({ shopifyId: `gid://shopify/Product/${rawProdId}` });
          productOrConditions.push({ id: rawProdId });
        }
        if (item.handle) {
          productOrConditions.push({ handle: item.handle });
        }
        if (item.variantId) {
          const rawVarId = String(item.variantId).replace("gid://shopify/ProductVariant/", "").trim();
          variantIds.push(rawVarId);
          variantIds.push(`gid://shopify/ProductVariant/${rawVarId}`);
        }
      }

      // 6. Batch enrich from prisma.product and prisma.variant
      let dbProducts = [];
      let dbVariants = [];

      if (productOrConditions.length > 0) {
        try {
          dbProducts = await prisma.product.findMany({
            where: { OR: productOrConditions },
            include: { variants: true }
          });
        } catch (pErr) {
          fastify.log.warn("Failed to batch query products for wishlist:", pErr.message);
        }
      }

      if (variantIds.length > 0) {
        try {
          dbVariants = await prisma.variant.findMany({
            where: { id: { in: variantIds } },
            include: { product: true }
          });
        } catch (vErr) {
          fastify.log.warn("Failed to batch query variants for wishlist:", vErr.message);
        }
      }

      const productMap = new Map();
      for (const p of dbProducts) {
        const rawId = String(p.shopifyId).replace("gid://shopify/Product/", "").trim();
        productMap.set(rawId, p);
        productMap.set(`gid://shopify/Product/${rawId}`, p);
        productMap.set(p.id, p);
        if (p.handle) productMap.set(p.handle, p);
      }

      const variantMap = new Map();
      for (const v of dbVariants) {
        const rawId = String(v.id).replace("gid://shopify/ProductVariant/", "").trim();
        variantMap.set(rawId, v);
        variantMap.set(`gid://shopify/ProductVariant/${rawId}`, v);
        variantMap.set(v.id, v);
      }

      // Deduplicate by handle or product/variant ID, preserving the most recent entry
      const seen = new Map();
      rawCombinedWishlist.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

      for (const item of rawCombinedWishlist) {
        const rawProdId = item.productId ? String(item.productId).replace("gid://shopify/Product/", "").trim() : null;
        const rawVarId = item.variantId ? String(item.variantId).replace("gid://shopify/ProductVariant/", "").trim() : null;

        const variant = (rawVarId && variantMap.get(rawVarId)) || null;
        const p = (rawProdId && productMap.get(rawProdId)) || (item.handle && productMap.get(item.handle)) || variant?.product || null;

        const finalHandle = p?.handle || item.handle || variant?.product?.handle || null;
        const key = finalHandle || rawProdId || rawVarId || item.title || item.id;

        if (key && !seen.has(key)) {
          const title = item.title || p?.title || variant?.product?.title || "Unknown Product";
          const image = (variant && variant.image) || item.image || p?.image || (p?.images && Array.isArray(p.images) && p.images[0]?.src) || null;
          const price = Number((variant && variant.price) || item.price || p?.price || 0);
          const mrp = Number((variant && variant.comparePrice) || item.comparePrice || p?.comparePrice || (price ? Math.round(price * 1.2) : 0));
          const device = item.metadata?.deviceType || item.metadata?.device || 'Desktop Web';
          const addedDate = item.createdAt || item.updatedAt || new Date().toISOString();

          seen.set(key, {
            id: item.id || (p ? p.shopifyId : rawProdId),
            productId: item.productId || (p ? p.shopifyId : null),
            variantId: item.variantId || (variant ? variant.id : null),
            ProductName: title,
            title: title,
            Image: image,
            image: image,
            Price: price,
            price: price,
            MRP: mrp,
            mrp: mrp,
            Handle: finalHandle,
            handle: finalHandle,
            DeviceType: device,
            deviceType: device,
            AddedDate: addedDate,
            createdAt: addedDate,
            updatedAt: addedDate,
            metadata: item.metadata
          });
        }
      }

      const wishlistItems = Array.from(seen.values());
      return reply.send(wishlistItems);
    } catch (error) {
      fastify.log.error("POST /customer-oneview/wishlist Error:", error);
      return reply.code(500).send({ error: "Failed to fetch wishlist data" });
    }
  });

  // MongoDB Abandoned Cart Integration (from lucira-backend's abandoned_carts collection)
  fastify.post("/customer-oneview/abandoned-cart", async (request, reply) => {
    try {
      const { mobile, email, shopifyCustomerId, customerId, partyId, partyCode } = request.body || {};
      const { MongoClient } = await import("mongodb");
      const client = new MongoClient(process.env.LIVE_MONGODB_URI);
      await client.connect();
      const db = client.db("shopify-app");

      let resolvedShopifyId = shopifyCustomerId || null;
      let dbCustomer = null;

      // 1. Resolve customer from PostgreSQL shopifyCustomer
      const customerQueries = [];
      if (partyId) {
        const numPartyId = Number(partyId);
        if (!isNaN(numPartyId)) customerQueries.push({ partyId: numPartyId });
      }
      if (partyCode) customerQueries.push({ partyCode: String(partyCode).trim() });
      if (customerId) {
        const numCustId = Number(customerId);
        if (!isNaN(numCustId)) customerQueries.push({ partyId: numCustId });
        customerQueries.push({ partyCode: String(customerId).trim() });
        customerQueries.push({ id: String(customerId).trim() });
        customerQueries.push({ shopifyId: String(customerId).trim() });
        customerQueries.push({ shopifyId: `gid://shopify/Customer/${String(customerId).trim()}` });
      }
      if (email && email.trim()) {
        customerQueries.push({ email: { equals: email.trim(), mode: 'insensitive' } });
      }
      if (mobile && mobile.trim()) {
        const cleanMobile = mobile.replace(/\D/g, '').slice(-10);
        if (cleanMobile.length >= 7) {
          customerQueries.push({ phone: { contains: cleanMobile } });
        }
      }

      if (customerQueries.length > 0) {
        try {
          dbCustomer = await prisma.shopifyCustomer.findFirst({
            where: { OR: customerQueries }
          });
          if (dbCustomer && dbCustomer.shopifyId) {
            resolvedShopifyId = dbCustomer.shopifyId;
          }
        } catch (dbErr) {
          fastify.log.warn("Failed to find customer in shopifyCustomer:", dbErr.message);
        }
      }

      const orConditions = [];

      // Match by Shopify Customer ID (most reliable)
      if (resolvedShopifyId) {
        const rawId = String(resolvedShopifyId).trim().replace("gid://shopify/Customer/", "");
        orConditions.push({ userId: rawId });
        orConditions.push({ userId: `gid://shopify/Customer/${rawId}` });
      }
      if (shopifyCustomerId) {
        const rawId = String(shopifyCustomerId).trim().replace("gid://shopify/Customer/", "");
        orConditions.push({ userId: rawId });
        orConditions.push({ userId: `gid://shopify/Customer/${rawId}` });
      }
      if (customerId) {
        const rawId = String(customerId).trim().replace("gid://shopify/Customer/", "");
        orConditions.push({ userId: rawId });
        orConditions.push({ userId: `gid://shopify/Customer/${rawId}` });
      }

      // Match by email
      const targetEmail = email || dbCustomer?.email;
      if (targetEmail && targetEmail.trim()) {
        const cleanEmail = targetEmail.trim().toLowerCase();
        orConditions.push({ email: cleanEmail });
        orConditions.push({ "customer.email": cleanEmail });
        orConditions.push({ email: targetEmail.trim() });
        orConditions.push({ "customer.email": targetEmail.trim() });
      }

      // Match by 10-digit phone
      const targetPhone = mobile || dbCustomer?.phone;
      if (targetPhone && targetPhone.trim()) {
        const cleanMobile = targetPhone.replace(/\D/g, '').slice(-10);
        if (cleanMobile.length >= 7) {
          orConditions.push({ phone: { $regex: cleanMobile } });
          orConditions.push({ "customer.phone": { $regex: cleanMobile } });
        }
      }

      let cartDoc = null;
      if (orConditions.length > 0) {
        cartDoc = await db.collection("abandoned_carts").findOne(
          { $or: orConditions, "items.0": { $exists: true } },
          { sort: { updatedAt: -1 } }
        );
      }

      await client.close();

      if (!cartDoc) {
        return reply.send({ success: true, data: null });
      }

      // Collect product identifiers from items to batch-enrich from PostgreSQL prisma.product if needed
      const rawItems = Array.isArray(cartDoc.items) ? cartDoc.items : [];
      const productOrConditions = [];
      for (const item of rawItems) {
        const pId = item.productId || item.id || item.shopifyId;
        if (pId) {
          const rawProdId = String(pId).replace("gid://shopify/Product/", "").trim();
          productOrConditions.push({ shopifyId: rawProdId });
          productOrConditions.push({ shopifyId: `gid://shopify/Product/${rawProdId}` });
          productOrConditions.push({ id: rawProdId });
        }
        if (item.handle) {
          productOrConditions.push({ handle: item.handle });
        }
      }

      let dbProducts = [];
      if (productOrConditions.length > 0) {
        try {
          dbProducts = await prisma.product.findMany({
            where: { OR: productOrConditions },
            include: { variants: true }
          });
        } catch (pErr) {
          fastify.log.warn("Failed to batch query products for abandoned cart:", pErr.message);
        }
      }

      const productMap = new Map();
      for (const p of dbProducts) {
        const rawId = String(p.shopifyId).replace("gid://shopify/Product/", "").trim();
        productMap.set(rawId, p);
        productMap.set(`gid://shopify/Product/${rawId}`, p);
        productMap.set(p.id, p);
        if (p.handle) productMap.set(p.handle, p);
      }

      const mappedItems = rawItems.map(item => {
        const pId = item.productId || item.id || item.shopifyId;
        const rawProdId = pId ? String(pId).replace("gid://shopify/Product/", "").trim() : null;
        const p = (rawProdId && productMap.get(rawProdId)) || (item.handle && productMap.get(item.handle)) || null;

        let variant = null;
        if (p && p.variants && (item.variantId || item.VariantId)) {
          const rawVarId = String(item.variantId || item.VariantId).replace("gid://shopify/ProductVariant/", "").trim();
          variant = p.variants.find(v => String(v.id).includes(rawVarId));
        }

        const title = item.title || item.productTitle || item.ProductName || item.name || p?.title || "Unknown Product";
        const image = item.image || (item.images && Array.isArray(item.images) && item.images[0]?.src) || (variant && variant.image) || p?.image || (p?.images && Array.isArray(p.images) && p.images[0]?.src) || null;
        const price = Number(item.price || item.finalPrice || item.Price || (variant && variant.price) || p?.price || 0);
        const quantity = Number(item.quantity || item.Quantity || 1);
        const addedDate = item.addedAt || item.addedDate || item.AddedDate || item.createdAt || cartDoc.updatedAt;
        const handle = item.handle || item.Handle || p?.handle || null;
        const variantId = item.variantId || item.VariantId || null;

        return {
          id: item.id || (p ? p.shopifyId : null),
          productId: pId || (p ? p.shopifyId : null),
          variantId,
          ProductName: title,
          title,
          Image: image,
          image,
          Price: price,
          price,
          Quantity: quantity,
          quantity,
          AddedDate: addedDate,
          addedAt: addedDate,
          Handle: handle,
          handle,
        };
      });

      const totalAmount = cartDoc.totalAmount || mappedItems.reduce((sum, item) => sum + (item.Price * item.Quantity), 0);
      const totalItemCount = mappedItems.reduce((sum, item) => sum + item.Quantity, 0);

      const result = {
        _id: cartDoc._id,
        items: mappedItems,
        totalAmount,
        totalItemCount,
        lastUpdated: cartDoc.updatedAt || cartDoc.createdAt || new Date().toISOString(),
        customer: cartDoc.customer || null,
      };

      return reply.send({ success: true, data: result });
    } catch (error) {
      fastify.log.error("POST /customer-oneview/abandoned-cart Error:", error);
      if (error.code === 'ERR_MODULE_NOT_FOUND' || error.message?.includes('Cannot find package')) {
        return reply.code(500).send({ error: "mongodb package is not installed on the server." });
      }
      return reply.code(500).send({ error: "Failed to fetch abandoned cart data" });
    }
  });

  // Product Views Integration (Live MongoDB user_tracking + carts + PostgreSQL prisma.analyticsEvent)
  fastify.post("/customer-oneview/product-views", async (request, reply) => {
    try {
      const { mobile, email, shopifyCustomerId, customerId, partyId, partyCode } = request.body || {};

      let resolvedShopifyId = shopifyCustomerId || null;
      let dbCustomer = null;

      // 1. Resolve customer from PostgreSQL shopifyCustomer
      const customerQueries = [];
      if (partyId) {
        const numPartyId = Number(partyId);
        if (!isNaN(numPartyId)) customerQueries.push({ partyId: numPartyId });
      }
      if (partyCode) customerQueries.push({ partyCode: String(partyCode).trim() });
      if (customerId) {
        const numCustId = Number(customerId);
        if (!isNaN(numCustId)) customerQueries.push({ partyId: numCustId });
        customerQueries.push({ partyCode: String(customerId).trim() });
        customerQueries.push({ id: String(customerId).trim() });
        customerQueries.push({ shopifyId: String(customerId).trim() });
        customerQueries.push({ shopifyId: `gid://shopify/Customer/${String(customerId).trim()}` });
      }
      if (email && email.trim()) {
        customerQueries.push({ email: { equals: email.trim(), mode: 'insensitive' } });
      }
      if (mobile && mobile.trim()) {
        const cleanMobile = mobile.replace(/\D/g, '').slice(-10);
        if (cleanMobile.length >= 7) {
          customerQueries.push({ phone: { contains: cleanMobile } });
        }
      }

      if (customerQueries.length > 0) {
        try {
          dbCustomer = await prisma.shopifyCustomer.findFirst({
            where: { OR: customerQueries }
          });
          if (dbCustomer && dbCustomer.shopifyId) {
            resolvedShopifyId = dbCustomer.shopifyId;
          }
        } catch (dbErr) {
          fastify.log.warn("Failed to find customer in shopifyCustomer:", dbErr.message);
        }
      }

      const candidateCustomerIds = new Set();
      if (resolvedShopifyId) {
        const rawId = String(resolvedShopifyId).trim().replace("gid://shopify/Customer/", "");
        candidateCustomerIds.add(rawId);
        candidateCustomerIds.add(`gid://shopify/Customer/${rawId}`);
      }
      if (shopifyCustomerId) {
        const rawId = String(shopifyCustomerId).trim().replace("gid://shopify/Customer/", "");
        candidateCustomerIds.add(rawId);
        candidateCustomerIds.add(`gid://shopify/Customer/${rawId}`);
      }
      if (customerId) {
        const rawId = String(customerId).trim().replace("gid://shopify/Customer/", "");
        candidateCustomerIds.add(rawId);
        candidateCustomerIds.add(`gid://shopify/Customer/${rawId}`);
      }
      if (partyCode) candidateCustomerIds.add(String(partyCode).trim());
      if (partyId) candidateCustomerIds.add(String(partyId).trim());
      if (dbCustomer) {
        if (dbCustomer.partyId) candidateCustomerIds.add(String(dbCustomer.partyId));
        if (dbCustomer.partyCode) candidateCustomerIds.add(String(dbCustomer.partyCode));
        if (dbCustomer.id) candidateCustomerIds.add(String(dbCustomer.id));
      }

      const targetEmail = email || dbCustomer?.email;
      const cleanMobile = (mobile || dbCustomer?.phone || '').replace(/\D/g, '').slice(-10);

      const sessionIds = new Set();

      // 1. Gather sessions from PostgreSQL analyticsSession
      if (candidateCustomerIds.size > 0) {
        try {
          const sessions = await prisma.analyticsSession.findMany({
            where: { customerId: { in: Array.from(candidateCustomerIds) } },
            select: { sessionId: true }
          });
          sessions.forEach(s => { if (s.sessionId) sessionIds.add(s.sessionId); });
        } catch (sessErr) {
          fastify.log.warn("Failed to query sessions for customer in Postgres:", sessErr.message);
        }
      }

      const rawTrackingEvents = [];

      // 2. Query MongoDB live session_identities, user_tracking, abandoned_carts
      try {
        const { MongoClient } = await import("mongodb");
        const client = new MongoClient(process.env.LIVE_MONGODB_URI);
        await client.connect();
        const db = client.db("shopify-app");

        // Resolve sessions from session_identities
        const identityOr = [];
        if (candidateCustomerIds.size > 0) {
          identityOr.push({ userId: { $in: Array.from(candidateCustomerIds) } });
        }
        if (targetEmail && targetEmail.trim()) {
          identityOr.push({ "customer.email": { $regex: new RegExp(`^${targetEmail.trim()}$`, "i") } });
        }
        if (cleanMobile && cleanMobile.length >= 7) {
          identityOr.push({ "customer.phone": { $regex: new RegExp(cleanMobile) } });
        }

        if (identityOr.length > 0) {
          const idDocs = await db.collection("session_identities").find({ $or: identityOr }).toArray();
          idDocs.forEach(s => { if (s.sessionId) sessionIds.add(s.sessionId); });
        }

        // Query user_tracking in MongoDB
        const mongoTrackingOr = [];
        if (candidateCustomerIds.size > 0) {
          mongoTrackingOr.push({ userId: { $in: Array.from(candidateCustomerIds) } });
          mongoTrackingOr.push({ customerId: { $in: Array.from(candidateCustomerIds) } });
        }
        if (sessionIds.size > 0) {
          mongoTrackingOr.push({ sessionId: { $in: Array.from(sessionIds) } });
        }
        if (targetEmail && targetEmail.trim()) {
          mongoTrackingOr.push({ email: { $regex: new RegExp(`^${targetEmail.trim()}$`, "i") } });
          mongoTrackingOr.push({ "metadata.email": { $regex: new RegExp(`^${targetEmail.trim()}$`, "i") } });
        }
        if (cleanMobile && cleanMobile.length >= 7) {
          mongoTrackingOr.push({ phone: { $regex: new RegExp(cleanMobile) } });
          mongoTrackingOr.push({ "metadata.mobile": { $regex: new RegExp(cleanMobile) } });
        }

        if (mongoTrackingOr.length > 0) {
          const mongoTrackingDocs = await db.collection("user_tracking").find({
            $or: mongoTrackingOr,
            type: { $in: ['product_view', 'PRODUCT_VIEW', 'productView', 'view_item', 'VIEW_ITEM', 'ADD_TO_CART', 'add_to_cart'] }
          }).sort({ timestamp: -1 }).limit(100).toArray();

          for (const ev of mongoTrackingDocs) {
            const h = ev.productHandle || ev.handle || ev.metadata?.handle || (ev.sourcePage?.match(/\/products\/([a-zA-Z0-9\-_]+)/)?.[1]);
            rawTrackingEvents.push({
              id: ev._id,
              productId: ev.productId || ev.product,
              variantId: ev.variantId,
              productTitle: ev.product || ev.title || ev.metadata?.title || ev.metadata?.productTitle,
              handle: h,
              timestamp: ev.timestamp,
              price: ev.price || ev.metadata?.price,
              source: 'mongodb_user_tracking',
              metadata: {
                ...ev.metadata,
                deviceType: ev.deviceType || ev.device || (ev.ip ? 'Mobile Web' : 'Desktop Web'),
                sourcePage: ev.sourcePage
              }
            });
          }
        }

        // Also check abandoned_carts / carts in MongoDB for items added to cart
        const cartOr = [];
        if (candidateCustomerIds.size > 0) {
          cartOr.push({ userId: { $in: Array.from(candidateCustomerIds) } });
        }
        if (sessionIds.size > 0) {
          cartOr.push({ sessionId: { $in: Array.from(sessionIds) } });
        }
        if (targetEmail && targetEmail.trim()) {
          cartOr.push({ email: { $regex: new RegExp(`^${targetEmail.trim()}$`, "i") } });
          cartOr.push({ "customer.email": { $regex: new RegExp(`^${targetEmail.trim()}$`, "i") } });
        }
        if (cartOr.length > 0) {
          const carts = await db.collection("abandoned_carts").find({ $or: cartOr }).sort({ updatedAt: -1 }).limit(5).toArray();
          for (const c of carts) {
            const items = Array.isArray(c.items) ? c.items : [];
            for (const item of items) {
              const h = item.handle || item.Handle;
              rawTrackingEvents.push({
                id: item.id || item.variantId || item.productId,
                productId: item.productId || item.id,
                variantId: item.variantId || item.VariantId,
                productTitle: item.title || item.ProductName || item.name,
                handle: h,
                timestamp: item.addedAt || item.createdAt || c.updatedAt || c.createdAt,
                price: item.price || item.Price,
                source: 'mongodb_cart',
                metadata: {
                  deviceType: 'Desktop Web',
                  source: 'cart'
                }
              });
            }
          }
        }

        await client.close();
      } catch (mErr) {
        fastify.log.warn("Failed to query MongoDB user_tracking/carts:", mErr.message);
      }

      // 3. Query PostgreSQL analyticsEvent
      if (candidateCustomerIds.size > 0 || sessionIds.size > 0) {
        try {
          const orFilter = [];
          if (candidateCustomerIds.size > 0) {
            orFilter.push({ customerId: { in: Array.from(candidateCustomerIds) } });
          }
          if (sessionIds.size > 0) {
            orFilter.push({ sessionId: { in: Array.from(sessionIds) } });
          }

          const pgEvents = await prisma.analyticsEvent.findMany({
            where: {
              OR: orFilter,
              event: { in: ['product_view', 'PRODUCT_VIEW', 'productView', 'view_item', 'VIEW_ITEM', 'ADD_TO_CART', 'add_to_cart'] }
            },
            orderBy: { timestamp: 'desc' },
            take: 100,
          });

          for (const ev of pgEvents) {
            const h = ev.metadata?.handle || ev.metadata?.productHandle || (ev.page?.match(/\/products\/([a-zA-Z0-9\-_]+)/)?.[1]);
            rawTrackingEvents.push({
              id: ev.id,
              productId: ev.productId,
              variantId: ev.variantId,
              productTitle: ev.productTitle || ev.metadata?.title || ev.metadata?.productTitle,
              handle: h,
              timestamp: ev.timestamp,
              price: ev.metadata?.price,
              source: 'postgres_analyticsEvent',
              metadata: ev.metadata
            });
          }
        } catch (pgErr) {
          fastify.log.warn("Failed to query PostgreSQL analyticsEvent:", pgErr.message);
        }
      }

      // 4. Batch query prisma.product and prisma.variant
      const productOrConditions = [];
      const variantIds = [];

      for (const ev of rawTrackingEvents) {
        if (ev.productId) {
          const rawPId = String(ev.productId).replace("gid://shopify/Product/", "").trim();
          productOrConditions.push({ shopifyId: rawPId });
          productOrConditions.push({ shopifyId: `gid://shopify/Product/${rawPId}` });
          productOrConditions.push({ id: rawPId });
        }
        if (ev.handle) {
          productOrConditions.push({ handle: ev.handle });
        }
        if (ev.variantId) {
          const rawVarId = String(ev.variantId).replace("gid://shopify/ProductVariant/", "").trim();
          variantIds.push(rawVarId);
          variantIds.push(`gid://shopify/ProductVariant/${rawVarId}`);
        }
      }

      let dbProducts = [];
      let dbVariants = [];

      if (productOrConditions.length > 0) {
        try {
          dbProducts = await prisma.product.findMany({
            where: { OR: productOrConditions },
            include: { variants: true }
          });
        } catch (pErr) {
          fastify.log.warn("Failed to batch query products for product-views:", pErr.message);
        }
      }

      if (variantIds.length > 0) {
        try {
          dbVariants = await prisma.variant.findMany({
            where: { id: { in: variantIds } },
            include: { product: true }
          });
        } catch (vErr) {
          fastify.log.warn("Failed to batch query variants for product-views:", vErr.message);
        }
      }

      const productMap = new Map();
      for (const p of dbProducts) {
        const rawId = String(p.shopifyId).replace("gid://shopify/Product/", "").trim();
        productMap.set(rawId, p);
        productMap.set(`gid://shopify/Product/${rawId}`, p);
        productMap.set(p.id, p);
        if (p.handle) productMap.set(p.handle, p);
      }

      const variantMap = new Map();
      for (const v of dbVariants) {
        const rawId = String(v.id).replace("gid://shopify/ProductVariant/", "").trim();
        variantMap.set(rawId, v);
        variantMap.set(`gid://shopify/ProductVariant/${rawId}`, v);
        variantMap.set(v.id, v);
      }

      // 5. Deduplicate by handle or product/variant ID, keeping the latest timestamp
      rawTrackingEvents.sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));

      const seen = new Map();
      for (const ev of rawTrackingEvents) {
        const rawPId = ev.productId ? String(ev.productId).replace("gid://shopify/Product/", "").trim() : null;
        const rawVarId = ev.variantId ? String(ev.variantId).replace("gid://shopify/ProductVariant/", "").trim() : null;

        const variant = (rawVarId && variantMap.get(rawVarId)) || null;
        const p = (rawPId && productMap.get(rawPId)) || (ev.handle && productMap.get(ev.handle)) || variant?.product || null;

        const finalHandle = p?.handle || ev.handle || variant?.product?.handle || null;
        const key = finalHandle || rawPId || rawVarId || ev.productTitle || ev.id;

        // Skip non-jewelry items like insurance
        if (finalHandle === 'insurance' || (ev.productTitle && ev.productTitle.toLowerCase() === 'insurance')) {
          continue;
        }

        if (key && !seen.has(key)) {
          const title = ev.productTitle || p?.title || variant?.product?.title || ev.metadata?.title || ev.metadata?.productName || "Unknown Product";
          const image = (variant && variant.image) || p?.image || (p?.images && Array.isArray(p.images) && p.images[0]?.src) || ev.metadata?.image || ev.metadata?.thumbnailImage || ev.metadata?.productImage || null;
          const price = Number((variant && variant.price) || ev.price || p?.price || ev.metadata?.price || ev.metadata?.productPrice || 0);
          const category = p?.type || ev.metadata?.category || ev.metadata?.productType || null;
          const device = ev.metadata?.deviceType || ev.metadata?.device || (ev.metadata?.source ? String(ev.metadata.source) : 'Desktop Web');

          // Only keep valid products
          if ((title && title !== "Unknown Product") || image) {
            seen.set(key, {
              id: ev.id,
              productId: ev.productId || (p ? p.shopifyId : rawPId),
              variantId: ev.variantId || (variant ? variant.id : null),
              ProductName: title,
              title: title,
              Image: image,
              image: image,
              Price: price,
              price: price,
              Handle: finalHandle,
              handle: finalHandle,
              Category: category,
              category: category,
              ViewedAt: ev.timestamp,
              timestamp: ev.timestamp,
              DeviceType: device,
              deviceType: device,
              metadata: ev.metadata
            });
          }
        }
      }

      const productViews = Array.from(seen.values());
      return reply.send({ success: true, data: productViews, total: productViews.length });
    } catch (error) {
      fastify.log.error("POST /customer-oneview/product-views Error:", error);
      if (error.code === 'ERR_MODULE_NOT_FOUND' || error.message?.includes('Cannot find package')) {
        return reply.code(500).send({ error: "mongodb package is not installed on the server." });
      }
      return reply.code(500).send({ error: "Failed to fetch product view data" });
    }
  });

  // ── Shopify Profile Data + Completion Score ── //
  fastify.post("/customer-oneview/shopify-profile", async (request, reply) => {
    try {
      const { shopifyCustomerId, email, phone } = request.body || {};

      // Build the Shopify GID only if it's a valid numeric Shopify ID or valid GID
      let gid = null;
      if (shopifyCustomerId) {
        const raw = String(shopifyCustomerId).trim();
        if (raw.startsWith("gid://shopify/Customer/")) {
          const numPart = raw.replace("gid://shopify/Customer/", "");
          if (/^\d+$/.test(numPart)) {
            gid = raw;
          }
        } else if (/^\d+$/.test(raw)) {
          gid = `gid://shopify/Customer/${raw}`;
        }
      }

      const CUSTOMER_QUERY = `
        id
        firstName
        lastName
        email
        phone
        createdAt
        updatedAt
        emailMarketingConsent { marketingState marketingOptInLevel }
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
        orders(first: 1, sortKey: PROCESSED_AT, reverse: true) {
          edges {
            node {
              id
              name
              processedAt
              totalPriceSet { shopMoney { amount currencyCode } }
            }
          }
        }
      `;

      let customerData = null;

      // If we have a valid numeric GID, fetch directly
      if (gid) {
        try {
          const data = await shopifyAdminFetch(
            `query GetCustomer($id: ID!) { customer(id: $id) { ${CUSTOMER_QUERY} } }`,
            { id: gid }
          );
          customerData = data?.customer || null;
        } catch (fetchErr) {
          fastify.log.warn(`[shopify-profile] Direct fetch failed for ${gid}: ${fetchErr.message}. Attempting email/phone fallback...`);
        }
      }

      // Fallback: lookup by email or phone
      if (!customerData && (email || phone)) {
        try {
          const cleanEmail = (email && !isPlaceholderEmail(email)) ? email.trim() : null;
          const cleanPhone = phone ? String(phone).replace(/\D/g, '').slice(-10) : null;
          if (cleanEmail || cleanPhone) {
            const searchQuery = cleanEmail ? `email:${cleanEmail}` : `phone:*${cleanPhone}`;
            const data = await shopifyAdminFetch(
              `query LookupCustomer($q: String!) { customers(first: 1, query: $q) { edges { node { ${CUSTOMER_QUERY} } } } }`,
              { q: searchQuery }
            );
            customerData = data?.customers?.edges?.[0]?.node || null;
          }
        } catch (searchErr) {
          fastify.log.warn(`[shopify-profile] Search fallback failed: ${searchErr.message}`);
        }
      }

      if (!customerData) {
        return reply.send({ success: false, data: null, profileScore: 0, message: "Customer not found in Shopify" });
      }

      // Parse metafields
      const metafields = (customerData.metafields?.edges || []).map(e => e.node);
      const findMeta = (keys) => {
        for (const k of keys) {
          const found = metafields.find(m =>
            m.key === k ||
            `${m.namespace}.${m.key}` === k ||
            m.key.toLowerCase() === k.toLowerCase()
          );
          if (found) return found.value;
        }
        return null;
      };

      const birthday = findMeta(["birthday", "birth_date", "dob", "custom.birthday", "personal.birthday"]);
      const anniversary = findMeta(["anniversary", "anniversary_date", "custom.anniversary", "personal.anniversary"]);
      const gender = findMeta(["gender", "custom.gender", "personal.gender"]);

      // Email marketing consent
      const marketingState = customerData.emailMarketingConsent?.marketingState || null;
      const emailSubscribed = marketingState === "SUBSCRIBED" || marketingState === "PENDING";

      // Last order
      const lastOrder = customerData.orders?.edges?.[0]?.node || null;
      const lastOrderDate = lastOrder?.processedAt || null;
      const lastOrderName = lastOrder?.name || null;
      const lastOrderAmount = lastOrder?.totalPriceSet?.shopMoney?.amount || null;

      // Normalize profile fields
      const profile = {
        shopifyCustomerId: customerData.id,
        shopifyCustomerGid: customerData.id,
        firstName: customerData.firstName || null,
        lastName: customerData.lastName || null,
        fullName: [customerData.firstName, customerData.lastName].filter(Boolean).join(" ") || null,
        email: customerData.email || null,
        phone: customerData.phone || null,
        birthday: birthday || null,
        anniversary: anniversary || null,
        gender: gender || null,
        address: customerData.defaultAddress || null,
        createdAt: customerData.createdAt || null,
        updatedAt: customerData.updatedAt || null,
        emailMarketingConsent: marketingState,
        emailSubscribed,
        lastOrderDate,
        lastOrderName,
        lastOrderAmount,
        rawMetafields: metafields,
      };

      // ── Profile Completion Score (9 fields × ~11.1% each) ──
      const scoreFields = [
        { key: "name",         filled: !!(profile.firstName || profile.lastName) },
        { key: "phone",        filled: !!profile.phone },
        { key: "email",        filled: !!profile.email },
        { key: "birthday",     filled: !!profile.birthday },
        { key: "anniversary",  filled: !!profile.anniversary },
        { key: "address",      filled: !!(profile.address?.address1) },
        { key: "emailSubscribed", filled: emailSubscribed },
        { key: "createdAt",    filled: !!profile.createdAt },
        { key: "updatedAt",    filled: !!profile.updatedAt },
      ];
      const filledCount = scoreFields.filter(f => f.filled).length;
      const profileScore = Math.round((filledCount / scoreFields.length) * 100);
      const missingFields = scoreFields.filter(f => !f.filled).map(f => f.key);

      return reply.send({
        success: true,
        data: profile,
        profileScore,
        filledCount,
        totalFields: scoreFields.length,
        missingFields,
      });
    } catch (error) {
      fastify.log.error("POST /customer-oneview/shopify-profile Error:", error);
      return reply.code(500).send({ success: false, error: "Failed to fetch Shopify profile data" });
    }
  });

  // ── Shopify Customer Update ── //
  fastify.post("/customer-oneview/shopify-update", async (request, reply) => {
    try {
      const { shopifyCustomerId, firstName, lastName, email, phone, birthday, anniversary, gender, emailSubscribed } = request.body;
      if (!shopifyCustomerId) return reply.code(400).send({ success: false, error: "shopifyCustomerId is required" });

      const raw = String(shopifyCustomerId).trim();
      let gid = null;
      if (raw.startsWith("gid://shopify/Customer/")) {
        const numPart = raw.replace("gid://shopify/Customer/", "");
        if (/^\d+$/.test(numPart)) gid = raw;
      } else if (/^\d+$/.test(raw)) {
        gid = `gid://shopify/Customer/${raw}`;
      }

      if (!gid) {
        return reply.code(400).send({ success: false, error: "Customer does not have a valid Shopify account (POS only)" });
      }

      fastify.log.info(`[shopify-update] Updating customer ${gid}`);

      // ── 1. Update main customer fields (name, email, phone) ──
      const updateInput = {};
      if (firstName !== undefined) updateInput.firstName = firstName;
      if (lastName !== undefined) updateInput.lastName = lastName;
      if (email !== undefined) updateInput.email = email;
      if (phone !== undefined) updateInput.phone = phone || null;
      // Note: emailMarketingConsent is handled via separate mutation below

      if (Object.keys(updateInput).length > 0) {
        const updateResult = await shopifyAdminFetch(`
          mutation UpdateCustomer($input: CustomerInput!) {
            customerUpdate(input: $input) {
              customer { id firstName lastName email phone updatedAt }
              userErrors { field message }
            }
          }
        `, { input: { id: gid, ...updateInput } });

        const userErrors = updateResult?.customerUpdate?.userErrors || [];
        if (userErrors.length > 0) {
          fastify.log.error("[shopify-update] customerUpdate errors:", userErrors);
          return reply.code(400).send({ success: false, error: userErrors[0].message, userErrors });
        }
      }

      // ── 2. Update email marketing consent (separate mutation) ──
      if (emailSubscribed !== undefined) {
        try {
          const consentResult = await shopifyAdminFetch(`
            mutation UpdateEmailConsent($input: CustomerEmailMarketingConsentUpdateInput!) {
              customerEmailMarketingConsentUpdate(input: $input) {
                customer { id emailMarketingConsent { marketingState } }
                userErrors { field message }
              }
            }
          `, {
            input: {
              customerId: gid,
              emailMarketingConsent: {
                marketingState: emailSubscribed ? "SUBSCRIBED" : "UNSUBSCRIBED",
                marketingOptInLevel: "SINGLE_OPT_IN",
                consentUpdatedAt: new Date().toISOString(),
              },
            },
          });
          const consentErrors = consentResult?.customerEmailMarketingConsentUpdate?.userErrors || [];
          if (consentErrors.length > 0) {
            fastify.log.warn("[shopify-update] consent update errors (non-fatal):", consentErrors);
          }
        } catch (consentErr) {
          fastify.log.warn("[shopify-update] consent update failed (non-fatal):", consentErr.message);
        }
      }
      const metafieldMutations = [];
      if (birthday !== undefined && birthday !== null && birthday !== "") {
        metafieldMutations.push({
          ownerId: gid,
          namespace: "custom",
          key: "birthday",
          value: birthday,
          type: "date",
        });
      }
      if (anniversary !== undefined && anniversary !== null && anniversary !== "") {
        metafieldMutations.push({
          ownerId: gid,
          namespace: "custom",
          key: "anniversary",
          value: anniversary,
          type: "date",
        });
      }
      if (gender !== undefined && gender !== null && gender !== "") {
        metafieldMutations.push({
          ownerId: gid,
          namespace: "custom",
          key: "gender",
          value: gender,
          type: "single_line_text_field",
        });
      }

      if (metafieldMutations.length > 0) {
        const metaResult = await shopifyAdminFetch(`
          mutation SetMetafields($metafields: [MetafieldsSetInput!]!) {
            metafieldsSet(metafields: $metafields) {
              metafields { id key value }
              userErrors { field message }
            }
          }
        `, { metafields: metafieldMutations });
        const metaErrors = metaResult?.metafieldsSet?.userErrors || [];
        if (metaErrors.length > 0) {
          fastify.log.error("[shopify-update] metafieldsSet errors:", metaErrors);
          return reply.code(400).send({ success: false, error: metaErrors[0].message });
        }
      }

      // ── 3. Re-fetch fresh profile ──
      const CUSTOMER_QUERY = `
        id firstName lastName email phone createdAt updatedAt
        emailMarketingConsent { marketingState }
        defaultAddress { address1 address2 city province zip country }
        metafields(first: 50) { edges { node { id namespace key value type } } }
        orders(first: 1, sortKey: PROCESSED_AT, reverse: true) {
          edges { node { id name processedAt totalPriceSet { shopMoney { amount currencyCode } } } }
        }
      `;

      const freshData = await shopifyAdminFetch(
        `query GetCustomer($id: ID!) { customer(id: $id) { ${CUSTOMER_QUERY} } }`,
        { id: gid }
      );
      const c = freshData?.customer;
      if (!c) return reply.send({ success: true, message: "Updated but could not re-fetch" });

      const metafields = (c.metafields?.edges || []).map(e => e.node);
      const findMeta = (keys) => {
        for (const k of keys) {
          const found = metafields.find(m => m.key === k || `${m.namespace}.${m.key}` === k || m.key.toLowerCase() === k.toLowerCase());
          if (found) return found.value;
        }
        return null;
      };

      const newBirthday = findMeta(["birthday", "birth_date", "dob", "custom.birthday"]);
      const newAnniversary = findMeta(["anniversary", "anniversary_date", "custom.anniversary"]);
      const newGender = findMeta(["gender", "custom.gender", "personal.gender"]);
      const marketingState = c.emailMarketingConsent?.marketingState || null;
      const newEmailSubscribed = marketingState === "SUBSCRIBED" || marketingState === "PENDING";
      const lastOrder = c.orders?.edges?.[0]?.node || null;

      const freshProfile = {
        shopifyCustomerId: c.id,
        shopifyCustomerGid: c.id,
        firstName: c.firstName || null,
        lastName: c.lastName || null,
        fullName: [c.firstName, c.lastName].filter(Boolean).join(" ") || null,
        email: c.email || null,
        phone: c.phone || null,
        birthday: newBirthday || null,
        anniversary: newAnniversary || null,
        gender: newGender || null,
        address: c.defaultAddress || null,
        createdAt: c.createdAt || null,
        updatedAt: c.updatedAt || null,
        emailMarketingConsent: marketingState,
        emailSubscribed: newEmailSubscribed,
        lastOrderDate: lastOrder?.processedAt || null,
        lastOrderName: lastOrder?.name || null,
        lastOrderAmount: lastOrder?.totalPriceSet?.shopMoney?.amount || null,
        rawMetafields: metafields,
      };

      const scoreFields = [
        { key: "name",          filled: !!(freshProfile.firstName || freshProfile.lastName) },
        { key: "phone",         filled: !!freshProfile.phone },
        { key: "email",         filled: !!freshProfile.email },
        { key: "birthday",      filled: !!freshProfile.birthday },
        { key: "anniversary",   filled: !!freshProfile.anniversary },
        { key: "address",       filled: !!(freshProfile.address?.address1) },
        { key: "emailSubscribed", filled: newEmailSubscribed },
        { key: "createdAt",     filled: !!freshProfile.createdAt },
        { key: "updatedAt",     filled: !!freshProfile.updatedAt },
      ];
      const filledCount = scoreFields.filter(f => f.filled).length;
      const profileScore = Math.round((filledCount / scoreFields.length) * 100);
      const missingFields = scoreFields.filter(f => !f.filled).map(f => f.key);

      return reply.send({ success: true, data: freshProfile, profileScore, filledCount, totalFields: scoreFields.length, missingFields });
    } catch (error) {
      fastify.log.error("POST /customer-oneview/shopify-update Error:", error.message);
      return reply.code(500).send({ success: false, error: error.message || "Failed to update Shopify customer" });
    }
  });


  // PostgreSQL Try at Home click count per customer
  fastify.post("/customer-oneview/try-at-home", async (request, reply) => {
    try {
      const { mobile } = request.body;
      const orConditions = [];

      let resolvedShopifyId = request.body.shopifyCustomerId;
      if (!resolvedShopifyId && request.body.email && request.body.email.trim()) {
        try {
          const data = await shopifyAdminFetch(`
            query { customers(first: 1, query: "email:${request.body.email.trim()}") { edges { node { id } } } }
          `);
          resolvedShopifyId = data.customers?.edges?.[0]?.node?.id;
        } catch (e) {
          fastify.log.error("Shopify try-at-home email lookup failed:", e.message);
        }
      }

      if (resolvedShopifyId) {
        const rawId = String(resolvedShopifyId).trim().replace("gid://shopify/Customer/", "");
        orConditions.push({ customerId: rawId });
        orConditions.push({ customerId: `gid://shopify/Customer/${rawId}` });
      }

      let count = 0;
      if (orConditions.length > 0) {
        count = await prisma.analyticsEvent.count({
          where: {
            OR: orConditions,
            event: {
              equals: 'try_at_home_click',
              mode: 'insensitive'
            }
          }
        });
      }
      return reply.send({ success: true, count });
    } catch (error) {
      fastify.log.error("POST /customer-oneview/try-at-home Error:", error);
      return reply.code(500).send({ error: "Failed to fetch try-at-home count" });
    }
  });

  // GCP BigQuery Zoho Deals for Customer OneView
  fastify.post("/customer-oneview/zoho-deals", async (request, reply) => {
    try {
      const { mobile, email, customerName, customerId } = request.body || {};
      const { getZohoDealsForCustomer } = await import("../utils/bigquery.js");

      const result = await getZohoDealsForCustomer({
        mobile,
        email,
        customerName,
        customerId
      });

      return reply.send({
        success: true,
        deals: result.deals,
        metrics: result.metrics,
        count: result.count
      });
    } catch (error) {
      fastify.log.error("POST /customer-oneview/zoho-deals Error:", error);
      return reply.status(500).send({
        success: false,
        error: error.message || "Failed to fetch Zoho Deals from BigQuery",
        deals: [],
        metrics: { totalDeals: 0, totalAmount: 0, wonDeals: 0, activeDeals: 0, lostDeals: 0 }
      });
    }
  });

  // GCP BigQuery Zoho Calls & Telephony Recordings for Customer OneView
  fastify.post("/customer-oneview/zoho-calls", async (request, reply) => {
    try {
      const { mobile, email, customerName, customerId, dealIds } = request.body || {};
      const { getZohoCallsForCustomer } = await import("../utils/bigquery.js");

      const result = await getZohoCallsForCustomer({
        mobile,
        email,
        customerName,
        customerId,
        dealIds
      });

      return reply.send({
        success: true,
        calls: result.calls,
        metrics: result.metrics,
        count: result.count
      });
    } catch (error) {
      fastify.log.error("POST /customer-oneview/zoho-calls Error:", error);
      return reply.status(500).send({
        success: false,
        error: error.message || "Failed to fetch Call records from BigQuery",
        calls: [],
        metrics: { totalCalls: 0, totalDurationSeconds: 0, attendedCalls: 0, missedCalls: 0, recordingsAvailable: 0, avgDurationSeconds: 0 },
        count: 0
      });
    }
  });

  // Stream Call Audio Recording from Zoho PhoneBridge/Voice/CRM (with fallback)
  fastify.get("/customer-oneview/zoho-calls/:callId/audio", async (request, reply) => {
    const { handleStreamZohoAudio } = await import("../utils/zohoAudio.js");
    return handleStreamZohoAudio(request, reply);
  });

  fastify.get("/customer-oneview/zoho-calls/audio", async (request, reply) => {
    const { handleStreamZohoAudio } = await import("../utils/zohoAudio.js");
    return handleStreamZohoAudio(request, reply);
  });

  // Customer Appointments (Zoho Meetings Journey)
  fastify.post("/customer-oneview/appointments", async (request, reply) => {
    try {
      const { email, phone } = request.body || {};
      const { getCustomerAppointments } = await import("../utils/bigquery.js");
      
      const appointments = await getCustomerAppointments(email, phone);
      
      return reply.send({
        success: true,
        appointments: appointments
      });
    } catch (error) {
      fastify.log.error("POST /customer-oneview/appointments Error:", error);
      return reply.status(500).send({
        success: false,
        error: error.message || "Failed to load customer appointments",
        appointments: []
      });
    }
  });

  // Customer Chat History (WhatsApp & Web Live Chat)
  fastify.post("/customer-oneview/chats", async (request, reply) => {
    try {
      const { mobile, email, customerName, customerId } = request.body || {};
      const { getCustomerChats } = await import("../utils/bigquery.js");

      const chatData = await getCustomerChats({
        mobile,
        email,
        customerName,
        customerId
      });

      return reply.send({
        success: true,
        ...chatData
      });
    } catch (error) {
      fastify.log.error("POST /customer-oneview/chats Error:", error);
      return reply.status(500).send({
        success: false,
        error: error.message || "Failed to load customer chat history",
        channels: []
      });
    }
  });

  // WebEngage Marketing Intelligence from GCP BigQuery
  fastify.post("/customer-oneview/webengage-marketing", async (request, reply) => {
    try {
      const { mobile, email, customerName, customerId, startDate, endDate, datePreset } = request.body || {};
      const { getWebEngageMarketingForCustomer } = await import("../utils/bigquery.js");

      const result = await getWebEngageMarketingForCustomer({
        mobile,
        email,
        customerName,
        customerId,
        startDate,
        endDate,
        datePreset
      });

      return reply.send({
        success: true,
        ...result
      });
    } catch (error) {
      fastify.log.error("POST /customer-oneview/webengage-marketing Error:", error);
      return reply.status(500).send({
        success: false,
        error: error.message || "Failed to load WebEngage marketing data from BigQuery",
        summary: { totalTouchpoints: 0, totalSent: 0, totalDelivered: 0, deliveryRate: 0, totalInteractions: 0, interactionRate: 0, totalClicks: 0, topChannel: 'None' },
        channels: [],
        intent: {},
        timeline: [],
        count: 0
      });
    }
  });

  // Customer Store Interactions & Product Trials (PostgreSQL + GCP BigQuery)
  const handleStoreInteractions = async (request, reply) => {
    try {
      const { customerId, partyId, mobile, email } = (request.method === 'GET' ? request.query : request.body) || {};
      const { getStoreTrialsForCustomer } = await import("../utils/bigquery.js");
      const { prisma } = await import("../utils/prisma.js");

      // 1. Fetch customer from PostgreSQL to get CRM visits and POS details
      let dbCustomer = null;
      const orConds = [];
      if (customerId) {
        orConds.push({ id: String(customerId) });
        orConds.push({ shopifyId: String(customerId) });
        orConds.push({ shopifyId: `gid://shopify/Customer/${customerId}` });
        const numCid = parseInt(customerId, 10);
        if (!isNaN(numCid) && numCid <= 2147483647) {
          orConds.push({ partyId: numCid });
          orConds.push({ crmCustomerId: numCid });
        }
      }
      if (partyId) {
        const numPid = parseInt(partyId, 10);
        if (!isNaN(numPid) && numPid <= 2147483647) orConds.push({ partyId: numPid });
      }
      if (mobile) {
        const cleanPhone = String(mobile).replace(/\D/g, '').slice(-10);
        if (cleanPhone.length >= 7) {
          orConds.push({ phone: { contains: cleanPhone } });
        }
      }
      if (email && String(email).includes('@')) {
        orConds.push({ email: { equals: String(email).trim(), mode: 'insensitive' } });
      }

      if (orConds.length > 0) {
        dbCustomer = await prisma.shopifyCustomer.findFirst({
          where: { OR: orConds }
        });
      }

      const resolvedPartyId = dbCustomer?.partyId || (partyId && !isNaN(parseInt(partyId, 10)) ? parseInt(partyId, 10) : null);
      const resolvedPhone = dbCustomer?.phone || mobile || null;
      const resolvedEmail = dbCustomer?.email || email || null;

      // 2. Extract store visits from customer.crmData.customer_visits
      const crmData = (dbCustomer?.crmData && typeof dbCustomer.crmData === 'object' && !Array.isArray(dbCustomer.crmData)) ? dbCustomer.crmData : {};
      const posData = (dbCustomer?.posData && typeof dbCustomer.posData === 'object' && !Array.isArray(dbCustomer.posData)) ? dbCustomer.posData : {};

      const rawVisits = Array.isArray(crmData.customer_visits) ? crmData.customer_visits : [];
      const visits = rawVisits.map((v, idx) => ({
        id: v.id || `visit_${idx}`,
        date: v.date || null,
        source: v.source || 'Store Walk-in',
        companyName: v.company_name || v.mailing_name || 'Retail Store',
        companyCode: v.company_code || '',
        salesperson: v.salesperson || v.employee_name || 'Store Relationship Manager',
        customerName: v.customer_name || dbCustomer?.displayName || 'Customer',
        visitType: v.visit_type === 1 ? 'Showroom Visit' : 'In-Store Consultation',
        status: 'Completed'
      })).sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));

      // 3. Fetch Product Trials (In-Store Scans) from BigQuery (Pos.estimation_item_scan)
      let trials = [];
      try {
        trials = await getStoreTrialsForCustomer({
          partyId: resolvedPartyId,
          mobile: resolvedPhone,
          email: resolvedEmail
        });

        // Enrich trials with PostgreSQL products table (high-res image, official title, price)
        if (trials.length > 0) {
          const productIds = trials.map(t => t.externalProductId).filter(Boolean);
          if (productIds.length > 0) {
            const gidList = productIds.flatMap(pid => [String(pid), `gid://shopify/Product/${pid}`]);
            const matchedProducts = await prisma.product.findMany({
              where: { shopifyId: { in: gidList } },
              select: { shopifyId: true, title: true, image: true, price: true, handle: true }
            });
            const prodMap = new Map();
            matchedProducts.forEach(p => {
              const rawId = p.shopifyId.replace(/^gid:\/\/shopify\/Product\//, '');
              prodMap.set(rawId, p);
              prodMap.set(p.shopifyId, p);
            });
            trials = trials.map(t => {
              const matched = t.externalProductId ? prodMap.get(String(t.externalProductId)) : null;
              return {
                ...t,
                itemName: matched?.title || t.itemName,
                image: matched?.image || t.image,
                price: (matched?.price && matched.price > 0) ? matched.price : t.price,
                handle: matched?.handle || null
              };
            });
          }
        }
      } catch (trialErr) {
        fastify.log.warn("BigQuery getStoreTrialsForCustomer error: " + trialErr.message);
      }

      // 4. Resolve salesperson / staff details from visits, deals, POS
      const staffMap = new Map();
      visits.forEach(v => {
        if (v.salesperson && v.salesperson !== 'Store Relationship Manager' && v.salesperson !== 'Store Executive') {
          staffMap.set(v.salesperson, {
            name: v.salesperson,
            store: v.companyName,
            role: 'Store Relationship Manager',
            lastInteraction: v.date
          });
        }
      });

      // 5. Preferred Store Calculation
      const storeCount = {};
      visits.forEach(v => {
        if (v.companyName) {
          storeCount[v.companyName] = (storeCount[v.companyName] || 0) + 1;
        }
      });
      trials.forEach(t => {
        if (t.storeName) {
          storeCount[t.storeName] = (storeCount[t.storeName] || 0) + 1;
        }
      });
      let preferredStore = posData.mailing_name || (visits[0]?.companyName) || 'None Recorded';
      let maxCount = 0;
      for (const [store, cnt] of Object.entries(storeCount)) {
        if (cnt > maxCount) {
          maxCount = cnt;
          preferredStore = store;
        }
      }

      return reply.send({
        success: true,
        visits,
        trials,
        salespersons: Array.from(staffMap.values()),
        metrics: {
          totalVisits: visits.length,
          totalTrials: trials.length,
          preferredStore,
          partyId: resolvedPartyId,
          partyCode: dbCustomer?.partyCode || posData.party_code || null
        }
      });
    } catch (error) {
      fastify.log.error("store-interactions Error:", error);
      return reply.status(500).send({
        success: false,
        error: error.message,
        visits: [],
        trials: [],
        salespersons: [],
        metrics: { totalVisits: 0, totalTrials: 0, preferredStore: '-' }
      });
    }
  };

  fastify.post("/customer-oneview/store-interactions", handleStoreInteractions);
  fastify.get("/customer-oneview/store-interactions", handleStoreInteractions);

  // Customer Chat Send Message (Agent reply)
  fastify.post("/customer-oneview/chat/send", async (request, reply) => {
    try {
      const { channelId, text, customerId, customerPhone } = request.body || {};
      if (!text || !text.trim()) {
        return reply.status(400).send({ error: "Message text is required" });
      }

      const sentMessage = {
        id: `msg_${Date.now()}`,
        sender: 'agent',
        senderName: 'Lucira Concierge',
        text: text.trim(),
        timestamp: 'Just now',
        isoTime: new Date().toISOString(),
        status: 'sent'
      };

      return reply.send({
        success: true,
        message: sentMessage
      });
    } catch (error) {
      fastify.log.error("POST /customer-oneview/chat/send Error:", error);
      return reply.status(500).send({ success: false, error: "Failed to send message" });
    }
  });

  // ── Helper: Parse customer metafields with priority for custom namespace ── //
  function extractCustomerMetafields(metafieldEdges = []) {
    const metafields = (metafieldEdges || []).map(e => e.node || e);
    
    // Priority finder: custom namespace first, then main/other namespaces
    const findPriorityMeta = (keys) => {
      // 1. First search for explicit custom namespace or custom. prefix
      for (const k of keys) {
        const customFound = metafields.find(m =>
          (m.namespace === "custom" && m.key?.toLowerCase() === k.toLowerCase()) ||
          `${m.namespace}.${m.key}`.toLowerCase() === `custom.${k.toLowerCase()}`
        );
        if (customFound?.value && String(customFound.value).trim()) {
          return { value: customFound.value, source: "custom" };
        }
      }

      // 2. Next search for main / root / other namespace metafield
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
    const birthdayMeta = findPriorityMeta(["birthday", "birth_date", "dob"]);
    const anniversaryMeta = findPriorityMeta(["anniversary", "anniversary_date"]);
    const avatarMeta = findPriorityMeta(["avatar_url", "avatar", "profile_image", "profile_picture", "image_url"]);

    let gender = genderMeta.value;
    let birthday = birthdayMeta.value;
    let anniversary = anniversaryMeta.value;
    let avatarUrl = avatarMeta.value;

    // Fallback to unstructured if details are not available
    if (!gender && unstructured?.gender) gender = unstructured.gender;
    if (!birthday && (unstructured?.birthday || unstructured?.birth_date || unstructured?.dob)) {
      birthday = unstructured.birthday || unstructured.birth_date || unstructured.dob;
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

  // ── In-Memory Sync State for Real-Time Progress ── //
  let syncState = {
    isSyncing: false,
    syncedCount: 0,
    totalEstimated: 2550,
    progress: 0,
    step: "idle",
    lastSyncedAt: null,
    startedAt: null,
    error: null,
  };

  // ── Get Sync Progress Status ── //
  fastify.get("/shopify/sync/status", async (request, reply) => {
    if (!syncState.lastSyncedAt) {
      try {
        const latest = await prisma.shopifyCustomer.findFirst({
          orderBy: { updatedAt: "desc" },
          select: { updatedAt: true }
        });
        if (latest?.updatedAt) {
          syncState.lastSyncedAt = latest.updatedAt.toISOString();
        }
      } catch {}
    }
    return reply.send({
      success: true,
      ...syncState
    });
  });

  // Helper to run bulk sync asynchronously in the background
  async function runCustomerBulkSync() {
    try {
      let hasNextPage = true;
      let cursor = null;
      let totalSynced = 0;
      let batchCount = 0;
      const estimatedTotal = syncState.totalEstimated || 21000;

      const CUSTOMERS_PAGED_QUERY = `
        query GetCustomers($first: Int!, $after: String) {
          customers(first: $first, after: $after, sortKey: UPDATED_AT, reverse: true) {
            pageInfo {
              hasNextPage
              endCursor
            }
            edges {
              node {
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
          }
        }
      `;

      while (hasNextPage) {
        batchCount++;
        syncState.step = `Fetching batch ${batchCount} from Shopify...`;

        const res = await shopifyAdminFetch(CUSTOMERS_PAGED_QUERY, {
          first: 50,
          after: cursor,
        });

        const customerEdges = res?.customers?.edges || [];
        if (customerEdges.length === 0) break;

        for (const edge of customerEdges) {
          const c = edge.node;
          if (!c || !c.id) continue;

          const marketingState = c.emailMarketingConsent?.marketingState || null;
          const emailSubscribed = marketingState === "SUBSCRIBED" || marketingState === "PENDING";
          const ordersCount = parseInt(c.numberOfOrders || "0", 10) || 0;
          const totalSpent = parseFloat(c.amountSpent?.amount || "0") || 0.0;
          const currency = c.amountSpent?.currencyCode || "INR";

          // Format location: e.g. "Thane MH, India"
          const city = c.defaultAddress?.city;
          const province = c.defaultAddress?.province;
          const country = c.defaultAddress?.country;
          let location = null;
          if (city || province || country) {
            const parts = [];
            if (city && province) {
              parts.push(`${city} ${province}`);
            } else if (city) {
              parts.push(city);
            } else if (province) {
              parts.push(province);
            }
            if (country) parts.push(country);
            location = parts.join(", ");
          }

          const { birthday, anniversary, gender, avatarUrl, metafields, unstructured, nectorProps } =
            extractCustomerMetafields(c.metafields?.edges || []);

          // Fallback phone from nector if not set
          const phone = c.phone || (nectorProps?.nector_user_mobile && nectorProps.nector_user_mobile !== "nullnull" ? `+${nectorProps.nector_user_mobile}` : null);

          // Check if customer already exists in PostgreSQL to preserve POS-enriched data
          const existing = await prisma.shopifyCustomer.findFirst({
            where: { shopifyId: c.id }
          });

          // Check if customer name from Shopify is a placeholder (user customer, unlock coupon user, etc.)
          const isShopifyNamePlaceholder =
            isPlaceholderCustomerName(c.displayName) ||
            isPlaceholderCustomerName(c.firstName) ||
            isPlaceholderCustomerName(c.lastName);

          let resolvedDisplayName = c.displayName || [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email || "Customer";
          let resolvedFirstName = c.firstName || null;
          let resolvedLastName = c.lastName || null;
          let resolvedPartyId = existing?.partyId || null;
          let resolvedPartyCode = existing?.partyCode || null;
          let resolvedPartyName = existing?.partyName || null;
          let resolvedPosData = existing?.posData || null;
          let resolvedPosSyncedAt = existing?.posSyncedAt || null;

          if (existing?.partyName && !isPlaceholderCustomerName(existing.partyName)) {
            resolvedDisplayName = existing.partyName;
            if (isShopifyNamePlaceholder) {
              const parts = existing.partyName.trim().split(/\s+/);
              resolvedFirstName = parts[0] || existing.partyName;
              resolvedLastName = parts.slice(1).join(" ") || null;
            }
          } else if (isShopifyNamePlaceholder && phone) {
            const p10 = phone.replace(/\D/g, "").slice(-10);
            if (p10 && p10.length === 10) {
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
          }

          const customerData = {
            shopifyId: c.id,
            firstName: resolvedFirstName,
            lastName: resolvedLastName,
            displayName: resolvedDisplayName,
            email: c.email || existing?.email || null,
            phone: phone || existing?.phone || null,
            partyId: resolvedPartyId,
            partyCode: resolvedPartyCode,
            partyName: resolvedPartyName,
            posData: resolvedPosData,
            posSyncedAt: resolvedPosSyncedAt,
            emailSubscribed,
            marketingState,
            ordersCount,
            totalSpent,
            currency,
            defaultAddress: c.defaultAddress || existing?.defaultAddress || null,
            location: location || existing?.location || null,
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
            shopifyUpdatedAt: c.updatedAt ? new Date(c.updatedAt) : null,
          };

          await prisma.shopifyCustomer.upsert({
            where: { shopifyId: c.id },
            update: customerData,
            create: customerData,
          });

          totalSynced++;
        }

        const pct = Math.min(96, Math.round((totalSynced / Math.max(1, estimatedTotal)) * 92) + 4);
        syncState.syncedCount = totalSynced;
        syncState.progress = pct;
        syncState.step = `Synced ${totalSynced.toLocaleString()} customers to PostgreSQL...`;

        hasNextPage = res?.customers?.pageInfo?.hasNextPage || false;
        cursor = res?.customers?.pageInfo?.endCursor || null;

        // Rate limit pacing between batches to protect Shopify API leaky bucket
        await new Promise((r) => setTimeout(r, 100));

        // Safety break if excessive iterations (allows up to 75,000 customers)
        if (batchCount > 1500) break;
      }

      const completedAt = new Date().toISOString();
      syncState = {
        isSyncing: false,
        syncedCount: totalSynced,
        totalEstimated: totalSynced,
        progress: 100,
        step: `Sync complete! ${totalSynced.toLocaleString()} customers updated in PostgreSQL.`,
        lastSyncedAt: completedAt,
        startedAt: null,
        error: null,
      };

      try {
        await prisma.syncStatus.upsert({
          where: { type: 'shopify_customers' },
          update: { status: 'complete', updatedAt: new Date() },
          create: { type: 'shopify_customers', status: 'complete', updatedAt: new Date() }
        });
      } catch {}

      fastify.log.info(`[CustomerSync] Sync complete. Synced ${totalSynced} customers to PostgreSQL.`);
    } catch (error) {
      fastify.log.error("[CustomerSync] Error during background customer sync:", error);
      syncState.isSyncing = false;
      syncState.error = error.message;
    }
  }

  // ── Sync Customers from Shopify into PostgreSQL (Non-blocking background runner) ── //
  fastify.post("/shopify/sync", async (request, reply) => {
    try {
      if (syncState.isSyncing) {
        return reply.send({
          success: true,
          isSyncing: true,
          message: "Shopify customers sync is already running in background.",
          ...syncState
        });
      }

      fastify.log.info("Starting Shopify customers sync in background...");
      let estimatedTotal = 21000;
      try {
        const countRes = await shopifyAdminRestFetch("customers/count.json").catch(() => null);
        if (countRes && typeof countRes.count === "number" && countRes.count > 0) {
          estimatedTotal = countRes.count;
        } else {
          const currentCount = await prisma.shopifyCustomer.count().catch(() => 0);
          estimatedTotal = Math.max(currentCount, 21000);
        }
      } catch {
        estimatedTotal = 21000;
      }

      syncState = {
        isSyncing: true,
        syncedCount: 0,
        totalEstimated: estimatedTotal,
        progress: 3,
        step: "Connecting to Shopify Admin API...",
        lastSyncedAt: syncState.lastSyncedAt,
        startedAt: new Date().toISOString(),
        error: null,
      };

      // Launch async loop in background without blocking HTTP response
      setImmediate(runCustomerBulkSync);

      return reply.send({
        success: true,
        isSyncing: true,
        message: "Shopify customers sync started in background.",
        totalEstimated: estimatedTotal,
        startedAt: syncState.startedAt
      });
    } catch (error) {
      fastify.log.error("POST /shopify/sync Error:", error);
      return reply.status(500).send({
        success: false,
        error: error.message || "Failed to start sync"
      });
    }
  });

  // ── Sync Customers from Ornaverse POS into PostgreSQL (Non-blocking background runner) ── //
  fastify.post("/pos/sync", async (request, reply) => {
    try {
      if (posSyncState.isSyncing) {
        return reply.send({
          success: true,
          isSyncing: true,
          message: "POS customers sync is already running in background.",
          ...posSyncState
        });
      }

      fastify.log.info("Starting Ornaverse POS customers sync in background...");
      setImmediate(runPosCustomerSync);

      return reply.send({
        success: true,
        isSyncing: true,
        message: "POS customers sync started in background.",
        ...posSyncState
      });
    } catch (error) {
      fastify.log.error("POST /pos/sync Error:", error);
      return reply.status(500).send({
        success: false,
        error: error.message || "Failed to start POS sync"
      });
    }
  });

  fastify.get("/test-pos-search", async (request, reply) => {
    try {
      const token = await getOrnaverseToken();
      const listUrl = "https://lucira.live.ornaverse.in/Services/POS/Customer/List";
      const payload = {
        ContainsText: "9740866466",
        Take: 10,
        Skip: 0,
        company_id: 1,
      };
      const res = await fetch(listUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      return reply.send({ success: true, ornaData: data });
    } catch (e) {
      return reply.send({ success: false, error: e.message });
    }
  });

  // ── Get POS Sync Status ── //
  fastify.get("/pos/sync/status", async (request, reply) => {
    if (!posSyncState.lastSyncedAt) {
      try {
        const latest = await prisma.shopifyCustomer.findFirst({
          where: { posSyncedAt: { not: null } },
          orderBy: { posSyncedAt: "desc" },
          select: { posSyncedAt: true }
        });
        if (latest?.posSyncedAt) {
          posSyncState.lastSyncedAt = latest.posSyncedAt.toISOString();
        }
      } catch {}
    }
    return reply.send({
      success: true,
      ...posSyncState
    });
  });

  // ── Sync Customers from Ornaverse SCM / CRM into PostgreSQL (Non-blocking background runner) ── //
  fastify.post("/crm/sync", async (request, reply) => {
    try {
      if (crmSyncState.isSyncing) {
        return reply.send({
          success: true,
          isSyncing: true,
          message: "CRM customers sync is already running in background.",
          ...crmSyncState
        });
      }

      fastify.log.info("Starting Ornaverse SCM / CRM customers sync in background...");
      setImmediate(runCrmCustomerSync);

      return reply.send({
        success: true,
        isSyncing: true,
        message: "CRM customers sync started in background.",
        ...crmSyncState
      });
    } catch (error) {
      fastify.log.error("POST /crm/sync Error:", error);
      return reply.status(500).send({
        success: false,
        error: error.message || "Failed to start CRM sync"
      });
    }
  });

  // ── Get CRM Sync Status ── //
  fastify.get("/crm/sync/status", async (request, reply) => {
    if (!crmSyncState.lastSyncedAt) {
      try {
        const latest = await prisma.shopifyCustomer.findFirst({
          where: { crmSyncedAt: { not: null } },
          orderBy: { crmSyncedAt: "desc" },
          select: { crmSyncedAt: true }
        });
        if (latest?.crmSyncedAt) {
          crmSyncState.lastSyncedAt = latest.crmSyncedAt.toISOString();
        }
      } catch {}
    }
    return reply.send({
      success: true,
      ...crmSyncState
    });
  });

  // ── Zoho CRM Sync ── //
  fastify.post("/zoho/sync", async (request, reply) => {
    try {
      if (zohoSyncState.isSyncing) {
        return reply.send({
          success: true,
          isSyncing: true,
          message: "Zoho customers sync is already running in background.",
          ...zohoSyncState
        });
      }

      fastify.log.info("Starting Zoho customers sync in background...");
      setImmediate(runZohoCustomerSync);

      return reply.send({
        success: true,
        isSyncing: true,
        message: "Zoho customers sync started in background.",
        ...zohoSyncState
      });
    } catch (error) {
      fastify.log.error("POST /zoho/sync Error:", error);
      return reply.status(500).send({
        success: false,
        error: error.message || "Failed to start Zoho sync"
      });
    }
  });

  fastify.get("/zoho/sync/status", async (request, reply) => {
    if (!zohoSyncState.lastSyncedAt) {
      try {
        const latest = await prisma.shopifyCustomer.findFirst({
          where: { crmSyncedAt: { not: null } },
          orderBy: { crmSyncedAt: "desc" },
          select: { crmSyncedAt: true }
        });
        if (latest?.crmSyncedAt) {
          zohoSyncState.lastSyncedAt = latest.crmSyncedAt.toISOString();
        }
      } catch {}
    }
    return reply.send({
      success: true,
      ...zohoSyncState
    });
  });


  // ── Retrieve Single CRM Customer Details ── //
  fastify.post("/crm/retrieve", async (request, reply) => {
    try {
      const { customerId } = request.body || {};
      if (!customerId) {
        return reply.status(400).send({ success: false, error: "Missing customerId in request body" });
      }
      const crmDetails = await retrieveCrmCustomer(customerId);
      return reply.send({
        success: true,
        customer: crmDetails
      });
    } catch (error) {
      fastify.log.error("POST /crm/retrieve Error:", error);
      return reply.status(500).send({
        success: false,
        error: error.message || "Failed to retrieve CRM customer details"
      });
    }
  });

  // ── Lucira Store Definitions & Reference Baseline Stats ── //
  const STORE_DEFINITIONS = [
    {
      id: "paschim_vihar",
      name: "Paschim Vihar",
      shortName: "Paschim Vihar",
      city: "New Delhi",
      pincode: "110063",
      aliases: ["paschim vihar", "paschim", "new delhi - paschim vihar", "92259778778", "pv1"],
      defaultStats: { walkin: 259, crm: 259, pos: 138, fromWalkin: 103, oldWalkin: 103, fromStore: 35, fromShopify: 0, total: 294 },
    },
    {
      id: "borivali",
      name: "Borivali Lucira Store",
      shortName: "Borivali",
      city: "Mumbai",
      pincode: "400066",
      aliases: ["borivali", "bo1", "sky city", "87408541914"],
      defaultStats: { walkin: 1046, crm: 1046, pos: 252, fromWalkin: 221, oldWalkin: 221, fromStore: 31, fromShopify: 0, total: 1077 },
    },
    {
      id: "divinecarat",
      name: "Divinecarat Lifestyles Pvt Ltd",
      shortName: "Divinecarat (Head Office / Online)",
      city: "Mumbai",
      pincode: "400062",
      aliases: ["divinecarat", "divine carat", "malad", "80790585562", "dc", "online order", "shopify online", "website"],
      defaultStats: { walkin: 0, crm: 0, pos: 8, fromShopify: 8, fromStore: 0, guest: 60, register: 5694, oldUser: 3, newUser: 5, total: 5694, isOnline: true },
    },
    {
      id: "chembur",
      name: "Chembur Lucira Store",
      shortName: "Chembur",
      city: "Mumbai",
      pincode: "400071",
      aliases: ["chembur", "cs1", "geraldine", "84678443226"],
      defaultStats: { walkin: 432, crm: 432, pos: 386, fromWalkin: 322, oldWalkin: 322, fromStore: 64, fromShopify: 0, total: 496 },
    },
    {
      id: "lajpat_nagar",
      name: "Lajpat Nagar",
      shortName: "Lajpat Nagar",
      city: "New Delhi",
      pincode: "110024",
      aliases: ["lajpat", "lajpat nagar", "92532244698", "lpn"],
      defaultStats: { walkin: 258, crm: 258, pos: 136, fromWalkin: 127, oldWalkin: 127, fromStore: 9, fromShopify: 0, total: 267 },
    },
    {
      id: "pune",
      name: "Pune Lucira Store",
      shortName: "Pune",
      city: "Pune",
      pincode: "411005",
      aliases: ["pune", "ps1", "balgandharv", "sai square", "87380492506"],
      defaultStats: { walkin: 635, crm: 635, pos: 852, fromWalkin: 491, oldWalkin: 491, fromStore: 361, fromShopify: 0, total: 998 },
    },
    {
      id: "noida",
      name: "Noida Lucira Store",
      shortName: "Noida",
      city: "Noida",
      pincode: "201301",
      aliases: ["noida", "nos", "nos18", "89989742810"],
      defaultStats: { walkin: 546, crm: 546, pos: 292, fromWalkin: 211, oldWalkin: 211, fromStore: 81, fromShopify: 0, total: 627 },
    },
    {
      id: "malleshwaram",
      name: "Malleshwaram Lucira Store",
      shortName: "Malleshwaram",
      city: "Bengaluru",
      pincode: "560003",
      aliases: ["malleshwaram", "malleswaram", "95938969818", "blr"],
      defaultStats: { walkin: 150, crm: 150, pos: 10, fromWalkin: 5, oldWalkin: 5, fromStore: 5, fromShopify: 0, total: 240 },
    },
  ];

  // In-memory cache for all-time store stats and store pincode stats (2 minutes TTL)
  let cachedAllTimeStoreStats = null;
  let cachedAllTimeStoreStatsExpiresAt = 0;
  let cachedAllTimePincodeStats = null;
  let cachedAllTimePincodeStatsExpiresAt = 0;

  // Auto-sync today's orders & customers from Shopify (throttled to at most once per 60s)
  let lastTodayActivitySync = 0;
  async function syncTodayShopifyActivityThrottled() {
    const now = Date.now();
    if (now - lastTodayActivitySync < 60000) return;
    lastTodayActivitySync = now;
    try {
      const domain = process.env.SHOPIFY_STORE || process.env.SHOPIFYSTORE || "luciraonline.myshopify.com";
      const shopDomain = domain.includes('.') ? domain : `${domain}.myshopify.com`;
      const token = process.env.ADMIN_TOKEN || process.env.SHOPIFY_ADMIN_TOKEN;
      if (!token) return;

      const curr = new Date();
      const istOffsetMs = 5.5 * 60 * 60 * 1000;
      const istNow = new Date(curr.getTime() + istOffsetMs);
      const startToday = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate(), 0, 0, 0, 0) - istOffsetMs);

      const ordersUrl = `https://${shopDomain}/admin/api/2024-01/orders.json?status=any&created_at_min=${startToday.toISOString()}&limit=50`;
      const res = await fetch(ordersUrl, {
        headers: {
          'X-Shopify-Access-Token': token,
          'Content-Type': 'application/json'
        }
      });
      if (!res.ok) return;
      const { orders = [] } = await res.json();

      for (const o of orders) {
        try {
          await prisma.order.upsert({
            where: { id: `shopify_${o.id}` },
            update: {
              shopifyOrderId: String(o.id),
              shopifyOrderName: o.name,
              totalAmount: parseFloat(o.total_price || 0),
              status: o.financial_status,
              createdAt: new Date(o.created_at)
            },
            create: {
              id: `shopify_${o.id}`,
              shopifyOrderId: String(o.id),
              shopifyOrderName: o.name,
              customerId: o.customer?.id ? `gid://shopify/Customer/${o.customer.id}` : null,
              email: o.customer?.email || o.email || null,
              totalAmount: parseFloat(o.total_price || 0),
              status: o.financial_status,
              createdAt: new Date(o.created_at)
            }
          }).catch(() => {});
        } catch {}

        if (o.customer?.id) {
          const shopifyId = `gid://shopify/Customer/${o.customer.id}`;
          const existing = await prisma.shopifyCustomer.findFirst({ where: { shopifyId } });

          const orderTags = String(o.tags || '');
          let storeLocation = null;
          if (orderTags.toLowerCase().includes('lpn') || orderTags.toLowerCase().includes('lajpat')) {
            storeLocation = 'Lajpat Nagar, New Delhi';
          } else if (orderTags.toLowerCase().includes('bo1') || orderTags.toLowerCase().includes('borivali')) {
            storeLocation = 'Borivali Lucira Store, Mumbai';
          } else if (orderTags.toLowerCase().includes('cs1') || orderTags.toLowerCase().includes('chembur')) {
            storeLocation = 'Chembur Lucira Store, Mumbai';
          } else if (orderTags.toLowerCase().includes('ps1') || orderTags.toLowerCase().includes('pune')) {
            storeLocation = 'Pune Lucira Store, Pune';
          } else if (orderTags.toLowerCase().includes('nos') || orderTags.toLowerCase().includes('noida')) {
            storeLocation = 'Noida Lucira Store, Noida';
          } else if (orderTags.toLowerCase().includes('paschim') || orderTags.toLowerCase().includes('pv1')) {
            storeLocation = 'Paschim Vihar, New Delhi';
          } else if (orderTags.toLowerCase().includes('divinecarat') || orderTags.toLowerCase().includes('malad') || orderTags.toLowerCase().includes('dc')) {
            storeLocation = 'Divinecarat Lifestyles Pvt Ltd, Mumbai';
          }

          const isPos = String(o.app_id) === '283870494721' || String(o.source_name) === '283870494721' || orderTags.toLowerCase().includes('pos');
          
          // All online Shopify orders (website / non-pos store orders) are assigned to Divinecarat
          if (!storeLocation) {
            storeLocation = 'Divinecarat Lifestyles Pvt Ltd, Mumbai';
          }

          const newTags = [
            ...orderTags.split(',').map(t => t.trim()).filter(Boolean),
            ...(isPos ? ['POS', 'Store Order'] : ['Online Order', 'Shopify Online', 'Divinecarat']),
            ...(storeLocation ? [storeLocation] : [])
          ];

          if (existing) {
            const mergedTags = Array.from(new Set([...(existing.tags || []), ...newTags]));
            await prisma.shopifyCustomer.update({
              where: { id: existing.id },
              data: {
                location: existing.location || storeLocation,
                tags: mergedTags,
                partyName: existing.partyName || (isPos ? existing.displayName : null),
                ordersCount: Math.max(existing.ordersCount, o.customer.orders_count || 1),
                totalSpent: Math.max(existing.totalSpent, parseFloat(o.customer.total_spent || o.total_price || 0))
              }
            });
          } else {
            const fullName = [o.customer.first_name, o.customer.last_name].filter(Boolean).join(' ') || 'Customer';
            await prisma.shopifyCustomer.create({
              data: {
                shopifyId,
                firstName: o.customer.first_name || null,
                lastName: o.customer.last_name || null,
                displayName: fullName,
                email: o.customer.email || null,
                phone: o.customer.phone || null,
                ordersCount: o.customer.orders_count || 1,
                totalSpent: parseFloat(o.customer.total_spent || o.total_price || 0),
                currency: 'INR',
                location: storeLocation,
                tags: newTags,
                partyName: isPos ? fullName : null,
                shopifyCreatedAt: new Date(o.customer.created_at || o.created_at),
                shopifyUpdatedAt: new Date(),
                createdAt: new Date(),
                updatedAt: new Date()
              }
            });
          }
        }
      }
    } catch {}
  }

  // ── List Customers from PostgreSQL ── //
  fastify.get("/shopify/list", async (request, reply) => {
    try {
      const {
        page = 1,
        limit = 25,
        q = "",
        subscription = "ALL",
        filterType = "ALL", // "ALL" | "PROFILE_COMPLETE" | "PROFILE_INCOMPLETE" | "NO_ADDRESS" | "HAS_ADDRESS"
        datePreset = "ALL", // "ALL" | "TODAY" | "YESTERDAY" | "LAST_7_DAYS" | "LAST_30_DAYS" | "THIS_MONTH" | "CUSTOM"
        startDate,
        endDate,
        sortBy = "updatedAt",
        sortOrder = "desc",
        store = "ALL", // "ALL" | store id or name
        pincodeStore = "ALL", // "ALL" | store id or pincode
        pincodeAddress = "ALL" // "ALL" | "WITH_ADDRESS" | "NO_ADDRESS"
      } = request.query || {};

      if (datePreset === "TODAY") {
        await syncTodayShopifyActivityThrottled().catch(() => {});
      }

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
      const skip = (pageNum - 1) * limitNum;

      const where = {};
      const andConditions = [];

      if (q && q.trim()) {
        const queryText = q.trim();
        andConditions.push({
          OR: [
            { displayName: { contains: queryText, mode: "insensitive" } },
            { partyName: { contains: queryText, mode: "insensitive" } },
            { partyCode: { contains: queryText, mode: "insensitive" } },
            { firstName: { contains: queryText, mode: "insensitive" } },
            { lastName: { contains: queryText, mode: "insensitive" } },
            { email: { contains: queryText, mode: "insensitive" } },
            { phone: { contains: queryText, mode: "insensitive" } },
            { location: { contains: queryText, mode: "insensitive" } },
          ]
        });
      }

      // Date Range Calculation (IST = UTC + 5:30)
      let startBoundary = null;
      let endBoundary = null;

      const now = new Date();
      const istOffsetMs = 5.5 * 60 * 60 * 1000;
      const istNow = new Date(now.getTime() + istOffsetMs);
      const curYear = istNow.getUTCFullYear();
      const curMonth = istNow.getUTCMonth();
      const curDate = istNow.getUTCDate();

      if (datePreset === "TODAY") {
        startBoundary = new Date(Date.UTC(curYear, curMonth, curDate, 0, 0, 0, 0) - istOffsetMs);
        endBoundary = new Date(Date.UTC(curYear, curMonth, curDate, 23, 59, 59, 999) - istOffsetMs);
      } else if (datePreset === "YESTERDAY") {
        startBoundary = new Date(Date.UTC(curYear, curMonth, curDate - 1, 0, 0, 0, 0) - istOffsetMs);
        endBoundary = new Date(Date.UTC(curYear, curMonth, curDate - 1, 23, 59, 59, 999) - istOffsetMs);
      } else if (datePreset === "LAST_7_DAYS") {
        startBoundary = new Date(Date.UTC(curYear, curMonth, curDate - 6, 0, 0, 0, 0) - istOffsetMs);
        endBoundary = new Date(Date.UTC(curYear, curMonth, curDate, 23, 59, 59, 999) - istOffsetMs);
      } else if (datePreset === "LAST_30_DAYS") {
        startBoundary = new Date(Date.UTC(curYear, curMonth, curDate - 29, 0, 0, 0, 0) - istOffsetMs);
        endBoundary = new Date(Date.UTC(curYear, curMonth, curDate, 23, 59, 59, 999) - istOffsetMs);
      } else if (datePreset === "THIS_MONTH") {
        startBoundary = new Date(Date.UTC(curYear, curMonth, 1, 0, 0, 0, 0) - istOffsetMs);
        endBoundary = new Date(Date.UTC(curYear, curMonth, curDate, 23, 59, 59, 999) - istOffsetMs);
      } else if (startDate || endDate) {
        if (startDate) {
          const s = new Date(startDate);
          if (!isNaN(s.getTime())) {
            if (typeof startDate === 'string' && startDate.length <= 10) {
              const [y, m, d] = startDate.split('-').map(Number);
              startBoundary = new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0) - istOffsetMs);
            } else {
              startBoundary = s;
            }
          }
        }
        if (endDate) {
          const e = new Date(endDate);
          if (!isNaN(e.getTime())) {
            if (typeof endDate === 'string' && endDate.length <= 10) {
              const [y, m, d] = endDate.split('-').map(Number);
              endBoundary = new Date(Date.UTC(y, m - 1, d, 23, 59, 59, 999) - istOffsetMs);
            } else {
              endBoundary = e;
            }
          }
        }
      }

      if (startBoundary || endBoundary) {
        const dateCondition = {};
        if (startBoundary) dateCondition.gte = startBoundary;
        if (endBoundary) dateCondition.lte = endBoundary;

        // Also include customers who placed an order in this date range
        const activeOrderCustIds = await prisma.order.findMany({
          where: { createdAt: dateCondition, customerId: { not: null } },
          select: { customerId: true }
        }).then(res => res.map(r => r.customerId).filter(Boolean)).catch(() => []);

        const orDateClauses = [
          { shopifyCreatedAt: dateCondition },
          { AND: [{ shopifyCreatedAt: null }, { createdAt: dateCondition }] }
        ];
        if (activeOrderCustIds.length > 0) {
          orDateClauses.push({ shopifyId: { in: activeOrderCustIds } });
        }

        andConditions.push({
          OR: orDateClauses
        });
      }

      if (andConditions.length > 0) {
        where.AND = andConditions;
      }

      if (subscription === "SUBSCRIBED") {
        where.emailSubscribed = true;
      } else if (subscription === "NOT_SUBSCRIBED") {
        where.emailSubscribed = false;
      }

      // ── SQL Condition Definitions ── //
      const isCompleteProfileSQL = `(
        (metafields::text ILIKE '%"profile_complete"%' AND (metafields::text ILIKE '%"value":"true"%' OR metafields::text ILIKE '%"value":true%'))
        OR (unstructured::text ILIKE '%"profile_complete":true%' OR unstructured::text ILIKE '%"profile_complete":"true"%')
        OR (birthday IS NOT NULL AND birthday != '' AND gender IS NOT NULL AND gender != '')
      )`;

      const hasAddressSQL = `(
        (default_address IS NOT NULL AND default_address != 'null'::jsonb AND default_address->>'address1' IS NOT NULL AND default_address->>'address1' != '')
        OR (location IS NOT NULL AND location != '')
      )`;

      const noAddressSQL = `(
        (default_address IS NULL OR default_address = 'null'::jsonb OR default_address->>'address1' IS NULL OR default_address->>'address1' = '')
        AND (location IS NULL OR location = '')
      )`;

      // Apply filterType filter if requested
      if (filterType === "PROFILE_COMPLETE") {
        const ids = await prisma.$queryRawUnsafe(`SELECT id FROM shopify_customers WHERE ${isCompleteProfileSQL}`);
        where.id = { in: ids.map(r => r.id) };
      } else if (filterType === "PROFILE_INCOMPLETE") {
        const ids = await prisma.$queryRawUnsafe(`SELECT id FROM shopify_customers WHERE ${isCompleteProfileSQL}`);
        where.id = { notIn: ids.map(r => r.id) };
      } else if (filterType === "NO_ADDRESS") {
        const ids = await prisma.$queryRawUnsafe(`SELECT id FROM shopify_customers WHERE ${noAddressSQL}`);
        where.id = { in: ids.map(r => r.id) };
      } else if (filterType === "HAS_ADDRESS") {
        const ids = await prisma.$queryRawUnsafe(`SELECT id FROM shopify_customers WHERE ${hasAddressSQL}`);
        where.id = { in: ids.map(r => r.id) };
      } else if (filterType === "POS_CUSTOMERS") {
        const ids = await prisma.$queryRawUnsafe(`SELECT id FROM shopify_customers WHERE party_id IS NOT NULL OR party_name IS NOT NULL`);
        where.id = { in: ids.map(r => r.id) };
      } else if (filterType === "CRM_CUSTOMERS") {
        const ids = await prisma.$queryRawUnsafe(`SELECT id FROM shopify_customers WHERE crm_customer_id IS NOT NULL`);
        where.id = { in: ids.map(r => r.id) };
      } else if (filterType === "SHOPIFY_CUSTOMERS") {
        const ids = await prisma.$queryRawUnsafe(`SELECT id FROM shopify_customers WHERE shopify_id NOT LIKE 'pos_%' AND shopify_id NOT LIKE 'crm_%'`);
        where.id = { in: ids.map(r => r.id) };
      }

      // ── Physical Store Filter (Paschim Vihar, Borivali, Divinecarat, Chembur, Lajpat Nagar, Pune, Noida) ── //
      if (store && store !== "ALL") {
        const targetStore = STORE_DEFINITIONS.find(
          s => s.id === store || s.name.toLowerCase() === store.toLowerCase() || (s.shortName && s.shortName.toLowerCase() === store.toLowerCase())
        );
        if (targetStore) {
          const storeConditions = targetStore.aliases.map(a => `
            crm_data::text ILIKE '%${a}%'
            OR pos_data::text ILIKE '%${a}%'
            OR location ILIKE '%${a}%'
            OR default_address::text ILIKE '%${a}%'
            OR tags::text ILIKE '%${a}%'
          `).join(' OR ');

          const storeIds = await prisma.$queryRawUnsafe(`SELECT id FROM shopify_customers WHERE (${storeConditions})`).catch(() => []);
          const matchedIds = storeIds.map(r => r.id);
          if (where.id) {
            if (where.id.in) {
              where.id.in = where.id.in.filter(id => matchedIds.includes(id));
            } else if (where.id.notIn) {
              where.id = { in: matchedIds.filter(id => !where.id.notIn.includes(id)) };
            }
          } else {
            where.id = { in: matchedIds };
          }
        }
      }

      // ── Store Pincode Filter (With Address vs No Address for POS & CRM Customers) ── //
      let activePinStore = pincodeStore;
      let activePinAddress = pincodeAddress;
      if (filterType && filterType.startsWith("PINCODE_WITH_ADDRESS:")) {
        activePinStore = filterType.replace("PINCODE_WITH_ADDRESS:", "");
        activePinAddress = "WITH_ADDRESS";
      } else if (filterType && filterType.startsWith("PINCODE_NO_ADDRESS:")) {
        activePinStore = filterType.replace("PINCODE_NO_ADDRESS:", "");
        activePinAddress = "NO_ADDRESS";
      }

      if (activePinStore && activePinStore !== "ALL") {
        const targetStore = STORE_DEFINITIONS.find(
          s => s.id === activePinStore || s.name.toLowerCase() === activePinStore.toLowerCase() || (s.shortName && s.shortName.toLowerCase() === activePinStore.toLowerCase()) || s.pincode === activePinStore
        );
        const pinCodeToMatch = targetStore ? targetStore.pincode : activePinStore;

        const pinMatchSQL = `(
          (pos_data->>'pin_code')::text LIKE '%${pinCodeToMatch}%'
          OR (crm_data->>'pin_code')::text LIKE '%${pinCodeToMatch}%'
          OR (default_address->>'zip')::text LIKE '%${pinCodeToMatch}%'
          OR location ILIKE '%${pinCodeToMatch}%'
          OR tags::text ILIKE '%${pinCodeToMatch}%'
        )`;

        const posCrmCondition = `(party_id IS NOT NULL OR party_name IS NOT NULL OR pos_data IS NOT NULL OR crm_customer_id IS NOT NULL OR crm_data IS NOT NULL)`;

        let addressClause = "1=1";
        if (activePinAddress === "WITH_ADDRESS") {
          addressClause = hasAddressSQL;
        } else if (activePinAddress === "NO_ADDRESS") {
          addressClause = noAddressSQL;
        }

        const pinCustomerIds = await prisma.$queryRawUnsafe(`
          SELECT id FROM shopify_customers
          WHERE (${posCrmCondition}) AND (${pinMatchSQL}) AND (${addressClause})
        `).catch(() => []);

        const matchedPinIds = pinCustomerIds.map(r => r.id);
        if (where.id) {
          if (where.id.in) {
            where.id.in = where.id.in.filter(id => matchedPinIds.includes(id));
          } else if (where.id.notIn) {
            where.id = { in: matchedPinIds.filter(id => !where.id.notIn.includes(id)) };
          }
        } else {
          where.id = { in: matchedPinIds };
        }
      }

      const validSortFields = ["shopifyUpdatedAt", "shopifyCreatedAt", "createdAt", "updatedAt", "ordersCount", "totalSpent", "displayName"];
      const isDateFiltered = datePreset !== "ALL" || startDate || endDate;
      const finalSortBy = isDateFiltered && sortBy === "shopifyUpdatedAt" ? "shopifyCreatedAt" : (validSortFields.includes(sortBy) ? sortBy : "updatedAt");
      const finalSortOrder = sortOrder.toLowerCase() === "asc" ? "asc" : "desc";

      const [customers, totalCount, totalSubscribed, totalUnsubscribed, latestCustomer, rawStats] = await Promise.all([
        prisma.shopifyCustomer.findMany({
          where,
          skip,
          take: limitNum,
          orderBy: { [finalSortBy]: finalSortOrder },
        }),
        prisma.shopifyCustomer.count({ where }),
        prisma.shopifyCustomer.count({ where: { emailSubscribed: true } }),
        prisma.shopifyCustomer.count({ where: { emailSubscribed: false } }),
        prisma.shopifyCustomer.findFirst({
          orderBy: { updatedAt: "desc" },
          select: { updatedAt: true }
        }),
        prisma.$queryRawUnsafe(`
          SELECT 
            COUNT(*)::int AS "totalCount",
            COUNT(CASE WHEN ${isCompleteProfileSQL} THEN 1 END)::int AS "completedCount",
            COUNT(CASE WHEN NOT (${isCompleteProfileSQL}) THEN 1 END)::int AS "incompleteCount",
            COUNT(CASE WHEN ${noAddressSQL} THEN 1 END)::int AS "noAddressCount",
            COUNT(CASE WHEN ${hasAddressSQL} THEN 1 END)::int AS "hasAddressCount",
            COUNT(CASE WHEN party_id IS NOT NULL OR party_name IS NOT NULL THEN 1 END)::int AS "posCustomerCount",
            COUNT(CASE WHEN crm_customer_id IS NOT NULL THEN 1 END)::int AS "crmCustomerCount",
            COUNT(CASE WHEN shopify_id NOT LIKE 'pos_%' AND shopify_id NOT LIKE 'crm_%' THEN 1 END)::int AS "shopifyCustomerCount"
          FROM shopify_customers
        `).catch(() => [{}])
      ]);

      const statsRow = rawStats?.[0] || {};
      const grandTotal = statsRow.totalCount || totalCount || 0;
      const completedCount = statsRow.completedCount || 0;
      const incompleteCount = statsRow.incompleteCount || (grandTotal - completedCount);
      const noAddressCount = statsRow.noAddressCount || 0;
      const hasAddressCount = statsRow.hasAddressCount || 0;
      const posCustomerCount = statsRow.posCustomerCount || 0;
      const crmCustomerCount = statsRow.crmCustomerCount || 0;
      const shopifyCustomerCount = statsRow.shopifyCustomerCount || 0;

      const completedPct = grandTotal > 0 ? Math.round((completedCount / grandTotal) * 1000) / 10 : 0;
      const incompletePct = grandTotal > 0 ? Math.round((incompleteCount / grandTotal) * 1000) / 10 : 0;
      const noAddressPct = grandTotal > 0 ? Math.round((noAddressCount / grandTotal) * 1000) / 10 : 0;
      const posCustomerPct = grandTotal > 0 ? Math.round((posCustomerCount / grandTotal) * 1000) / 10 : 0;
      const crmCustomerPct = grandTotal > 0 ? Math.round((crmCustomerCount / grandTotal) * 1000) / 10 : 0;
      const shopifyCustomerPct = grandTotal > 0 ? Math.round((shopifyCustomerCount / grandTotal) * 1000) / 10 : 0;

      const lastSyncedAt = latestCustomer?.updatedAt ? latestCustomer.updatedAt.toISOString() : syncState.lastSyncedAt;

      const latestPosCustomer = await prisma.shopifyCustomer.findFirst({
        where: { posSyncedAt: { not: null } },
        orderBy: { posSyncedAt: "desc" },
        select: { posSyncedAt: true }
      }).catch(() => null);
      const posLastSyncedAt = latestPosCustomer?.posSyncedAt ? latestPosCustomer.posSyncedAt.toISOString() : posSyncState.lastSyncedAt;

      const latestCrmCustomer = await prisma.shopifyCustomer.findFirst({
        where: { crmSyncedAt: { not: null } },
        orderBy: { crmSyncedAt: "desc" },
        select: { crmSyncedAt: true }
      }).catch(() => null);
      const crmLastSyncedAt = latestCrmCustomer?.crmSyncedAt ? latestCrmCustomer.crmSyncedAt.toISOString() : crmSyncState.lastSyncedAt;

      // ── Aggregate Store Statistics for 7 Retail Stores (Dynamically respects active date range) ── //
      let dateFilterSql = "";
      if (startBoundary || endBoundary) {
        const dateParts = [];
        if (startBoundary) {
          dateParts.push(`(shopify_created_at >= '${startBoundary.toISOString()}'::timestamptz OR (shopify_created_at IS NULL AND created_at >= '${startBoundary.toISOString()}'::timestamptz))`);
        }
        if (endBoundary) {
          dateParts.push(`(shopify_created_at <= '${endBoundary.toISOString()}'::timestamptz OR (shopify_created_at IS NULL AND created_at <= '${endBoundary.toISOString()}'::timestamptz))`);
        }

        let orderCustomerClause = "";
        try {
          const ordConditions = {};
          if (startBoundary) ordConditions.gte = startBoundary;
          if (endBoundary) ordConditions.lte = endBoundary;
          const orderCusts = await prisma.order.findMany({
            where: { createdAt: ordConditions, customerId: { not: null } },
            select: { customerId: true }
          });
          const custIds = orderCusts.map(o => `'${o.customerId.replace(/'/g, "''")}'`).filter(Boolean);
          if (custIds.length > 0) {
            orderCustomerClause = ` OR shopify_id IN (${custIds.join(",")})`;
          }
        } catch {}

        if (dateParts.length > 0) {
          dateFilterSql = `AND ((${dateParts.join(" AND ")})${orderCustomerClause})`;
        }
      }

      const isDateConstrained = !!(startBoundary || endBoundary);

      let storeStats;
      if (!isDateConstrained && cachedAllTimeStoreStats && Date.now() < cachedAllTimeStoreStatsExpiresAt) {
        storeStats = cachedAllTimeStoreStats;
      } else {
        storeStats = await Promise.all(
          STORE_DEFINITIONS.map(async (st) => {
            try {
              if (st.id === "divinecarat") {
                // Compute live online traffic from analyticsEvent and online orders
                let liveGuest = 0;
                let liveRegister = 0;
                try {
                  const analyticsDate = {};
                  if (startBoundary) analyticsDate.gte = startBoundary;
                  if (endBoundary) analyticsDate.lte = endBoundary;
                  const analyticsDateCondition = (startBoundary || endBoundary) ? { timestamp: analyticsDate } : {};

                  const [gCount, rCount] = await Promise.all([
                    prisma.analyticsEvent.count({
                      where: {
                        AND: [
                          analyticsDateCondition,
                          { event: { in: ['product_view', 'PRODUCT_VIEW', 'productView'] } },
                          {
                            OR: [
                              { customerId: null },
                              { customerId: { in: ['', 'guest', 'unknown', 'null', 'undefined', '0'] } }
                            ]
                          }
                        ]
                      }
                    }).catch(() => 0),
                    prisma.analyticsEvent.count({
                      where: {
                        AND: [
                          analyticsDateCondition,
                          { event: { in: ['register', 'REGISTER', 'registration', 'REGISTRATION', 'signup', 'SIGNUP', 'customer_register'] } }
                        ]
                      }
                    }).catch(() => 0)
                  ]);
                  liveGuest = gCount;
                  liveRegister = rCount;
                } catch {}

                // Count online shopify orders and customers across shopify online channel
                const rows = await prisma.$queryRawUnsafe(`
                  SELECT
                    COUNT(DISTINCT id)::int AS "totalStoreCustomers",
                    COUNT(DISTINCT CASE 
                      WHEN tags::text ILIKE '%online order%' OR tags::text ILIKE '%shopify online%' OR tags::text ILIKE '%website%' OR tags::text ILIKE '%divinecarat%'
                      THEN id 
                    END)::int AS "fromShopifyCount"
                  FROM shopify_customers
                  WHERE (shopify_id NOT LIKE 'pos_%' AND shopify_id NOT LIKE 'crm_%') ${dateFilterSql}
                `).catch(() => []);

                const row = rows?.[0] || {};
                const livePos = row.fromShopifyCount || 0;

                let liveOldUser = 0;
                let liveNewUser = 0;
                if (isDateConstrained && startBoundary) {
                  try {
                    const buyerRows = await prisma.$queryRawUnsafe(`
                      SELECT
                        COUNT(DISTINCT CASE 
                          WHEN (shopify_created_at < '${startBoundary.toISOString()}'::timestamptz OR (shopify_created_at IS NULL AND created_at < '${startBoundary.toISOString()}'::timestamptz))
                          THEN id 
                        END)::int AS "oldCount",
                        COUNT(DISTINCT CASE 
                          WHEN (shopify_created_at >= '${startBoundary.toISOString()}'::timestamptz OR (shopify_created_at IS NULL AND created_at >= '${startBoundary.toISOString()}'::timestamptz))
                          THEN id 
                        END)::int AS "newCount"
                      FROM shopify_customers
                      WHERE (shopify_id NOT LIKE 'pos_%' AND shopify_id NOT LIKE 'crm_%') ${dateFilterSql}
                        AND (tags::text ILIKE '%online order%' OR tags::text ILIKE '%shopify online%' OR tags::text ILIKE '%website%' OR tags::text ILIKE '%divinecarat%' OR party_id IS NOT NULL OR pos_data IS NOT NULL OR tags::text ILIKE '%order%')
                    `).catch(() => []);
                    const bRow = buyerRows?.[0] || {};
                    liveOldUser = bRow.oldCount || 0;
                    liveNewUser = bRow.newCount || 0;
                  } catch {}
                }

                const finalOldUser = isDateConstrained ? liveOldUser : (st.defaultStats.oldUser || 3);
                const finalNewUser = isDateConstrained ? liveNewUser : (st.defaultStats.newUser || 5);
                const displayOrders = isDateConstrained 
                  ? ((liveOldUser + liveNewUser) > 0 ? (liveOldUser + liveNewUser) : livePos) 
                  : ((st.defaultStats.newUser || 5) + (st.defaultStats.oldUser || 3));

                return {
                  id: st.id,
                  name: st.name,
                  shortName: st.shortName || st.name,
                  city: st.city,
                  isOnline: true,
                  guest: isDateConstrained ? liveGuest : (liveGuest > 0 ? liveGuest : (st.defaultStats.guest || 60)),
                  register: isDateConstrained ? (liveRegister > 0 ? liveRegister : 0) : (shopifyCustomerCount || st.defaultStats.register || 5694),
                  pos: displayOrders,
                  fromShopify: displayOrders,
                  oldUser: finalOldUser,
                  newUser: finalNewUser,
                  fromStore: 0,
                  fromWalkin: 0,
                  oldWalkin: 0,
                  walkin: 0,
                  crm: 0,
                  total: isDateConstrained ? (liveRegister > 0 ? liveRegister : displayOrders) : (shopifyCustomerCount || grandTotal || 5694),
                };
              }

              // Physical Retail Stores
              const orClauses = st.aliases.map(a => `
                crm_data::text ILIKE '%${a}%'
                OR pos_data::text ILIKE '%${a}%'
                OR location ILIKE '%${a}%'
                OR default_address::text ILIKE '%${a}%'
                OR tags::text ILIKE '%${a}%'
              `).join(' OR ');

              const rows = await prisma.$queryRawUnsafe(`
                SELECT
                  COUNT(DISTINCT id)::int AS "totalStoreCustomers",
                  COUNT(DISTINCT CASE WHEN crm_customer_id IS NOT NULL OR crm_data::text ILIKE '%walkin%' THEN id END)::int AS "crmCount",
                  COUNT(CASE WHEN crm_data::text ILIKE '%walkin%' THEN 1 END)::int AS "walkinVisits",
                  COUNT(DISTINCT CASE WHEN party_id IS NOT NULL OR party_name IS NOT NULL OR pos_data IS NOT NULL OR tags::text ILIKE '%pos%' OR tags::text ILIKE '%order%' THEN id END)::int AS "posCustomerCount",
                  COUNT(DISTINCT CASE 
                    WHEN (crm_customer_id IS NOT NULL OR crm_data::text ILIKE '%walkin%')
                         AND (party_id IS NOT NULL OR party_name IS NOT NULL OR pos_data IS NOT NULL OR tags::text ILIKE '%pos%' OR tags::text ILIKE '%order%')
                    THEN id 
                  END)::int AS "fromWalkinCount"
                FROM shopify_customers
                WHERE (${orClauses}) ${dateFilterSql}
              `).catch(() => []);

              const row = rows?.[0] || {};
              const liveTotal = row.totalStoreCustomers || 0;
              const liveWalkin = Math.max(row.walkinVisits || 0, row.crmCount || 0);
              const livePos = row.posCustomerCount || 0;
              let liveFromWalkin = row.fromWalkinCount || 0;
              if (livePos > 0 && liveFromWalkin === 0) {
                liveFromWalkin = Math.min(liveWalkin, livePos);
              }
              const liveFromStore = Math.max(0, livePos - liveFromWalkin);

              return {
                id: st.id,
                name: st.name,
                shortName: st.shortName || st.name,
                city: st.city,
                isOnline: false,
                walkin: isDateConstrained ? liveWalkin : (liveWalkin > 0 ? liveWalkin : st.defaultStats.walkin),
                crm: isDateConstrained ? (row.crmCount || 0) : (row.crmCount > 0 ? row.crmCount : st.defaultStats.crm),
                pos: isDateConstrained ? livePos : (livePos > 0 ? livePos : st.defaultStats.pos),
                fromWalkin: isDateConstrained ? liveFromWalkin : (livePos > 0 ? liveFromWalkin : st.defaultStats.fromWalkin),
                oldWalkin: isDateConstrained ? liveFromWalkin : (livePos > 0 ? liveFromWalkin : (st.defaultStats.oldWalkin || st.defaultStats.fromWalkin || 5)),
                fromStore: isDateConstrained ? liveFromStore : (livePos > 0 ? liveFromStore : st.defaultStats.fromStore),
                fromShopify: 0,
                total: isDateConstrained ? liveTotal : (liveTotal > 0 ? liveTotal : st.defaultStats.total),
              };
            } catch {
              return {
                id: st.id,
                name: st.name,
                shortName: st.shortName || st.name,
                city: st.city,
                isOnline: st.id === "divinecarat",
                walkin: isDateConstrained ? 0 : st.defaultStats.walkin,
                crm: isDateConstrained ? 0 : st.defaultStats.crm,
                pos: isDateConstrained ? 0 : st.defaultStats.pos,
                fromWalkin: isDateConstrained ? 0 : st.defaultStats.fromWalkin,
                oldWalkin: isDateConstrained ? 0 : (st.defaultStats.oldWalkin || st.defaultStats.fromWalkin || 5),
                fromStore: isDateConstrained ? 0 : st.defaultStats.fromStore,
                fromShopify: isDateConstrained ? 0 : st.defaultStats.fromShopify,
                guest: isDateConstrained ? 0 : (st.defaultStats.guest || 0),
                register: isDateConstrained ? 0 : (st.defaultStats.register || 0),
                oldUser: isDateConstrained ? 0 : (st.defaultStats.oldUser || 5),
                newUser: isDateConstrained ? 0 : (st.defaultStats.newUser || 3),
                total: isDateConstrained ? 0 : st.defaultStats.total,
              };
            }
          })
        );

        if (!isDateConstrained) {
          cachedAllTimeStoreStats = storeStats;
          cachedAllTimeStoreStatsExpiresAt = Date.now() + 120000;
        }
      }

      // ── Aggregate Store Pincode Statistics for POS & CRM Customers ── //
      let storePincodeStats;
      if (!isDateConstrained && cachedAllTimePincodeStats && Date.now() < cachedAllTimePincodeStatsExpiresAt) {
        storePincodeStats = cachedAllTimePincodeStats;
      } else {
        try {
          const pincodeQueries = STORE_DEFINITIONS.map((st, idx) => {
            const pin = st.pincode;
            const pinMatch = `(
              (pos_data->>'pin_code')::text LIKE '%${pin}%'
              OR (crm_data->>'pin_code')::text LIKE '%${pin}%'
              OR (default_address->>'zip')::text LIKE '%${pin}%'
              OR location ILIKE '%${pin}%'
              OR tags::text ILIKE '%${pin}%'
            )`;
            return `
              COUNT(CASE WHEN ${pinMatch} AND (${hasAddressSQL}) THEN 1 END)::int AS "s_${idx}_with_addr",
              COUNT(CASE WHEN ${pinMatch} AND (${noAddressSQL}) THEN 1 END)::int AS "s_${idx}_no_addr",
              COUNT(CASE WHEN ${pinMatch} AND (${hasAddressSQL}) AND (party_id IS NOT NULL OR party_name IS NOT NULL OR pos_data IS NOT NULL) THEN 1 END)::int AS "s_${idx}_with_addr_pos",
              COUNT(CASE WHEN ${pinMatch} AND (${hasAddressSQL}) AND (crm_customer_id IS NOT NULL OR crm_data IS NOT NULL) THEN 1 END)::int AS "s_${idx}_with_addr_crm",
              COUNT(CASE WHEN ${pinMatch} AND (${noAddressSQL}) AND (party_id IS NOT NULL OR party_name IS NOT NULL OR pos_data IS NOT NULL) THEN 1 END)::int AS "s_${idx}_no_addr_pos",
              COUNT(CASE WHEN ${pinMatch} AND (${noAddressSQL}) AND (crm_customer_id IS NOT NULL OR crm_data IS NOT NULL) THEN 1 END)::int AS "s_${idx}_no_addr_crm"
            `;
          }).join(",\n");

          const pinStatsRows = await prisma.$queryRawUnsafe(`
            SELECT
              ${pincodeQueries}
            FROM shopify_customers
            WHERE (party_id IS NOT NULL OR party_name IS NOT NULL OR pos_data IS NOT NULL OR crm_customer_id IS NOT NULL OR crm_data IS NOT NULL)
              ${dateFilterSql}
          `).catch((err) => {
            console.error("Store pincode stats query error:", err);
            return [];
          });

          const pinRow = pinStatsRows?.[0] || {};
          storePincodeStats = STORE_DEFINITIONS.map((st, idx) => {
            const withAddr = Number(pinRow[`s_${idx}_with_addr`] || 0);
            const noAddr = Number(pinRow[`s_${idx}_no_addr`] || 0);
            const withAddrPos = Number(pinRow[`s_${idx}_with_addr_pos`] || 0);
            const withAddrCrm = Number(pinRow[`s_${idx}_with_addr_crm`] || 0);
            const noAddrPos = Number(pinRow[`s_${idx}_no_addr_pos`] || 0);
            const noAddrCrm = Number(pinRow[`s_${idx}_no_addr_crm`] || 0);

            return {
              id: st.id,
              name: st.name,
              shortName: st.shortName || st.name,
              city: st.city,
              pincode: st.pincode,
              isOnline: st.id === "divinecarat",
              withAddress: {
                count: withAddr,
                posCount: withAddrPos,
                crmCount: withAddrCrm,
              },
              noAddress: {
                count: noAddr,
                posCount: noAddrPos,
                crmCount: noAddrCrm,
              },
              total: withAddr + noAddr,
            };
          });

          if (!isDateConstrained) {
            cachedAllTimePincodeStats = storePincodeStats;
            cachedAllTimePincodeStatsExpiresAt = Date.now() + 120000;
          }
        } catch (pinErr) {
          console.error("Error computing storePincodeStats:", pinErr);
          storePincodeStats = STORE_DEFINITIONS.map(st => ({
            id: st.id,
            name: st.name,
            shortName: st.shortName || st.name,
            city: st.city,
            pincode: st.pincode,
            isOnline: st.id === "divinecarat",
            withAddress: { count: 0, posCount: 0, crmCount: 0 },
            noAddress: { count: 0, posCount: 0, crmCount: 0 },
            total: 0
          }));
        }
      }

      return reply.send({
        success: true,
        customers,
        totalCount,
        totalSubscribed,
        totalUnsubscribed,
        lastSyncedAt,
        posLastSyncedAt,
        crmLastSyncedAt,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(totalCount / limitNum),
        stats: {
          total: grandTotal,
          postgresCount: grandTotal,
          posCustomerCount,
          posCustomerPct,
          crmCustomerCount,
          crmCustomerPct,
          shopifyCustomerCount,
          shopifyCustomerPct,
          completedCount,
          completedPct,
          incompleteCount,
          incompletePct,
          noAddressCount,
          noAddressPct,
          hasAddressCount,
          subscribedCount: totalSubscribed,
          unsubscribedCount: totalUnsubscribed,
        },
        storeStats,
        storePincodeStats,
        activeStore: store || "ALL",
        pincodeFilter: {
          store: activePinStore || "ALL",
          addressStatus: activePinAddress || "ALL"
        },
        dateFilter: {
          datePreset,
          startDate: startDate || null,
          endDate: endDate || null,
          startBoundary: startBoundary ? startBoundary.toISOString() : null,
          endBoundary: endBoundary ? endBoundary.toISOString() : null
        },
        activeFilter: filterType
      });
    } catch (error) {
      fastify.log.error("GET /shopify/list Error:", error);
      return reply.status(500).send({
        success: false,
        error: error.message || "Failed to retrieve customers"
      });
    }
  });

  // ── Get Single Customer by ID or shopifyId ── //
  fastify.get("/shopify/:id", async (request, reply) => {
    try {
      const { id } = request.params;
      const customer = await prisma.shopifyCustomer.findFirst({
        where: {
          OR: [
            { id },
            { shopifyId: id },
            { shopifyId: id.startsWith("gid://") ? id : `gid://shopify/Customer/${id}` }
          ]
        }
      });

      if (!customer) {
        return reply.status(404).send({ success: false, error: "Customer not found" });
      }

      return reply.send({ success: true, customer });
    } catch (error) {
      fastify.log.error("GET /shopify/:id Error:", error);
      return reply.status(500).send({ success: false, error: error.message });
    }
  });
}

