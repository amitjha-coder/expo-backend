import { prisma } from './prisma.js';

let isTableInitialized = false;

export async function ensureWorkflowOrdersTable() {
  if (isTableInitialized) return;

  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS workflow_orders (
        id BIGSERIAL PRIMARY KEY,
        order_id BIGINT UNIQUE NOT NULL,
        order_number VARCHAR(100) NOT NULL,
        channel VARCHAR(100) DEFAULT 'web',
        source_name VARCHAR(100) DEFAULT '',
        current_step VARCHAR(50) DEFAULT 'sales_review',
        status VARCHAR(50) DEFAULT 'pending',
        priority VARCHAR(20) DEFAULT 'normal',
        assigned_to VARCHAR(100) DEFAULT '',
        total_amount NUMERIC(12, 2) DEFAULT 0,
        payment_mode VARCHAR(50) DEFAULT 'Prepaid',
        customer JSONB NOT NULL DEFAULT '{}'::jsonb,
        shipping_address JSONB NOT NULL DEFAULT '{}'::jsonb,
        billing_address JSONB NOT NULL DEFAULT '{}'::jsonb,
        items JSONB NOT NULL DEFAULT '[]'::jsonb,
        financials JSONB NOT NULL DEFAULT '{}'::jsonb,
        sales_review JSONB NOT NULL DEFAULT '{}'::jsonb,
        cad_team JSONB NOT NULL DEFAULT '{}'::jsonb,
        yogi_action JSONB NOT NULL DEFAULT '{}'::jsonb,
        po_fulfillment JSONB NOT NULL DEFAULT '{}'::jsonb,
        vendor_ops JSONB NOT NULL DEFAULT '{}'::jsonb,
        inward_qc JSONB NOT NULL DEFAULT '{}'::jsonb,
        certificate_team JSONB NOT NULL DEFAULT '{}'::jsonb,
        invoicing_huid JSONB NOT NULL DEFAULT '{}'::jsonb,
        packaging JSONB NOT NULL DEFAULT '{}'::jsonb,
        shipping JSONB NOT NULL DEFAULT '{}'::jsonb,
        erp_sync JSONB NOT NULL DEFAULT '{}'::jsonb,
        logs JSONB NOT NULL DEFAULT '[]'::jsonb,
        raw_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        cancelled_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);

    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_workflow_orders_step ON workflow_orders(current_step);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_workflow_orders_status ON workflow_orders(status);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_workflow_orders_order_num ON workflow_orders(order_number);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_workflow_orders_order_id ON workflow_orders(order_id);`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_workflow_orders_created ON workflow_orders(created_at DESC);`);

    isTableInitialized = true;
  } catch (err) {
    console.error('Error ensuring workflow_orders table exists in PostgreSQL:', err);
    throw err;
  }
}

