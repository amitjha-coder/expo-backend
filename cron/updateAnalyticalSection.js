import { prisma } from '../utils/prisma.js';
import fetch from 'node-fetch';
import redis from '../utils/redisClient.js';

export async function updateAnalyticalSection() {
  console.log("Starting automatic analytical section update...");
  try {
    const baseUrl = 'http://localhost:5000';
    const dateRange = 'yesterday'; // Automated trending stats for the last 24-48 hours
    
    // Fetch latest GA4 data using the internal API
    const [trendRes, viewRes, cartRes, purchaseRes, searchRes] = await Promise.all([
      fetch(`${baseUrl}/api/analytics/products?limit=20&sortBy=trendingScore&startDate=${dateRange}&endDate=today`),
      fetch(`${baseUrl}/api/analytics/products?limit=20&sortBy=views&startDate=${dateRange}&endDate=today`),
      fetch(`${baseUrl}/api/analytics/products?limit=20&sortBy=addToCarts&startDate=${dateRange}&endDate=today`),
      fetch(`${baseUrl}/api/analytics/products?limit=20&sortBy=purchases&startDate=${dateRange}&endDate=today`),
      fetch(`${baseUrl}/api/analytics/search?startDate=${dateRange}&endDate=today`)
    ]);

    const trendData = await trendRes.json();
    const viewData = await viewRes.json();
    const cartData = await cartRes.json();
    const purchaseData = await purchaseRes.json();
    const searchData = await searchRes.json();

    // Fetch existing component config to preserve `isActive` states
    let existingSections = {
      trending: { id: "trending", title: "Trending Products", isActive: true, products: [], icon: "TrendingUp" },
      viewed: { id: "viewed", title: "Most Viewed Products", isActive: true, products: [], icon: "Eye" },
      addedToCart: { id: "addedToCart", title: "Most Added to Cart", isActive: true, products: [], icon: "ShoppingCart" },
      purchases: { id: "purchases", title: "Best Selling Products", isActive: true, products: [], icon: "DollarSign" }
    };

    const existingComponent = await prisma.homepageComponent.findUnique({
      where: { componentId: "analytical-section" }
    });

    if (existingComponent && existingComponent.data) {
      existingSections = { ...existingSections, ...existingComponent.data };
    }

    // Update the products arrays with fresh data
    existingSections.trending.products = trendData.products || [];
    existingSections.viewed.products = viewData.products || [];
    existingSections.addedToCart.products = cartData.products || [];
    existingSections.purchases.products = purchaseData.products || [];

    // Force isActive to true since we explicitly added them to the app
    existingSections.trending.isActive = true;
    existingSections.viewed.isActive = true;
    existingSections.addedToCart.isActive = true;
    existingSections.purchases.isActive = true;

    // Save back to DB
    await prisma.homepageComponent.upsert({
      where: { componentId: "analytical-section" },
      update: { data: existingSections },
      create: { componentId: "analytical-section", data: existingSections }
    });
    
    // Save trending categories
    const categoriesList = searchData.categories || [];
    await prisma.homepageComponent.upsert({
      where: { componentId: "trending-categories" },
      update: { data: categoriesList },
      create: { componentId: "trending-categories", data: categoriesList }
    });

    if (redis) {
      try {
        await redis.del("cms:homepage-components:analytical-section");
        await redis.del("cms:homepage-components:analytical-section:slim"); // trimmed copy the app reads
        await redis.del("cms:homepage-components:trending-categories");
        await redis.del("cms:homepage-components:all");
      } catch (e) {
        console.error("Failed to clear redis cache:", e);
      }
    }

    console.log("Successfully updated analytical-section and trending-categories with latest 7-day data.");
  } catch (error) {
    console.error("Failed to update analytical section via cron:", error);
  }
}
