import { prisma } from './utils/prisma.js';
import fs from 'fs';

async function seed() {
  console.log('Connecting to server database (PostgreSQL)...');
  try {
    // Read the dumped data
    let data;
    try {
      const fileData = fs.readFileSync(new URL('./seed_data.json', import.meta.url), 'utf8');
      data = JSON.parse(fileData);
    } catch (err) {
      console.error('❌ Could not read seed_data.json. Did you run `node dump_data.js` locally and push the file?');
      process.exit(1);
    }

    // Helper to fix ISO dates, map _id to id, and handle specific legacy keys
    const fixDates = (arr, type = 'general') => arr.map(item => {
      const { _id, ...rest } = item;
      const result = { ...rest };
      
      // If it's the old MongoDB format, extract string from _id object or use string
      if (_id) {
        result.id = typeof _id === 'object' ? _id.$oid : String(_id);
      }
      
      if (result.createdAt && result.createdAt.$date) result.createdAt = new Date(result.createdAt.$date);
      else if (result.createdAt) result.createdAt = new Date(result.createdAt);
      
      if (result.updatedAt && result.updatedAt.$date) result.updatedAt = new Date(result.updatedAt.$date);
      else if (result.updatedAt) result.updatedAt = new Date(result.updatedAt);
      
      // For searchTerms ONLY, the old format had 'title' instead of 'term'
      if (type === 'searchTerms' && result.title !== undefined && result.term === undefined) {
        result.term = result.title;
        delete result.title;
      }
      
      // For redirects, the old format had shopify_id instead of shopifyId
      if (type === 'redirects' && result.shopify_id !== undefined && result.shopifyId === undefined) {
        result.shopifyId = result.shopify_id;
        delete result.shopify_id;
      }

      return result;
    });

    // 1. Sync Coupons
    console.log('\n--- Syncing Coupons ---');
    if (data.coupons?.length > 0) {
      console.log(`Found ${data.coupons.length} coupons.`);
      await prisma.coupon.deleteMany({});
      await prisma.coupon.createMany({ data: fixDates(data.coupons), skipDuplicates: true });
      console.log(`✅ Successfully pushed ${data.coupons.length} coupons!`);
    }

    // 2. Sync Search Terms
    console.log('\n--- Syncing Search Terms ---');
    if (data.searchTerms?.length > 0) {
      console.log(`Found ${data.searchTerms.length} search terms.`);
      await prisma.searchSynonym.deleteMany({});
      await prisma.searchSynonym.createMany({ data: fixDates(data.searchTerms, 'searchTerms'), skipDuplicates: true });
      console.log(`✅ Successfully pushed ${data.searchTerms.length} search terms!`);
    }

    // 3. Sync Styled Videos
    console.log('\n--- Syncing Styled Videos ---');
    if (data.styledVideos?.length > 0) {
      console.log(`Found ${data.styledVideos.length} styled videos.`);
      await prisma.styledVideo.deleteMany({});
      await prisma.styledVideo.createMany({ data: fixDates(data.styledVideos), skipDuplicates: true });
      console.log(`✅ Successfully pushed ${data.styledVideos.length} styled videos!`);
    }

    // 4. Sync Pincodes
    console.log('\n--- Syncing Pincodes ---');
    if (data.pincodes?.length > 0) {
      console.log(`Found ${data.pincodes.length} pincodes.`);
      await prisma.pincode.deleteMany({});
      await prisma.pincode.createMany({ data: fixDates(data.pincodes), skipDuplicates: true });
      console.log(`✅ Successfully pushed ${data.pincodes.length} pincodes!`);
    }

    // 5. Sync Redirects
    console.log('\n--- Syncing Redirects ---');
    if (data.redirects?.length > 0) {
      console.log(`Found ${data.redirects.length} redirects.`);
      await prisma.redirect.deleteMany({});
      await prisma.redirect.createMany({ data: fixDates(data.redirects, 'redirects'), skipDuplicates: true });
      console.log(`✅ Successfully pushed ${data.redirects.length} redirects!`);
    }

    // 6. Sync Menus
    console.log('\n--- Syncing Menus ---');
    if (data.menus?.length > 0) {
      console.log(`Found ${data.menus.length} menus.`);
      await prisma.menu.deleteMany({});
      await prisma.menu.createMany({ data: fixDates(data.menus), skipDuplicates: true });
      console.log(`✅ Successfully pushed ${data.menus.length} menus!`);
    }

    // 7. Sync Homepage Components
    console.log('\n--- Syncing Homepage Components ---');
    if (data.homepageComponents?.length > 0) {
      console.log(`Found ${data.homepageComponents.length} homepage components.`);
      await prisma.homepageComponent.deleteMany({});
      await prisma.homepageComponent.createMany({ data: fixDates(data.homepageComponents), skipDuplicates: true });
      console.log(`✅ Successfully pushed ${data.homepageComponents.length} homepage components!`);
    }

    // 8. Sync Settings (App Menu)
    console.log('\n--- Syncing Settings ---');
    if (data.settings?.length > 0) {
      console.log(`Found ${data.settings.length} settings.`);
      await prisma.setting.deleteMany({});
      await prisma.setting.createMany({ data: data.settings, skipDuplicates: true });
      console.log(`✅ Successfully pushed ${data.settings.length} settings!`);
    }

    // 9. Sync Categories
    console.log('\n--- Syncing Categories ---');
    if (data.categories?.length > 0) {
      console.log(`Found ${data.categories.length} categories.`);
      await prisma.category.deleteMany({});
      await prisma.category.createMany({ data: fixDates(data.categories), skipDuplicates: true });
      console.log(`✅ Successfully pushed ${data.categories.length} categories!`);
    }

    // 10. Sync Home Reviews
    console.log('\n--- Syncing Home Reviews ---');
    if (data.homeReviews?.length > 0) {
      console.log(`Found ${data.homeReviews.length} home reviews.`);
      await prisma.homeReview.deleteMany({});
      await prisma.homeReview.createMany({ data: fixDates(data.homeReviews), skipDuplicates: true });
      console.log(`✅ Successfully pushed ${data.homeReviews.length} home reviews!`);
    }

    // 11. Sync Curated Looks
    console.log('\n--- Syncing Curated Looks ---');
    if (data.curatedLooks?.length > 0) {
      console.log(`Found ${data.curatedLooks.length} curated looks.`);
      await prisma.curatedLook.deleteMany({});
      await prisma.curatedLook.createMany({ data: fixDates(data.curatedLooks), skipDuplicates: true });
      console.log(`✅ Successfully pushed ${data.curatedLooks.length} curated looks!`);
    }

    // 12. Sync Offers
    console.log('\n--- Syncing Offers ---');
    if (data.offers?.length > 0) {
      console.log(`Found ${data.offers.length} offers.`);
      await prisma.offer.deleteMany({});
      await prisma.offer.createMany({ data: fixDates(data.offers), skipDuplicates: true });
      console.log(`✅ Successfully pushed ${data.offers.length} offers!`);
    }

    console.log('\n🎉 All predefined data synced to LIVE successfully!');
  } catch (error) {
    console.error('❌ Error syncing data:', error);
  } finally {
    console.log('Closing process...');
    process.exit(0);
  }
}

seed();
