const { sendJson, readJsonBody } = require('../config/http');
const { getAuthenticatedGuest } = require('./guestAuth');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const wishlistPropertySelect = {
  id: true,
  slug: true,
  title: true,
  shortTitle: true,
  badge: true,
  addressLine1: true,
  postcode: true,
  basePricePence: true,
  weekendPricePence: true,
  maxGuests: true,
  bedrooms: true,
  beds: true,
  baths: true,
  defaultNights: true,
  status: true,
  location: { select: { id: true, name: true, slug: true } },
  category: { select: { id: true, name: true, slug: true } },
  images: {
    orderBy: [{ isCover: 'desc' }, { sortOrder: 'asc' }],
    take: 2,
    select: { url: true, caption: true, roomTag: true, isCover: true },
  },
  reviews: { where: { isPublished: true }, select: { rating: true } },
};

async function findPropertyByRef(db, ref) {
  if (!ref) return null;
  const val = String(ref).trim();
  if (!val) return null;
  return db.property.findUnique({
    where: UUID_RE.test(val) ? { id: val } : { slug: val },
    select: { id: true, slug: true, status: true },
  });
}

async function fetchGuestWishlistPayload(db, guestId) {
  const rows = await db.wishlist.findMany({
    where: { guestUserId: guestId },
    orderBy: { createdAt: 'desc' },
    include: { property: { select: wishlistPropertySelect } },
  });
  const activeRows = rows.filter(r => r.property && r.property.status === 'PUBLISHED');
  return {
    authenticated: true,
    propertyIds: activeRows.map(r => r.property.id),
    slugs: activeRows.map(r => r.property.slug),
    items: activeRows.map(r => {
      const revs = Array.isArray(r.property.reviews) ? r.property.reviews : [];
      const rating =
        revs.length > 0
          ? Number((revs.reduce((s, v) => s + (v.rating || 0), 0) / revs.length).toFixed(2))
          : null;
      const { reviews, ...rest } = r.property;
      return {
        createdAt: r.createdAt,
        property: {
          ...rest,
          rating,
          reviewCount: revs.length,
          effectiveNightlyPence: rest.basePricePence,
        },
      };
    }),
  };
}

async function handleGuestWishlists(req, res, db, tail) {
  const guest = await getAuthenticatedGuest(req, db);

  if (req.method === 'GET' && !tail) {
    if (!guest) {
      return sendJson(res, 200, {
        authenticated: false,
        propertyIds: [],
        slugs: [],
        items: [],
      });
    }
    const payload = await fetchGuestWishlistPayload(db, guest.id);
    return sendJson(res, 200, payload);
  }

  if (!guest) {
    return sendJson(res, 401, { error: 'Please sign in to save properties to your wishlist' });
  }

  if (req.method === 'POST' && tail === 'toggle') {
    const body = await readJsonBody(req);
    const prop = await findPropertyByRef(db, body.propertyId || body.slug);
    if (!prop) return sendJson(res, 404, { error: 'Property not found' });

    const existing = await db.wishlist.findUnique({
      where: { guestUserId_propertyId: { guestUserId: guest.id, propertyId: prop.id } },
    });

    let saved = false;
    if (existing) {
      await db.wishlist.delete({
        where: { guestUserId_propertyId: { guestUserId: guest.id, propertyId: prop.id } },
      });
      saved = false;
    } else {
      await db.wishlist.create({
        data: { guestUserId: guest.id, propertyId: prop.id },
      });
      saved = true;
    }

    const payload = await fetchGuestWishlistPayload(db, guest.id);
    return sendJson(res, 200, { saved, ...payload });
  }

  if (req.method === 'POST' && tail === 'sync') {
    const body = await readJsonBody(req);
    const refs = Array.isArray(body.items) ? body.items : [];
    const uniqueRefs = [...new Set(refs.map(r => String(r || '').trim()).filter(Boolean))].slice(0, 50);

    if (uniqueRefs.length > 0) {
      const uuids = uniqueRefs.filter(r => UUID_RE.test(r));
      const slugs = uniqueRefs.filter(r => !UUID_RE.test(r));
      const matched = await db.property.findMany({
        where: {
          status: 'PUBLISHED',
          OR: [
            ...(uuids.length ? [{ id: { in: uuids } }] : []),
            ...(slugs.length ? [{ slug: { in: slugs } }] : []),
          ],
        },
        select: { id: true },
      });

      for (const prop of matched) {
        await db.wishlist.upsert({
          where: { guestUserId_propertyId: { guestUserId: guest.id, propertyId: prop.id } },
          update: {},
          create: { guestUserId: guest.id, propertyId: prop.id },
        });
      }
    }

    const payload = await fetchGuestWishlistPayload(db, guest.id);
    return sendJson(res, 200, payload);
  }

  if (req.method === 'POST' && !tail) {
    const body = await readJsonBody(req);
    const prop = await findPropertyByRef(db, body.propertyId || body.slug);
    if (!prop) return sendJson(res, 404, { error: 'Property not found' });

    await db.wishlist.upsert({
      where: { guestUserId_propertyId: { guestUserId: guest.id, propertyId: prop.id } },
      update: {},
      create: { guestUserId: guest.id, propertyId: prop.id },
    });
    const payload = await fetchGuestWishlistPayload(db, guest.id);
    return sendJson(res, 201, payload);
  }

  if (req.method === 'DELETE' && tail) {
    const prop = await findPropertyByRef(db, decodeURIComponent(tail));
    if (!prop) return sendJson(res, 404, { error: 'Property not found' });

    await db.wishlist.deleteMany({
      where: { guestUserId: guest.id, propertyId: prop.id },
    });
    const payload = await fetchGuestWishlistPayload(db, guest.id);
    return sendJson(res, 200, payload);
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

module.exports = handleGuestWishlists;
