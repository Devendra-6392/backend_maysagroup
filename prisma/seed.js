const crypto = require('node:crypto');
const scrypt = require('node:util').promisify(crypto.scrypt);
const db = require('../config/database');

async function seedDemoAdmin() {
  const email = 'admin@harleystreet.co.uk';
  const password = 'AdminDemo#2026';
  const name = 'Admin User';

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await scrypt(password, salt, 64, { N: 131072, maxmem: 160 * 1024 ** 2 });
  const passwordHash = `${salt}:${hash.toString('hex')}`;

  return db.user.upsert({
    where: { email },
    update: { name, passwordHash },
    create: { name, email, passwordHash },
    select: { id: true, name: true, email: true },
  });
}

async function seedCatalog() {
  const categories = [
    { slug: 'studio-suite', name: 'Studio Suite', icon: 'single_bed', displayOrder: 1 },
    { slug: 'one-bedroom-apartment', name: 'One-Bedroom Apartment', icon: 'bed', displayOrder: 2 },
    { slug: 'two-bedroom-residence', name: 'Two-Bedroom Residence', icon: 'apartment', displayOrder: 3 },
    { slug: 'townhouse-suite', name: 'Townhouse Suite', icon: 'home', displayOrder: 4 },
    { slug: 'penthouse', name: 'Penthouse', icon: 'villa', displayOrder: 5 },
  ];

  for (const cat of categories) {
    await db.category.upsert({
      where: { slug: cat.slug },
      update: { name: cat.name, icon: cat.icon, displayOrder: cat.displayOrder },
      create: cat,
    });
  }

  const locations = [
    { slug: 'oxford-street', name: 'Oxford Street', postcodePrefix: 'W1C', icon: 'storefront', displayOrder: 1 },
    { slug: 'marylebone', name: 'Marylebone', postcodePrefix: 'W1U', icon: 'local_cafe', displayOrder: 2 },
    { slug: 'harley-street', name: 'Harley Street', postcodePrefix: 'W1G', icon: 'account_balance', displayOrder: 3 },
    { slug: 'hertford-court', name: 'Hertford Court', postcodePrefix: 'W1J', icon: 'apartment', displayOrder: 4 },
    { slug: 'sussex-gardens', name: 'Sussex Gardens', postcodePrefix: 'W2', icon: 'park', displayOrder: 5 },
    { slug: 'mayfair', name: 'Mayfair', postcodePrefix: 'W1K', icon: 'diamond', displayOrder: 6 },
  ];

  for (const loc of locations) {
    await db.location.upsert({
      where: { slug: loc.slug },
      update: { name: loc.name, postcodePrefix: loc.postcodePrefix, icon: loc.icon, displayOrder: loc.displayOrder },
      create: loc,
    });
  }

  const amenities = [
    { slug: 'high-speed-wifi', name: 'High-Speed Wi-Fi', group: 'ESSENTIALS', icon: 'wifi', displayOrder: 1 },
    { slug: 'dedicated-workspace', name: 'Dedicated Workspace', group: 'ESSENTIALS', icon: 'desk', displayOrder: 2 },
    { slug: 'smart-tv', name: 'Smart TV', group: 'ESSENTIALS', icon: 'tv', displayOrder: 3 },
    { slug: 'washer-dryer', name: 'Washer & Dryer', group: 'ESSENTIALS', icon: 'local_laundry_service', displayOrder: 4 },
    { slug: 'fully-equipped-kitchen', name: 'Fully Equipped Kitchen', group: 'KITCHEN_DINING', icon: 'kitchen', displayOrder: 5 },
    { slug: 'nespresso-machine', name: 'Nespresso Machine', group: 'KITCHEN_DINING', icon: 'coffee_maker', displayOrder: 6 },
    { slug: 'dishwasher', name: 'Dishwasher', group: 'KITCHEN_DINING', icon: 'dishwasher', displayOrder: 7 },
    { slug: 'rainfall-shower', name: 'Rainfall Shower', group: 'BATHROOM', icon: 'shower', displayOrder: 8 },
    { slug: 'luxury-toiletries', name: 'Luxury Toiletries', group: 'BATHROOM', icon: 'spa', displayOrder: 9 },
    { slug: 'air-conditioning', name: 'Air Conditioning', group: 'COMFORT', icon: 'ac_unit', displayOrder: 10 },
    { slug: 'underfloor-heating', name: 'Underfloor Heating', group: 'COMFORT', icon: 'thermostat', displayOrder: 11 },
    { slug: '24-7-concierge', name: '24/7 Reception & Concierge', group: 'COMFORT', icon: 'concierge', displayOrder: 12 },
    { slug: 'keyless-entry', name: 'Smart Keyless Entry', group: 'SAFETY', icon: 'lock', displayOrder: 13 },
    { slug: 'smoke-co-alarm', name: 'Smoke & CO Alarm', group: 'SAFETY', icon: 'detector_smoke', displayOrder: 14 },
    { slug: 'lift-access', name: 'Step-Free Lift Access', group: 'ACCESSIBILITY', icon: 'elevator', displayOrder: 15 },
  ];

  for (const am of amenities) {
    await db.amenity.upsert({
      where: { slug: am.slug },
      update: { name: am.name, group: am.group, icon: am.icon, displayOrder: am.displayOrder },
      create: am,
    });
  }

  return {
    categories: categories.length,
    locations: locations.length,
    amenities: amenities.length,
  };
}

async function main() {
  const user = await seedDemoAdmin();
  const catalog = await seedCatalog();
  console.log('Seeded demo admin user:', user);
  console.log('Seeded catalog counts:', catalog);
}

main()
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
