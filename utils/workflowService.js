import { prisma } from './prisma.js';
import { ensureWorkflowOrdersTable } from './workflowDb.js';

export function resolveChannel(rawChannel, custName) {
  const ch = (rawChannel || "").toString().trim().toLowerCase();
  const name = (custName || "").toString().toUpperCase();

  if (name.includes("AMAZON SELLER SERVICES PRIVATE LIMITED") || name.includes("AMAZON SELLER SERVICES") || name.includes("AMAZON")) {
    return "Amazon";
  }
  if (ch === "283870494721" || ch.includes("ornaverse") || ch === "erp" || ch === "store") {
    return "store";
  }
  return "shopify Admin API";
}

export async function upsertWorkflowOrderInPostgres(body, erpStatus = "pending", errorDetails = null) {
  if (!body || !body.id) return null;
  await ensureWorkflowOrdersTable();

  const orderId = BigInt(body.id);
  const orderNumber = body.order_number ? `#${body.order_number}` : (body.name || `#${body.id}`);

  // Customer snapshot
  const customer = {
    name: `${body.customer?.first_name || ""} ${body.customer?.last_name || ""}`.trim() || body.shipping_address?.name || "Customer",
    firstName: body.customer?.first_name || body.shipping_address?.first_name || "",
    lastName: body.customer?.last_name || body.shipping_address?.last_name || "",
    email: body.email || body.customer?.email || "",
    phone: body.phone || body.shipping_address?.phone || body.customer?.phone || "",
    address: `${body.shipping_address?.address1 || ""} ${body.shipping_address?.address2 || ""}`.trim(),
    city: body.shipping_address?.city || "",
    state: body.shipping_address?.province || "",
    pincode: body.shipping_address?.zip || ""
  };

  const channel = resolveChannel(body.source_name || body.app_id || "", customer.name);

  const items = await Promise.all((body.line_items || []).map(async (item) => {
    // Extract Order Status from item.properties
    const statusProp = (item.properties || []).find(p =>
      /order\s*status/i.test(p?.name || "") ||
      /fulfillment\s*type/i.test(p?.name || "")
    );
    let orderStatus = "MTO";
    if (statusProp && statusProp.value) {
      orderStatus = String(statusProp.value).toUpperCase().includes("RTS") ? "RTS" : "MTO";
    } else if (String(item.sku || "").toUpperCase().includes("RTS") || String(item.sku || "").toUpperCase().startsWith("LJ-GC")) {
      orderStatus = "RTS";
    }

    // Resolve Image URL from variants table in PostgreSQL if not present
    let imageUrl = item.image?.src || item.image || "";
    if (!imageUrl && item.sku) {
      try {
        const vRow = await prisma.$queryRawUnsafe(
          'SELECT image FROM variants WHERE sku = $1 AND image IS NOT NULL AND image != \'\' LIMIT 1;',
          item.sku
        );
        if (vRow && vRow[0]?.image) {
          imageUrl = vRow[0].image;
        } else if (String(item.sku).toUpperCase().startsWith('LJ-GC')) {
          const coinRow = await prisma.$queryRawUnsafe(
            "SELECT image FROM variants WHERE (sku ILIKE 'LJ-GC%' OR title ILIKE '%coin%') AND image IS NOT NULL AND image != '' LIMIT 1;"
          );
          if (coinRow && coinRow[0]?.image) {
            imageUrl = coinRow[0].image;
          }
        }
      } catch (imgErr) {
        // fallback
      }
    }

    return {
      title: item.title || "",
      sku: item.sku || "",
      quantity: Number(item.quantity) || 1,
      price: parseFloat(item.price) || 0,
      imageUrl,
      variantTitle: item.variant_title || "",
      vendor: item.vendor || "",
      orderStatus,
      properties: item.properties || []
    };
  }));

  const genuineItems = items.filter(it => {
    const sku = String(it.sku || "").toUpperCase();
    return !sku.startsWith("LJ-INS") && !sku.startsWith("INS-") && sku !== "LJ-GC100-995YGPG";
  });
  const overallOrderStatus = genuineItems.length > 0
    ? (genuineItems.some(it => it.orderStatus === "MTO") ? "MTO" : "RTS")
    : (items.some(it => String(it.sku || "").toUpperCase().startsWith("LJ-GC")) ? "RTS" : "MTO");

  const totalPr = parseFloat(body.total_price || 0);
  const rawOutstanding = (body.total_outstanding !== undefined && body.total_outstanding !== null && body.total_outstanding !== "")
    ? parseFloat(body.total_outstanding)
    : null;
  const isPaidStatus = body.financial_status === "paid";
  const isPartiallyPaidStatus = body.financial_status === "partially_paid";

  let totalOut = 0;
  let paidAmt = 0;

  if (rawOutstanding !== null) {
    totalOut = Math.max(0, rawOutstanding);
    paidAmt = Math.max(0, totalPr - totalOut);
  } else if (isPaidStatus) {
    totalOut = 0;
    paidAmt = totalPr;
  } else if (isPartiallyPaidStatus) {
    const txPaid = Array.isArray(body.transactions) 
      ? body.transactions.filter(t => t.status === "success" && (t.kind === "sale" || t.kind === "capture")).reduce((acc, t) => acc + parseFloat(t.amount || 0), 0)
      : 0;
    paidAmt = txPaid > 0 ? txPaid : 0;
    totalOut = Math.max(0, totalPr - paidAmt);
  } else {
    totalOut = totalPr;
    paidAmt = 0;
  }

  const paymentMode = isPartiallyPaidStatus
    ? "Partially Paid"
    : (isPaidStatus ? "Prepaid" : "COD");

  const financials = {
    financialStatus: body.financial_status || (isPaidStatus ? "paid" : "pending"),
    originalOrderDate: body.created_at || new Date().toISOString(),
    originalOrderAmount: totalPr,
    subtotalPrice: parseFloat(body.total_line_items_price || body.subtotal_price || totalPr),
    totalDiscounts: parseFloat(body.total_discounts || 0),
    discountCodes: (body.discount_codes || []).map(dc => ({
      code: dc.code || "Discount",
      amount: parseFloat(dc.amount || 0)
    })),
    totalPrice: totalPr,
    paidAmount: paidAmt,
    totalOutstanding: totalOut,
    totalItemsCount: (body.line_items || []).reduce((sum, item) => sum + (Number(item.quantity) || 1), 0)
  };

  const isNameIssue = /user|customer/i.test(customer.name) || /user|customer/i.test(customer.firstName) || /user|customer/i.test(customer.lastName);

  const initialSalesReview = {
    errorReason: isNameIssue ? "Customer name contains 'user' or 'customer'. Name verification required." : "",
    assignedAgent: "Sales Team",
    customerContacted: false,
    isNameIssue: isNameIssue,
    orderStatus: overallOrderStatus,
    resolutionNotes: "",
    resolvedBy: null,
    resolvedAt: null
  };

  const initialLog = [{
    step: "sales_review",
    action: "Shopify Order Webhook -> Ingested into Workflow",
    performedBy: "Shopify Webhook",
    role: "System",
    timestamp: new Date().toISOString(),
    notes: `Order ${orderNumber} ingested via webhook into PostgreSQL workflow.`
  }];

  const existingRows = await prisma.$queryRaw`
    SELECT id, current_step, status, sales_review, logs FROM workflow_orders WHERE order_id = ${orderId} LIMIT 1;
  `;
  const existing = Array.isArray(existingRows) && existingRows.length > 0 ? existingRows[0] : null;

  if (existing) {
    const salesReview = { 
      ...(existing.sales_review || {}), 
      ...(isNameIssue ? { isNameIssue: true } : {}),
      orderStatus: overallOrderStatus
    };

    await prisma.$executeRaw`
      UPDATE workflow_orders
      SET
        order_number = ${orderNumber},
        channel = ${channel},
        source_name = ${body.source_name || ''},
        total_amount = ${totalPr},
        payment_mode = ${paymentMode},
        customer = ${JSON.stringify(customer)}::jsonb,
        shipping_address = ${JSON.stringify(body.shipping_address || {})}::jsonb,
        billing_address = ${JSON.stringify(body.billing_address || {})}::jsonb,
        items = ${JSON.stringify(items)}::jsonb,
        financials = ${JSON.stringify(financials)}::jsonb,
        sales_review = ${JSON.stringify(salesReview)}::jsonb,
        raw_payload = ${JSON.stringify(body)}::jsonb,
        updated_at = NOW()
      WHERE order_id = ${orderId};
    `;
    return { orderId: String(body.id), orderNumber, action: "updated" };
  } else {
    await prisma.$executeRaw`
      INSERT INTO workflow_orders (
        order_id, order_number, channel, source_name, current_step, status, priority,
        total_amount, payment_mode, customer, shipping_address, billing_address,
        items, financials, sales_review, logs, raw_payload, created_at, updated_at
      ) VALUES (
        ${orderId}, ${orderNumber}, ${channel}, ${body.source_name || ''}, 'sales_review', 'pending', 'normal',
        ${totalPr}, ${paymentMode}, ${JSON.stringify(customer)}::jsonb, ${JSON.stringify(body.shipping_address || {})}::jsonb,
        ${JSON.stringify(body.billing_address || {})}::jsonb, ${JSON.stringify(items)}::jsonb, ${JSON.stringify(financials)}::jsonb,
        ${JSON.stringify(initialSalesReview)}::jsonb, ${JSON.stringify(initialLog)}::jsonb, ${JSON.stringify(body)}::jsonb,
        ${new Date(body.created_at || Date.now())}, NOW()
      )
      ON CONFLICT (order_id) DO UPDATE SET
        customer = EXCLUDED.customer,
        shipping_address = EXCLUDED.shipping_address,
        billing_address = EXCLUDED.billing_address,
        items = EXCLUDED.items,
        financials = EXCLUDED.financials,
        updated_at = NOW();
    `;
    return { orderId: String(body.id), orderNumber, action: "created" };
  }
}

