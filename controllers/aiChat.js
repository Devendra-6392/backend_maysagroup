const { sendJson, readJsonBody } = require('../config/http');

async function buildWebsiteContext(db) {
  const now = new Date();
  const todayUtc = new Date(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);

  const [properties, locations, promos, faqs, settings] = await Promise.all([
    db.property.findMany({
      where: {
        status: 'PUBLISHED',
        AND: [
          { OR: [{ availableFrom: null }, { availableFrom: { lte: todayUtc } }] },
          { OR: [{ availableUntil: null }, { availableUntil: { gte: todayUtc } }] },
        ],
      },
      orderBy: [{ isFeatured: 'desc' }, { displayOrder: 'asc' }],
      select: {
        slug: true,
        title: true,
        shortTitle: true,
        basePricePence: true,
        weekendPricePence: true,
        bedrooms: true,
        maxGuests: true,
        checkInTime: true,
        checkOutTime: true,
        instantBook: true,
        freeCancellation: true,
        location: { select: { name: true, slug: true } },
        category: { select: { name: true } },
      },
    }),
    db.location.findMany({
      where: { isActive: true },
      orderBy: { displayOrder: 'asc' },
      select: { name: true, slug: true },
    }),
    db.promoCode.findMany({
      where: {
        isActive: true,
        AND: [
          { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
          { OR: [{ validUntil: null }, { validUntil: { gte: now } }] },
        ],
      },
      select: {
        code: true,
        description: true,
        discountPercent: true,
        discountPence: true,
        minNights: true,
      },
    }),
    db.faq.findMany({
      where: { isPublished: true },
      orderBy: { displayOrder: 'asc' },
      select: { question: true, answer: true, category: true },
    }),
    db.siteSetting.findMany({ select: { key: true, value: true } }),
  ]);

  const settingsMap = Object.fromEntries(settings.map(s => [s.key, s.value]));
  return { properties, locations, promos, faqs, settingsMap };
}

function formatGbp(pence) {
  return `£${Math.round((pence || 0) / 100)}`;
}

async function callGeminiIfConfigured(message, history, context) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  const summary = {
    brand: 'Maysa Group',
    locations: context.locations.map(l => l.name),
    properties: context.properties.map(p => ({
      title: p.shortTitle,
      slug: p.slug,
      location: p.location?.name,
      category: p.category?.name,
      nightlyGbp: Math.round(p.basePricePence / 100),
      bedrooms: p.bedrooms,
      maxGuests: p.maxGuests,
      freeCancellation: p.freeCancellation,
    })),
    promos: context.promos,
    faqs: context.faqs,
    supportEmail: context.settingsMap.support_email || null,
  };

  const contents = [
    ...(Array.isArray(history) ? history.slice(-6) : []).map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(m.text || '') }],
    })),
    { role: 'user', parts: [{ text: message }] },
  ];

  const resp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: {
          parts: [
            {
              text:
                'You are Orion, the warm, intelligent Guest Concierge for Maysa Property (Maysa Group) — a luxury direct-book serviced residence brand in Central London. Introduce yourself as Orion when asked, speak in a refined British hospitality tone, and answer concisely using ONLY this live website catalog data (never invent properties or prices): ' +
                JSON.stringify(summary),
            },
          ],
        },
        contents,
      }),
    }
  );
  if (!resp.ok) return null;
  const data = await resp.json();
  const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  return reply ? reply.trim() : null;
}

