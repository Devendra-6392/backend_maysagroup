const path = require('node:path');

try {
  process.loadEnvFile(path.resolve(__dirname, '../.env'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const databaseUrl = new URL(process.env.DATABASE_URL);
databaseUrl.searchParams.set('sslmode', 'verify-full');

const jwtSecret = process.env.JWT_SECRET || 'dev-insecure-jwt-secret-change-in-env';

module.exports = {
  databaseUrl: databaseUrl.href,
  port: Number(process.env.PORT || 5100),
  jwtSecret,
  jwtTtlSeconds: Number(process.env.JWT_TTL_SECONDS || 86400),
  cloudinary: {
    cloudName: process.env.CLOUDINARY_CLOUD_NAME || 'dvj9sceam',
    apiKey: process.env.CLOUDINARY_API_KEY || '',
    apiSecret: process.env.CLOUDINARY_API_SECRET || '',
    uploadPreset: process.env.CLOUDINARY_UPLOAD_PRESET || '',
  },
  stripe: {
    publishableKey: (process.env.STRIPE_PUBLISHABLE_KEY || '').trim(),
    secretKey: (process.env.STRIPE_SECRET_KEY || '').trim(),
    webhookSecret: (process.env.STRIPE_WEBHOOK_SECRET || '').trim(),
  },
};