export async function cancelWorkflowOrderInPostgres(body, reason = "Cancelled in Shopify") {
  if (!body) return null;
  await ensureWorkflowOrdersTable();

  const orderId = body.id ? BigInt(body.id) : null;
  const orderNum = body.order_number ? `#${body.order_number}` : (body.name || null);

  const cancellationLog = {
    step: "cancelled",
    action: "Order Cancelled / Deleted in Shopify",
    performedBy: "Shopify Webhook",
    role: "System",
    timestamp: new Date().toISOString(),
    notes: reason || body.cancel_reason || "Order was cancelled in Shopify."
  };

  if (orderId) {
    await prisma.$executeRaw`
      UPDATE workflow_orders
      SET 
        status = 'cancelled',
        cancelled_at = ${new Date(body.cancelled_at || Date.now())},
        logs = logs || ${JSON.stringify([cancellationLog])}::jsonb,
        updated_at = NOW()
      WHERE order_id = ${orderId};
    `;
    return { orderId: String(body.id), action: "cancelled" };
  } else if (orderNum) {
    const rawNum = String(orderNum).replace(/^#/, '');
    await prisma.$executeRaw`
      UPDATE workflow_orders
      SET 
        status = 'cancelled',
        cancelled_at = ${new Date(body.cancelled_at || Date.now())},
        logs = logs || ${JSON.stringify([cancellationLog])}::jsonb,
        updated_at = NOW()
      WHERE order_number = ${orderNum} OR order_number = ${rawNum};
    `;
    return { orderNumber: orderNum, action: "cancelled" };
  }
  return null;
}

