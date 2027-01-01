const health = require('../controllers/health');
const auth = require('../controllers/auth');
const categories = require('../controllers/categories');
const amenities = require('../controllers/amenities');
const locations = require('../controllers/locations');
const properties = require('../controllers/properties');
const bookings = require('../controllers/bookings');
const faqs = require('../controllers/faqs');
const promoCodes = require('../controllers/promoCodes');
const settings = require('../controllers/settings');
const adminUsers = require('../controllers/adminUsers');
const reports = require('../controllers/reports');
const { handleAvailability } = require('../controllers/availability');
const { handleUploads } = require('../controllers/uploads');
const { handleGuestAuth } = require('../controllers/guestAuth');
const handleGuests = require('../controllers/guests');
const handleGuestWishlists = require('../controllers/guestWishlists');
const { handleGuestChat, handleAdminChat } = require('../controllers/chat');
const { handleAdminNotifications, handleGuestNotifications } = require('../controllers/notifications');
const handleAiChat = require('../controllers/aiChat');
const handleTranslate = require('../controllers/translate');
const { handleGuestStripePayments, handleStripeWebhook } = require('../controllers/stripePayments');

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

module.exports = function handleRequest(req, res, db) {
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const path = req.url.split('?')[0];
  if (req.method === 'GET' && path === '/health') return health(req, res);

  if ((req.method === 'POST' && ['/api/auth/signup', '/api/auth/login', '/api/auth/logout'].includes(path)) ||
    (req.method === 'GET' && path === '/api/auth/me') ||
    (req.method === 'PUT' && path === '/api/auth/profile')) {
    return auth(req, res, path.split('/').pop(), db).catch(error => {
      console.error('Authentication failed', error.code);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Authentication unavailable' }));
    });
  }

  if (path === '/api/categories' || path.startsWith('/api/categories/')) {
    const id = path === '/api/categories' ? null : path.slice('/api/categories/'.length);
    return categories(req, res, db, id).catch(error => {
      const status = error.statusCode || 500;
      console.error('Categories error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Categories request failed' }));
    });
  }

  if (path === '/api/amenities' || path.startsWith('/api/amenities/')) {
    const id = path === '/api/amenities' ? null : path.slice('/api/amenities/'.length);
    return amenities(req, res, db, id).catch(error => {
      const status = error.statusCode || 500;
      console.error('Amenities error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Amenities request failed' }));
    });
  }

  if (path === '/api/locations' || path.startsWith('/api/locations/')) {
    const id = path === '/api/locations' ? null : path.slice('/api/locations/'.length);
    return locations(req, res, db, id).catch(error => {
      const status = error.statusCode || 500;
      console.error('Locations error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Locations request failed' }));
    });
  }

  if (path.startsWith('/api/properties/') && path.endsWith('/quote')) {
    const id = path.slice('/api/properties/'.length, -'/quote'.length);
    return properties.handlePropertyQuote(req, res, db, id).catch(error => {
      const status = error.statusCode || 500;
      console.error('Quote error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Quote request failed' }));
    });
  }

  if (path.startsWith('/api/properties/') && path.endsWith('/availability')) {
    const id = path.slice('/api/properties/'.length, -'/availability'.length);
    return handleAvailability(req, res, db, id).catch(error => {
      const status = error.statusCode || 500;
      console.error('Availability error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Availability request failed' }));
    });
  }

  if (path === '/api/properties' || path.startsWith('/api/properties/')) {
    const id = path === '/api/properties' ? null : path.slice('/api/properties/'.length);
    return properties(req, res, db, id).catch(error => {
      const status = error.statusCode || 500;
      console.error('Properties error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Properties request failed' }));
    });
  }

  if (path === '/api/bookings' || path.startsWith('/api/bookings/')) {
    const id = path === '/api/bookings' ? null : path.slice('/api/bookings/'.length);
    return bookings(req, res, db, id).catch(error => {
      const status = error.statusCode || 500;
      console.error('Bookings error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Bookings request failed' }));
    });
  }

  if (path === '/api/faqs' || path.startsWith('/api/faqs/')) {
    const id = path === '/api/faqs' ? null : path.slice('/api/faqs/'.length);
    return faqs(req, res, db, id).catch(error => {
      const status = error.statusCode || 500;
      console.error('FAQs error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'FAQs request failed' }));
    });
  }

  if (path === '/api/promo-codes' || path.startsWith('/api/promo-codes/')) {
    const id = path === '/api/promo-codes' ? null : path.slice('/api/promo-codes/'.length);
    return promoCodes(req, res, db, id).catch(error => {
      const status = error.statusCode || 500;
      console.error('Promo codes error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Promo codes request failed' }));
    });
  }

  if (path === '/api/settings' || path.startsWith('/api/settings/')) {
    const key = path === '/api/settings' ? null : path.slice('/api/settings/'.length);
    return settings(req, res, db, key).catch(error => {
      const status = error.statusCode || 500;
      console.error('Settings error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Settings request failed' }));
    });
  }

  if (path === '/api/admin-users' || path.startsWith('/api/admin-users/')) {
    const id = path === '/api/admin-users' ? null : path.slice('/api/admin-users/'.length);
    return adminUsers(req, res, db, id).catch(error => {
      const status = error.statusCode || 500;
      console.error('Admin users error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Admin users request failed' }));
    });
  }

  if (path === '/api/reports/business') {
    return reports(req, res, db).catch(error => {
      const status = error.statusCode || 500;
      console.error('Reports error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Reports request failed' }));
    });
  }

  if (path === '/api/uploads/image' || path === '/api/uploads/config') {
    const action = path.split('/').pop();
    return handleUploads(req, res, db, action).catch(error => {
      const status = error.statusCode || 500;
      console.error('Uploads error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Upload failed' }));
    });
  }

  if ((req.method === 'POST' && ['/api/guest/auth/signup', '/api/guest/auth/login', '/api/guest/auth/logout'].includes(path)) ||
    (req.method === 'GET' && path === '/api/guest/auth/me') ||
    (req.method === 'PUT' && path === '/api/guest/auth/profile')) {
    return handleGuestAuth(req, res, path.split('/').pop(), db).catch(error => {
      const status = error.statusCode || 500;
      console.error('Guest auth error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Guest authentication unavailable' }));
    });
  }

  if (path === '/api/webhooks/stripe') {
    return handleStripeWebhook(req, res, db).catch(error => {
      const status = error.statusCode || 500;
      console.error('Stripe webhook error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Stripe webhook failed' }));
    });
  }

  if (path.startsWith('/api/guest/payments/')) {
    const action = path.slice('/api/guest/payments/'.length);
    return handleGuestStripePayments(req, res, db, action).catch(error => {
      const status = error.statusCode || 500;
      console.error('Stripe guest payment error:', error);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Payment processing failed' }));
    });
  }

  if (path === '/api/guest/ai-chat') {
    return handleAiChat(req, res, db).catch(error => {
      const status = error.statusCode || 500;
      console.error('AI chat error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Jessica concierge is currently unavailable' }));
    });
  }

  if (path === '/api/guest/translate') {
    return handleTranslate(req, res).catch(error => {
      const status = error.statusCode || 500;
      console.error('Translate error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Translation unavailable' }));
    });
  }

  if (path === '/api/guest/promo-codes') {
    return promoCodes.handlePublicPromoCodes(req, res, db).catch(error => {
      const status = error.statusCode || 500;
      console.error('Public promo codes error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Promo codes unavailable' }));
    });
  }

  if (path === '/api/guest/promo-validate') {
    return promoCodes.handlePublicPromoValidate(req, res, db).catch(error => {
      const status = error.statusCode || 500;
      console.error('Promo validate error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Promo code check failed' }));
    });
  }

  if (path === '/api/guest/wishlists' || path.startsWith('/api/guest/wishlists/')) {
    const tail = path === '/api/guest/wishlists' ? null : path.slice('/api/guest/wishlists/'.length);
    return handleGuestWishlists(req, res, db, tail).catch(error => {
      const status = error.statusCode || 500;
      console.error('Wishlist error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Wishlist request failed' }));
    });
  }

  if (path === '/api/guest/bookings' || path.startsWith('/api/guest/bookings/')) {
    const tail = path === '/api/guest/bookings' ? null : path.slice('/api/guest/bookings/'.length);
    return bookings.handleGuestBookings(req, res, db, tail).catch(error => {
      const status = error.statusCode || 500;
      console.error('Guest booking error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Booking request failed' }));
    });
  }

  if (path === '/api/guest/chat' || path.startsWith('/api/guest/chat/')) {
    const tail = path === '/api/guest/chat' ? '' : path.slice('/api/guest/chat/'.length);
    return handleGuestChat(req, res, db, tail).catch(error => {
      const status = error.statusCode || 500;
      console.error('Guest chat error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Support chat failed' }));
    });
  }

  if (path === '/api/admin/chat' || path.startsWith('/api/admin/chat/')) {
    const tail = path === '/api/admin/chat' ? '' : path.slice('/api/admin/chat/'.length);
    return handleAdminChat(req, res, db, tail).catch(error => {
      const status = error.statusCode || 500;
      console.error('Admin chat error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Admin chat failed' }));
    });
  }

  if (path === '/api/guest/notifications' || path.startsWith('/api/guest/notifications/')) {
    const tail = path === '/api/guest/notifications' ? null : path.slice('/api/guest/notifications/'.length);
    return handleGuestNotifications(req, res, db, tail).catch(error => {
      const status = error.statusCode || 500;
      console.error('Guest notifications error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Notifications failed' }));
    });
  }

  if (path === '/api/admin/notifications' || path.startsWith('/api/admin/notifications/')) {
    const tail = path === '/api/admin/notifications' ? null : path.slice('/api/admin/notifications/'.length);
    return handleAdminNotifications(req, res, db, tail).catch(error => {
      const status = error.statusCode || 500;
      console.error('Admin notifications error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Notifications failed' }));
    });
  }
  if (path === '/testing') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Testing successful' }));
  }

  if (path === '/api/guests' || path.startsWith('/api/guests/')) {
    const id = path === '/api/guests' ? null : path.slice('/api/guests/'.length);
    return handleGuests(req, res, db, id).catch(error => {
      const status = error.statusCode || 500;
      console.error('Guests error:', error.message);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status < 500 ? error.message : 'Guests request failed' }));
    });
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
};
