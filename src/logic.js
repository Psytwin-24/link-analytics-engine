/**
 * link-analytics-engine
 * Pure domain logic for short links, weighted A/B rotation and click analytics.
 *
 * Conventions
 * -----------
 * Time inside analytics is stored in whole minutes. A click timestamp can be:
 *   - a number of minutes since the Unix epoch,
 *   - an ISO date / datetime string, which is parsed and floored to minutes, or
 *   - a minute offset paired with an explicit `day` index (day 0 is the first
 *     day of the campaign), which is how the simulator and the fixtures emit
 *     events: { day: 2, ts: 570 } means day 2 at 09:30.
 * Day 0 is the first day of a campaign, so the day index of a click is
 * floor(minutes / 1440).
 *
 * Every function that needs randomness takes a seeded generator created with
 * createRng(). Nothing here calls Math.random, so runs are reproducible.
 */

export const MINUTES_PER_DAY = 1440;
export const DEDUP_WINDOW_MINUTES = 30;
export const SLUG_MIN_LENGTH = 3;
export const SLUG_MAX_LENGTH = 40;

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;
const DEVICES = ['desktop', 'mobile', 'tablet'];
// Numeric expiresAt values below this are read as day indexes rather than
// epoch milliseconds, because any real 21st century epoch is far larger.
const DAY_INDEX_MS_LIMIT = 1000000;

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export class LinkError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LinkError';
    this.code = code;
  }
}

/* ------------------------------------------------------------------ */
/* Deterministic primitives                                            */
/* ------------------------------------------------------------------ */

/**
 * FNV-1a followed by an avalanche finalizer. The finalizer matters: without it
 * sequential inputs such as "slug:1", "slug:2" keep neighbouring bits and a
 * weighted pick would drift away from the requested split.
 */
export function hashString(input) {
  const text = String(input);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 2246822507);
  h ^= h >>> 13;
  h = Math.imul(h, 3266489909);
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * mulberry32: 32 bit seed in, uniform float in [0, 1) out. Small, fast and
 * identical on every platform, which is what makes the demo reproducible.
 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Stable seeded generator, useful for tests and the browser demo. */
export function createRng(seed = 1) {
  const next = mulberry32(seed);
  return {
    next,
    /** Float in [min, max). */
    float(min, max) {
      return min + next() * (max - min);
    },
    /** Integer in [min, max] inclusive. */
    int(min, max) {
      return min + Math.floor(next() * (max - min + 1));
    },
    /** Picks an item using the supplied relative weights. */
    weighted(items) {
      const total = items.reduce((sum, item) => sum + item.weight, 0);
      let target = next() * total;
      for (const item of items) {
        target -= item.weight;
        if (target < 0) return item.value;
      }
      return items[items.length - 1].value;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Time helpers                                                        */
/* ------------------------------------------------------------------ */

export function toMinutes(ts) {
  if (ts == null) return 0;
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return Math.floor(ts);
  }
  if (ts instanceof Date) return Math.floor(ts.getTime() / 60000);
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    if (Number.isNaN(parsed)) {
      throw new LinkError('INVALID_TIMESTAMP', `Cannot parse timestamp: ${ts}`);
    }
    return Math.floor(parsed / 60000);
  }
  throw new LinkError('INVALID_TIMESTAMP', `Unsupported timestamp: ${String(ts)}`);
}

export function dayIndexOf(ts) {
  return Math.floor(toMinutes(ts) / MINUTES_PER_DAY);
}

/** Converts a campaign day index to a minute timestamp (start of that day). */
export function dayIndexToMinutes(day) {
  return Math.floor(day) * MINUTES_PER_DAY;
}

function toMilliseconds(value) {
  if (value == null) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 && value < DAY_INDEX_MS_LIMIT
      ? value * MINUTES_PER_DAY * 60000
      : value;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) {
      throw new LinkError('INVALID_EXPIRY', `Cannot parse expiresAt: ${value}`);
    }
    return parsed;
  }
  throw new LinkError('INVALID_EXPIRY', 'expiresAt must be an ISO string, Date or epoch ms');
}

/* ------------------------------------------------------------------ */
/* URL and slug validation                                             */
/* ------------------------------------------------------------------ */

export function isHttpUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  if (/\s/.test(value)) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (!parsed.hostname || !parsed.hostname.includes('.')) return false;
  return true;
}

export function isValidSlug(slug) {
  if (typeof slug !== 'string') return false;
  if (slug.length < SLUG_MIN_LENGTH || slug.length > SLUG_MAX_LENGTH) return false;
  if (!SLUG_PATTERN.test(slug)) return false;
  if (slug.startsWith('-') || slug.endsWith('-')) return false;
  return true;
}

/**
 * Readable, collision free auto slug: a host token plus a base36 counter.
 * The counter lives on the registry so a single registry never hands out the
 * same slug twice.
 */
