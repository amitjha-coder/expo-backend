import { prisma } from './utils/prisma.js';
import fs from 'fs';

async function dump() {
  console.log('Connecting to local PostgreSQL database...');
  try {
    console.log('Extracting coupons...');
    const coupons = await prisma.coupon.findMany();
    
    console.log('Extracting search terms...');
    const searchTerms = await prisma.searchSynonym.findMany();

    console.log('Extracting styled videos...');
    const styledVideos = await prisma.styledVideo.findMany();

    console.log('Extracting pincodes...');
    const pincodes = await prisma.pincode.findMany();

    console.log('Extracting redirects...');
    const redirects = await prisma.redirect.findMany();

    console.log('Extracting menus...');
    const menus = await prisma.menu.findMany();

    console.log('Extracting homepage components...');
    const homepageComponents = await prisma.homepageComponent.findMany();
    
    console.log('Extracting settings...');
    const settings = await prisma.setting.findMany();

    console.log('Extracting categories...');
    const categories = await prisma.category.findMany();

    console.log('Extracting home reviews...');
    const homeReviews = await prisma.homeReview.findMany();

    console.log('Extracting curated looks...');
    const curatedLooks = await prisma.curatedLook.findMany();

    console.log('Extracting offers...');
    const offers = await prisma.offer.findMany();
    
    const data = {
      coupons,
      searchTerms,
      styledVideos,
      pincodes,
      redirects,
      menus,
      homepageComponents,
      settings,
      categories,
      homeReviews,
      curatedLooks,
      offers
    };

    fs.writeFileSync('seed_data.json', JSON.stringify(data, null, 2));
    
    console.log('\n✅ Successfully dumped data to app-server/seed_data.json!');
    console.log('You can now push both seed.js and seed_data.json to your Ubuntu server.');
  } catch (error) {
    console.error('❌ Error dumping data:', error);
  } finally {
    process.exit(0);
  }
}

dump();
