import { shopifyAdminFetch } from './utils/shopify.js';
import { prisma } from './utils/prisma.js';
import dotenv from 'dotenv';
dotenv.config();

const GET_DISCOUNTS_QUERY = `
  query {
    discountNodes(first: 250, reverse: true, sortKey: CREATED_AT, query: "status:active") {
      edges {
        node {
          id
          discount {
            __typename
            ... on DiscountCodeBasic {
              title
              codes(first: 1) {
                edges {
                  node {
                    code
                  }
                }
              }
              customerGets {
                value {
                  __typename
                  ... on DiscountPercentage {
                    percentage
                  }
                  ... on DiscountAmount {
                    amount {
                      amount
                    }
                  }
                }
              }
              minimumRequirement {
                __typename
                ... on DiscountMinimumSubtotal {
                  greaterThanOrEqualToSubtotal {
                    amount
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

async function syncCoupons() {
  try {
    console.log("Fetching discounts from Shopify...");
    const data = await shopifyAdminFetch(GET_DISCOUNTS_QUERY);
    const edges = data?.discountNodes?.edges || [];
    
    const shopifyCoupons = edges
      .map(edge => edge.node.discount)
      .filter(discount => discount.__typename === 'DiscountCodeBasic')
      .map(discount => {
        const code = discount.codes?.edges?.[0]?.node?.code || discount.title;
        const valueObj = discount.customerGets?.value;
        
        let discountType = "fixed_amount";
        let discountValue = 0;
        
        if (valueObj?.__typename === 'DiscountPercentage') {
          discountType = "percentage";
          discountValue = Number(valueObj.percentage) * 100;
        } else if (valueObj?.__typename === 'DiscountAmount') {
          discountType = "fixed_amount";
          discountValue = Number(valueObj.amount?.amount || 0);
        }

        let minPurchaseAmount = 0;
        if (discount.minimumRequirement?.__typename === 'DiscountMinimumSubtotal') {
          minPurchaseAmount = Number(discount.minimumRequirement.greaterThanOrEqualToSubtotal?.amount || 0);
        }

        return {
          code,
          title: discount.title,
          description: discountType === 'percentage' 
            ? `Get ${discountValue}% off` 
            : `Get ₹${discountValue} off`,
          discountType,
          discountValue,
          minPurchaseAmount,
          maxPurchaseAmount: 9999999,
          isActive: true
        };
      });

    console.log(`Found ${shopifyCoupons.length} active coupons in Shopify.`);

    // Deactivate all existing coupons first (or delete them)
    await prisma.coupon.updateMany({
      data: { isActive: false }
    });

    for (const sc of shopifyCoupons) {
      // Upsert coupon
      await prisma.coupon.upsert({
        where: { code: sc.code },
        update: {
          minPurchaseAmount: sc.minPurchaseAmount,
          isActive: sc.isActive,
          metadata: {
            title: sc.title,
            description: sc.description,
            discountType: sc.discountType,
            discountValue: sc.discountValue,
            maxPurchaseAmount: sc.maxPurchaseAmount
          }
        },
        create: {
          code: sc.code,
          minPurchaseAmount: sc.minPurchaseAmount,
          isActive: sc.isActive,
          metadata: {
            title: sc.title,
            description: sc.description,
            discountType: sc.discountType,
            discountValue: sc.discountValue,
            maxPurchaseAmount: sc.maxPurchaseAmount
          }
        }
      });
      console.log(`Upserted coupon: ${sc.code}`);
    }

    console.log("Successfully synced Shopify coupons to local database!");
  } catch (error) {
    console.error("Error syncing coupons:", error);
  } finally {
    await prisma.$disconnect();
  }
}

syncCoupons();