export function autoSlug(url, counter) {
  let host = '';
  try {
    host = new URL(url).hostname.replace(/^www\./, '');
  } catch {
    host = 'link';
  }
  const token = host
    .split('.')[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'link';
  const suffix = counter.toString(36);
  const room = SLUG_MAX_LENGTH - suffix.length - 1;
  const base = token.slice(0, Math.max(1, room)).replace(/-+$/g, '') || 'link';
  const candidate = `${base}-${suffix}`;
  return candidate.length < SLUG_MIN_LENGTH ? `link-${suffix}` : candidate;
}

/* ------------------------------------------------------------------ */
/* Registry and links                                                  */
/* ------------------------------------------------------------------ */

export function createRegistry() {
  return { links: Object.create(null), counter: 1 };
}

function normalizeDestinations(spec, url) {
  const raw = spec.destinations;
  if (raw == null) {
    return [{ url, weight: 1 }];
  }
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length === 0) {
    throw new LinkError('NO_DESTINATIONS', 'destinations must contain at least one entry');
  }
  const normalized = list.map((entry, index) => {
    const value = typeof entry === 'string' ? { url: entry } : entry;
    if (!value || typeof value !== 'object') {
      throw new LinkError('INVALID_DESTINATION', `Destination ${index} is not an object`);
    }
    if (!isHttpUrl(value.url)) {
      throw new LinkError('INVALID_URL', `Destination ${index} is not a valid http(s) url`);
    }
    const weight = value.weight == null ? 1 : Number(value.weight);
    if (!Number.isFinite(weight) || weight <= 0) {
      throw new LinkError('INVALID_WEIGHT', `Destination ${index} has an invalid weight`);
    }
    return { url: value.url, weight };
  });
  return normalized;
}

/**
 * Creates and registers a link. Pass a registry to get collision detection and
 * a shared auto-slug counter; without one a private registry is used.
 */
export function createLink(spec = {}, registry = createRegistry()) {
  if (typeof spec.url !== 'string' || !isHttpUrl(spec.url)) {
    throw new LinkError('INVALID_URL', 'url must be a valid http(s) url, for example https://example.com/page');
  }

  let slug = spec.slug;
  let generated = false;
  if (slug == null || slug === '') {
    slug = autoSlug(spec.url, registry.counter);
    generated = true;
    // Extremely unlikely, but keep the guarantee explicit.
    while (registry.links[slug]) {
      registry.counter += 1;
      slug = autoSlug(spec.url, registry.counter);
    }
  } else {
    if (typeof slug !== 'string' || !isValidSlug(slug)) {
      throw new LinkError(
        'INVALID_SLUG',
        'slug must be 3 to 40 chars of lowercase letters, digits and hyphens, with no leading or trailing hyphen',
      );
    }
    if (registry.links[slug]) {
      throw new LinkError('SLUG_TAKEN', `slug "${slug}" is already registered`);
    }
  }

  const expiresAt = spec.expiresAt == null ? null : toMilliseconds(spec.expiresAt);
  if (expiresAt != null && !Number.isFinite(expiresAt)) {
    throw new LinkError('INVALID_EXPIRY', 'expiresAt must be a finite point in time');
  }

  const destinations = normalizeDestinations(spec, spec.url);
  const link = {
    slug,
    url: spec.url,
    destinations,
    rotatingTraffic: destinations.length > 1,
    expiresAt,
    createdAt: spec.createdAt == null ? null : toMilliseconds(spec.createdAt),
    generated,
  };

  registry.links[slug] = link;
  registry.counter += 1;
  return link;
}

export function getLink(registry, slug) {
  return registry.links[slug] || null;
}

/* ------------------------------------------------------------------ */
/* Resolution                                                          */
/* ------------------------------------------------------------------ */

/**
 * Picks a destination for one click.
 *
 * Returns the destination url, or null when the slug is unknown or the link has
 * expired at context.now. A/B rotation uses hash(slug + ":" + clickSequence)
 * instead of random numbers, so the same click sequence always produces the
 * same split and the decision can be replayed in an audit.
 */
export function resolveLink(registry, slug, context = {}) {
  const link = registry.links[slug];
  if (!link) return null;

  const now = context.now == null ? Date.now() : toMilliseconds(context.now);
  if (link.expiresAt != null && now >= link.expiresAt) return null;

  const sequence = Number.isFinite(context.clickSequence) ? context.clickSequence : 0;
  const destinations = link.destinations;
  if (destinations.length === 1) return destinations[0].url;

  const totalWeight = destinations.reduce((sum, entry) => sum + entry.weight, 0);
  const point = (hashString(`${link.slug}:${sequence}`) / 4294967296) * totalWeight;
  let cumulative = 0;
  for (const entry of destinations) {
    cumulative += entry.weight;
    if (point < cumulative) return entry.url;
  }
  return destinations[destinations.length - 1].url;
}