function generateGroundedReply(message, context) {
  const q = message.toLowerCase();
  const { properties, locations, promos, faqs, settingsMap } = context;

  const prices = properties.map(p => Math.round(p.basePricePence / 100));
  const minPrice = prices.length ? Math.min(...prices) : 160;
  const maxPrice = prices.length ? Math.max(...prices) : 240;

  // 1. Human support / complaint / refund / urgent
  if (/(human|agent|person|support|reception|staff|manager|complain|help center|help centre|contact)/i.test(q)) {
    return {
      reply:
        'You can chat directly with our 24/7 London Concierge Desk in the Help Centre — our team replies directly from the reception desk. Would you like me to take you there now?',
      suggestedLinks: [
        { label: 'Open Live Support Chat', href: '/help-center#live-chat' },
        { label: 'Concierge Messages', href: '/messages' },
      ],
    };
  }

  // 2. Promo codes / discount / offer
  if (/(promo|discount|coupon|offer|deal|code|cheap)/i.test(q)) {
    if (promos.length === 0) {
      return {
        reply:
          `Maysa Group always offers direct-book savings with zero third-party platform fees. Nightly rates currently start from £${minPrice}/night.`,
        suggestedLinks: [{ label: 'Browse All Stays', href: '/search' }],
      };
    }
    const list = promos
      .map(p => {
        const val = p.discountPercent
          ? `${p.discountPercent}% off`
          : `${formatGbp(p.discountPence)} off`;
        return `• ${p.code} (${val}${p.minNights ? `, ${p.minNights}+ nights` : ''})${p.description ? ` — ${p.description}` : ''}`;
      })
      .join('\n');
    return {
      reply: `Here are our active Maysa Group promo codes you can apply on Cart or Checkout:\n${list}`,
      suggestedLinks: [
        { label: 'Review Cart', href: '/cart' },
        { label: 'Browse Stays', href: '/search' },
      ],
    };
  }

  // 3. Location match
  const matchedLoc = locations.find(
    l => q.includes(l.name.toLowerCase()) || q.includes(l.slug.replace(/-/g, ' '))
  );
  if (matchedLoc) {
    const locProps = properties.filter(p => p.location?.slug === matchedLoc.slug);
    if (locProps.length > 0) {
      const top = locProps.slice(0, 3);
      const lines = top
        .map(
          p =>
            `• ${p.shortTitle} — ${formatGbp(p.basePricePence)}/night (${p.bedrooms === 0 ? 'Studio' : `${p.bedrooms} bed`}, up to ${p.maxGuests} guests)`
        )
        .join('\n');
      return {
        reply: `We have ${locProps.length} managed residence${locProps.length > 1 ? 's' : ''} in ${matchedLoc.name}:\n${lines}`,
        suggestedLinks: top.map(p => ({
          label: `View ${p.shortTitle}`,
          href: `/properties/${p.slug}`,
        })),
      };
    }
  }

  // 4. Budget / bedrooms / studio / guest capacity query
  const priceMatch = q.match(/(?:under|below|max|less than)\s*£?\s*(\d+)/);
  const bedMatch = q.match(/(\d+)\s*(?:bed|bedroom)/);
  const wantsStudio = q.includes('studio');
  if (priceMatch || bedMatch || wantsStudio) {
    let matches = [...properties];
    if (priceMatch) {
      const maxGbp = Number(priceMatch[1]);
      matches = matches.filter(p => Math.round(p.basePricePence / 100) <= maxGbp);
    }
    if (wantsStudio) {
      matches = matches.filter(p => p.bedrooms === 0 || (p.category?.name || '').toLowerCase().includes('studio'));
    } else if (bedMatch) {
      const beds = Number(bedMatch[1]);
      matches = matches.filter(p => p.bedrooms >= beds);
    }

    if (matches.length > 0) {
      const top = matches.slice(0, 3);
      const lines = top
        .map(p => `• ${p.shortTitle} (${p.location?.name}) — ${formatGbp(p.basePricePence)}/night`)
        .join('\n');
      return {
        reply: `Here are the top matching Maysa Group residences (${matches.length} total):\n${lines}`,
        suggestedLinks: [
          ...top.map(p => ({ label: p.shortTitle, href: `/properties/${p.slug}` })),
          { label: 'View Search & Map', href: '/search' },
        ],
      };
    }
    return {
      reply: `I couldn't find an exact match for those filters, but our Central London residences range from £${minPrice} to £${maxPrice}/night. You can explore all options on the Search page.`,
      suggestedLinks: [{ label: 'Explore All Stays', href: '/search' }],
    };
  }

  // 5. Check-in / check-out / cancellation / booking / payment / wishlist / FAQ search
  if (/(check.?in|check.?out|cancel|refund|deposit|luggage|wifi|wi-fi|key|keypad|book|pay)/i.test(q)) {
    const matchedFaq = faqs.find(f =>
      q
        .split(/\s+/)
        .filter(w => w.length > 3)
        .some(w => f.question.toLowerCase().includes(w) || f.answer.toLowerCase().includes(w))
    );
    if (matchedFaq) {
      return {
        reply: `${matchedFaq.question}\n${matchedFaq.answer}`,
        suggestedLinks: [
          { label: 'Visit Help Centre', href: '/help-center' },
          { label: 'Chat with Reception', href: '/help-center#live-chat' },
        ],
      };
    }
    return {
      reply:
        'Check-in is generally from 15:00 with smart keypad self check-in, and check-out is before 11:00. Most Maysa Group direct bookings include free cancellation up to 48 hours prior to arrival and zero platform fees.',
      suggestedLinks: [
        { label: 'Help Centre & FAQs', href: '/help-center' },
        { label: 'My Trips', href: '/trips' },
      ],
    };
  }

  // 6. General overview of Maysa Group website
  const locNames = locations.map(l => l.name).join(', ');
  const contactLine = settingsMap.support_phone
    ? ` Need a human agent? Reach our reception in Help Centre or call ${settingsMap.support_phone}.`
    : ' Need a human agent? Visit our Help Centre for live reception chat.';
  return {
    reply: `Welcome to Maysa Group! We offer ${properties.length} directly managed serviced apartments, studios, and Georgian townhouse suites across ${locNames} — from £${minPrice} to £${maxPrice}/night with zero booking platform fees.${contactLine}`,
    suggestedLinks: [
      { label: 'Explore All Residences', href: '/search' },
      { label: 'Help Centre & Live Support', href: '/help-center' },
    ],
  };
}

async function handleAiChat(req, res, db) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  const body = await readJsonBody(req);
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) {
    return sendJson(res, 400, { error: 'Message is required' });
  }
  if (message.length > 1000) {
    return sendJson(res, 400, { error: 'Message is too long' });
  }

  const context = await buildWebsiteContext(db);
  const geminiReply = await callGeminiIfConfigured(message, body.history, context).catch(
    () => null
  );

  if (geminiReply) {
    return sendJson(res, 200, {
      reply: geminiReply,
      suggestedLinks: [
        { label: 'Explore Stays', href: '/search' },
        { label: 'Help Centre & Live Chat', href: '/help-center#live-chat' },
      ],
      quickPrompts: [
        'Properties in Oxford Street',
        'Any active promo codes?',
        'Check-in & cancellation policy',
        'Talk to live support',
      ],
    });
  }

  const fallback = generateGroundedReply(message, context);
  return sendJson(res, 200, {
    ...fallback,
    quickPrompts: [
      'Tell me about Maysa Group',
      'Stays in Marylebone',
      'Any active promo codes?',
      'Check-in & cancellation info',
    ],
  });
}

module.exports = handleAiChat;
