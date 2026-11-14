import { MongoClient } from 'mongodb';

const FALLBACK_COUPONS = [
  {
    id: "ladder_grand250",
    code: "GRAND250",
    title: "Flat ₹250 off*",
    condition: "On Purchase above ₹10,000/-",
    minAmount: 10000,
    minPurchaseAmount: 10000,
    discountType: "fixed_amount",
    discountValue: 250,
    showInDrawer: true,
    isFeatured: false,
    offerLabel: "discount",
    isActive: true,
  },
  {
    id: "ladder_grand500",
    code: "GRAND500",
    title: "Flat ₹500 off*",
    condition: "On Purchase above ₹15,000/-",
    minAmount: 15000,
    minPurchaseAmount: 15000,
    discountType: "fixed_amount",
    discountValue: 500,
    showInDrawer: true,
    isFeatured: false,
    offerLabel: "discount",
    isActive: true,
  },
  {
    id: "ladder_grand750",
    code: "GRAND750",
    title: "Flat ₹750 off*",
    condition: "On Purchase above ₹30,000/-",
    minAmount: 30000,
    minPurchaseAmount: 30000,
    discountType: "fixed_amount",
    discountValue: 750,
    showInDrawer: true,
    isFeatured: false,
    offerLabel: "discount",
    isActive: true,
  },
  {
    id: "ladder_grand1000",
    code: "GRAND1000",
    title: "Flat ₹1000 off*",
    condition: "On Purchase above ₹50,000/-",
    minAmount: 50000,
    minPurchaseAmount: 50000,
    discountType: "fixed_amount",
    discountValue: 1000,
    showInDrawer: true,
    isFeatured: false,
    offerLabel: "discount",
    isActive: true,
  },
  {
    id: "ladder_grand1500",
    code: "GRAND1500",
    title: "Flat ₹1500 off*",
    condition: "On Purchase above ₹75,000/-",
    minAmount: 75000,
    minPurchaseAmount: 75000,
    discountType: "fixed_amount",
    discountValue: 1500,
    showInDrawer: true,
    isFeatured: false,
    offerLabel: "discount",
    isActive: true,
  },
];

async function getActiveDiscountsFromMongo() {
  const uri = process.env.LIVE_MONGODB_URI || process.env.MONGODB_URI || 'mongodb+srv://lucira_db_user:admin1985@cluster0.f1hn1yl.mongodb.net/shopify-app';
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 4000 });
  try {
    await client.connect();
    const db = client.db('shopify-app');
    const settings = await db.collection('settings').findOne({ key: 'product_discounts_rules' });
    const now = Date.now();

    const rules = (settings?.discounts || []).filter((d) =>
      (d.showInDrawer === true || d.isFeatured === true) &&
      !d.occasion &&
      d.active !== false &&
      (!d.startsAt || new Date(d.startsAt).getTime() <= now) &&
      (!d.endsAt || new Date(d.endsAt).getTime() >= now)
    );

    if (!rules || rules.length === 0) return null;

    return rules.map((d) => {
      const valueLabel =
        d.discountType === 'percentage' ? `${d.discountValue}% off*` : `Flat ₹${d.discountValue} off*`;

      let condition = 'No minimum purchase required';
      let minAmount = 0;
      if (d.minRequirement === 'amount' && d.minRequirementValue > 0) {
        minAmount = d.minRequirementValue;
        condition = `On Purchase above ₹${Number(d.minRequirementValue).toLocaleString('en-IN')}/-`;
      } else if (d.minRequirement === 'quantity' && d.minRequirementValue > 0) {
        condition = `Minimum ${d.minRequirementValue} item${d.minRequirementValue > 1 ? 's' : ''} in cart`;
      }

      return {
        id: d.id,
        method: d.method,
        code: d.title || d.code,
        title: valueLabel,
        condition,
        minAmount,
        minPurchaseAmount: minAmount,
        discountType: d.discountType,
        discountValue: d.discountValue,
        isFeatured: d.isFeatured === true,
        offerLabel: d.offerLabel === 'discount' ? 'discount' : 'bank_offer',
        collectionTitles: (d.selectedCollections || []).map((c) => c.title).filter(Boolean),
        productTitles: (d.selectedProducts || []).map((p) => p.title).filter(Boolean),
        excludedCollectionTitles: (d.excludedCollections || []).map((c) => c.title).filter(Boolean),
        coinsApplicable: d.coinsApplicable === true,
        combineCoupons: d.combineCoupons === true,
        showInDrawer: d.showInDrawer === true,
        isActive: true,
      };
    });
  } finally {
    try { await client.close(); } catch (e) {}
  }
}

export default async function couponsRoute(fastify, options) {
  const handler = async (req, reply) => {
    try {
      const mongoCoupons = await getActiveDiscountsFromMongo();
      if (Array.isArray(mongoCoupons) && mongoCoupons.length > 0) {
        return reply.send(mongoCoupons);
      }
      return reply.send(FALLBACK_COUPONS);
    } catch (error) {
      fastify.log.warn({ err: error }, 'Failed to fetch MongoDB coupons, using drawer ladder fallback');
      return reply.send(FALLBACK_COUPONS);
    }
  };

  fastify.get('/', handler);
  fastify.get('/active', handler);
}