/* ------------------------------------------------------------------ */
/* Click ingestion                                                     */
/* ------------------------------------------------------------------ */

function normalizeClick(click, index) {
  if (!click || typeof click !== 'object') {
    throw new LinkError('INVALID_CLICK', `Click ${index} is not an object`);
  }
  const device = click.device == null ? 'desktop' : click.device;
  if (!DEVICES.includes(device)) {
    throw new LinkError('INVALID_DEVICE', `Click ${index} has unsupported device "${device}"`);
  }
  const hasDay = Number.isInteger(click.day);
  const minutes = hasDay && typeof click.ts === 'number' && Math.abs(click.ts) < MINUTES_PER_DAY
    ? click.day * MINUTES_PER_DAY + Math.max(0, Math.floor(click.ts))
    : toMinutes(click.ts);
  return {
    ts: minutes,
    day: hasDay ? click.day : Math.floor(minutes / MINUTES_PER_DAY),
    referrer: click.referrer == null || click.referrer === '' ? 'direct' : String(click.referrer),
    device,
    country: click.country == null ? 'unknown' : String(click.country).toUpperCase(),
    isQr: Boolean(click.isQr),
  };
}

/**
 * Drops double fired clicks.
 *
 * A click with the same (device, referrer, country) triple that lands less than
 * DEDUP_WINDOW_MINUTES (30) after the previously kept click from that triple is
 * treated as a duplicate event and discarded. Clicks exactly 30 minutes apart
 * are kept, which is the documented boundary. Input is read in chronological
 * order so the result does not depend on delivery order.
 */
export function ingestClicks(link, clicks = []) {
  const slug = link && link.slug ? link.slug : 'unknown';
  const ordered = clicks
    .map((click, index) => ({ click, index }))
    .map((item) => ({ ...item, normalized: normalizeClick(item.click, item.index) }))
    .sort((a, b) => a.normalized.ts - b.normalized.ts || a.index - b.index);

  const lastKept = new Map();
  const kept = [];
  const droppedClicks = [];

  for (const item of ordered) {
    const click = item.normalized;
    const key = `${slug}|${click.device}|${click.referrer}|${click.country}`;
    const previous = lastKept.get(key);
    if (previous != null && click.ts - previous < DEDUP_WINDOW_MINUTES) {
      droppedClicks.push(click);
      continue;
    }
    lastKept.set(key, click.ts);
    kept.push(click);
  }

  return {
    kept: kept.length,
    dropped: droppedClicks.length,
    clicks: kept,
    droppedClicks,
    windowMinutes: DEDUP_WINDOW_MINUTES,
  };
}

/* ------------------------------------------------------------------ */
/* Analytics                                                           */
/* ------------------------------------------------------------------ */

/**
 * Aggregates a click list. Everything is computed from the clicks themselves,
 * so the numbers cannot drift from the raw events.
 *
 * impressions is optional. Without it ctr is null rather than 0, because a 0
 * click-through rate and "we never measured impressions" are different facts.
 */
export function analytics(clicks = [], options = {}) {
  const { impressions = null, topReferrers = 5 } = options;
  const total = clicks.length;

  const byReferrer = new Map();
  const byDevice = { desktop: 0, mobile: 0, tablet: 0 };
  let qrClicks = 0;
  let maxDay = -1;

  for (const click of clicks) {
    const day = click.day != null ? click.day : dayIndexOf(click.ts);
    if (day > maxDay) maxDay = day;
    const referrer = click.referrer || 'direct';
    byReferrer.set(referrer, (byReferrer.get(referrer) || 0) + 1);
    const device = click.device || 'desktop';
    byDevice[device] = (byDevice[device] || 0) + 1;
    if (click.isQr) qrClicks += 1;
  }

  const clicksByDay = new Array(Math.max(0, maxDay + 1)).fill(0);
  for (const click of clicks) {
    const day = click.day != null ? click.day : dayIndexOf(click.ts);
    clicksByDay[day] += 1;
  }

  const clicksByReferrer = [...byReferrer.entries()]
    .map(([referrer, count]) => ({ referrer, clicks: count }))
    .sort((a, b) => b.clicks - a.clicks || a.referrer.localeCompare(b.referrer))
    .slice(0, topReferrers);

  let peakDay = null;
  clicksByDay.forEach((count, day) => {
    if (peakDay == null || count > peakDay.clicks) peakDay = { day, clicks: count };
  });

  const qrShare = total === 0 ? 0 : qrClicks / total;
  const ctr = impressions == null || impressions <= 0 ? null : total / impressions;

  return {
    totalClicks: total,
    clicksByDay,
    clicksByReferrer,
    referrerCounts: Object.fromEntries(byReferrer),
    clicksByDevice: byDevice,
    deviceShares: Object.fromEntries(
      Object.entries(byDevice).map(([device, count]) => [device, total === 0 ? 0 : count / total]),
    ),
    qrClicks,
    qrShare,
    impressions,
    ctr,
    peakDay,
    averageClicksPerDay: clicksByDay.length === 0 ? 0 : total / clicksByDay.length,
  };
}

