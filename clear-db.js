import { prisma } from './utils/prisma.js';

async function clearDatabase() {
  console.log('Clearing PostgreSQL database...');
  try {
    // Delete in reverse order of relations to avoid foreign key constraint errors
    console.log('Deleting Reviews...');
    await prisma.review.deleteMany({});
    console.log('Deleting Orders...');
    await prisma.order.deleteMany({});
    console.log('Deleting Carts...');
    await prisma.cart.deleteMany({});
    console.log('Deleting Variants...');
    await prisma.variant.deleteMany({});
    console.log('Deleting Products...');
    await prisma.product.deleteMany({});
    console.log('Deleting Collections...');
    await prisma.collection.deleteMany({});
    
    // Clear CMS / Misc Data
    console.log('Deleting StyledVideos...');
    await prisma.styledVideo.deleteMany({});
    console.log('Deleting Categories...');
    await prisma.category.deleteMany({});
    console.log('Deleting HomeReviews...');
    await prisma.homeReview.deleteMany({});
    console.log('Deleting CuratedLooks...');
    await prisma.curatedLook.deleteMany({});
    console.log('Deleting HomepageComponents...');
    await prisma.homepageComponent.deleteMany({});

    console.log('✅ Database cleared successfully!');
  } catch (error) {
    console.error('❌ Error clearing database:', error);
  } finally {
    process.exit(0);
  }
}

clearDatabase();