/* ------------------------------------------------------------------ */
/* Simulation                                                          */
/* ------------------------------------------------------------------ */

const WEEKDAY_FACTOR = [1.05, 1.12, 1.08, 1.0, 0.9, 0.78, 0.72]; // Mon..Sun
const REFERRER_MIX = [
  { value: 'google', weight: 34 },
  { value: 'direct', weight: 22 },
  { value: 'twitter', weight: 16 },
  { value: 'linkedin', weight: 11 },
  { value: 'reddit', weight: 9 },
  { value: 'newsletter', weight: 8 },
];
const COUNTRY_MIX = [
  { value: 'US', weight: 34 },
  { value: 'GB', weight: 18 },
  { value: 'AE', weight: 14 },
  { value: 'DE', weight: 12 },
  { value: 'IN', weight: 12 },
  { value: 'BR', weight: 10 },
];
const DEVICE_MIX = [
  { value: 'mobile', weight: 62 },
  { value: 'desktop', weight: 31 },
  { value: 'tablet', weight: 7 },
];

/** A business hours shape: quiet overnight, two soft peaks. */
function minuteOfDay(rng) {
  const hourWeights = [1, 1, 1, 1, 1, 2, 3, 5, 8, 10, 11, 11, 10, 9, 9, 10, 11, 10, 8, 6, 5, 4, 3, 2];
  const total = hourWeights.reduce((a, b) => a + b, 0);
  let roll = rng.float(0, total);
  let hour = 0;
  for (let i = 0; i < hourWeights.length; i++) {
    roll -= hourWeights[i];
    if (roll < 0) {
      hour = i;
      break;
    }
  }
  return hour * 60 + rng.int(0, 59);
}

/**
 * Builds a synthetic click stream for a link.
 *
 * Shape of the signal: weekday uplift (Tuesday and Wednesday strongest,
 * weekends weakest), a mobile majority, and one planted newsletter spike on day
 * index 3 so a reader can confirm the referral report reacts to a known event.
 * All numbers come from the caller's seeded rng.
 */
export function simulateClicks(rng, link, options = {}) {
  const { days = 14, baseRate = 24, startWeekday = 1 } = options;
  if (!rng || typeof rng.next !== 'function') {
    throw new LinkError('INVALID_RNG', 'simulateClicks needs a seeded generator from createRng()');
  }
  if (!Number.isInteger(days) || days <= 0) {
    throw new LinkError('INVALID_DAYS', 'days must be a positive integer');
  }
  if (!Number.isFinite(baseRate) || baseRate <= 0) {
    throw new LinkError('INVALID_RATE', 'baseRate must be a positive number');
  }

  const slug = link && link.slug ? link.slug : 'link';
  // Stable per link personality so two links never look identical.
  const personality = 0.85 + (hashString(slug) % 1000) / 1000 * 0.3;
  const clicks = [];
  const spikeDay = 3;

  for (let day = 0; day < days; day++) {
    const weekday = (startWeekday + day) % 7;
    const baseline = baseRate * WEEKDAY_FACTOR[weekday] * personality;
    const count = Math.max(0, Math.round(baseline * rng.float(0.82, 1.18)));

    for (let i = 0; i < count; i++) {
      clicks.push({
        ts: day * MINUTES_PER_DAY + minuteOfDay(rng),
        day,
        referrer: rng.weighted(REFERRER_MIX),
        device: rng.weighted(DEVICE_MIX),
        country: rng.weighted(COUNTRY_MIX),
        isQr: rng.next() < 0.14,
      });
    }

    if (day === spikeDay) {
      const spikeSize = Math.max(40, Math.round(baseline * 4));
      for (let i = 0; i < spikeSize; i++) {
        clicks.push({
          ts: day * MINUTES_PER_DAY + 9 * 60 + rng.int(0, 150),
          day,
          referrer: 'newsletter',
          device: rng.weighted(DEVICE_MIX),
          country: rng.weighted(COUNTRY_MIX),
          isQr: rng.next() < 0.2,
        });
      }
    }
  }

  clicks.sort((a, b) => a.ts - b.ts);
  return clicks;
}

/** Convenience: simulated impressions for a CTR denominator. */
export function simulateImpressions(rng, clicks, options = {}) {
  const { multiplier = 9 } = options;
  const total = clicks.length;
  return Math.max(total, Math.round(total * multiplier * rng.float(0.9, 1.1)));
}