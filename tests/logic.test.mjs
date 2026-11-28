import test from 'node:test';
import assert from 'node:assert/strict';

import {
  analytics,
  autoSlug,
  createLink,
  createRegistry,
  createRng,
  dayIndexToMinutes,
  DEDUP_WINDOW_MINUTES,
  hashString,
  ingestClicks,
  isValidSlug,
  LinkError,
  resolveLink,
  simulateClicks,
} from '../src/logic.js';

const NOW = '2026-11-28T12:00:00Z';

function registryWith(...specs) {
  const registry = createRegistry();
  const links = specs.map((spec) => createLink(spec, registry));
  return { registry, links };
}

/* ---------------------------------------------------------------- */
/* Slug validation                                                   */
/* ---------------------------------------------------------------- */

test('slug validation accepts and rejects the documented shapes', () => {
  const accepted = ['abc', 'launch-2026', 'a1b', 'x'.repeat(40), 'spring-sale-2'];
  const rejected = [
    ['ABC', 'uppercase'],
    ['has space', 'space'],
    ['ab', 'too short'],
    ['-leading', 'leading hyphen'],
    ['trailing-', 'trailing hyphen'],
    ['x'.repeat(41), 'too long'],
    ['under_score', 'underscore'],
    ['dot.dot', 'dot'],
    ['', 'empty'],
    [null, 'null'],
    [12345, 'number'],
  ];

  for (const slug of accepted) {
    assert.equal(isValidSlug(slug), true, `expected "${slug}" to be valid`);
  }
  for (const [slug, reason] of rejected) {
    assert.equal(isValidSlug(slug), false, `expected ${reason} to be invalid`);
  }
});

test('a custom slug is registered and readable', () => {
  const { registry } = registryWith({ url: 'https://example.com/spring', slug: 'spring-sale' });
  assert.equal(registry.links['spring-sale'].url, 'https://example.com/spring');
  assert.equal(registry.links['spring-sale'].rotatingTraffic, false);
});

test('collisions on a custom slug throw a structured error', () => {
  const registry = createRegistry();
  createLink({ url: 'https://example.com/a', slug: 'taken' }, registry);
  assert.throws(
    () => createLink({ url: 'https://example.com/b', slug: 'taken' }, registry),
    (error) => error instanceof LinkError && error.code === 'SLUG_TAKEN',
  );
});

test('urls other than http and https are rejected', () => {
  const invalid = [
    'ftp://example.com/file',
    'javascript:alert(1)',
    'example.com/no-protocol',
    'https://',
    'https://example',
    'https://exa mple.com',
    '',
    null,
  ];
  for (const url of invalid) {
    assert.throws(
      () => createLink({ url }),
      (error) => error instanceof LinkError && error.code === 'INVALID_URL',
      `expected ${String(url)} to be rejected`,
    );
  }
  assert.doesNotThrow(() => createLink({ url: 'http://example.com/ok' }));
});

/* ---------------------------------------------------------------- */
/* Auto slugs                                                        */
/* ---------------------------------------------------------------- */

test('auto slugs are deterministic for the same url and counter', () => {
  const first = createLink({ url: 'https://acme.example.com/launch' }, createRegistry());
  const second = createLink({ url: 'https://acme.example.com/launch' }, createRegistry());
  assert.equal(first.slug, second.slug);
  assert.equal(first.slug, autoSlug('https://acme.example.com/launch', 1));
  assert.equal(first.generated, true);
  assert.equal(isValidSlug(first.slug), true);
});

test('1000 auto slugs are unique and all valid', () => {
  const registry = createRegistry();
  const seen = new Set();
  for (let i = 0; i < 1000; i++) {
    const link = createLink({ url: 'https://example.com/page' }, registry);
    assert.equal(isValidSlug(link.slug), true, `invalid generated slug: ${link.slug}`);
    seen.add(link.slug);
  }
  assert.equal(seen.size, 1000);
  assert.equal(Object.keys(registry.links).length, 1000);
});

/* ---------------------------------------------------------------- */
/* Expiry                                                            */
/* ---------------------------------------------------------------- */

test('expiry holds right up to the boundary and fails at it', () => {
  const { registry } = registryWith({
    url: 'https://example.com/offer',
    slug: 'offer',
    expiresAt: '2026-12-01T00:00:00Z',
  });

  const before = resolveLink(registry, 'offer', {
    now: '2026-11-30T23:59:00Z',
    clickSequence: 1,
  });
  assert.equal(before, 'https://example.com/offer');

  const atBoundary = resolveLink(registry, 'offer', {
    now: '2026-12-01T00:00:00Z',
    clickSequence: 1,
  });
  assert.equal(atBoundary, null);

  const after = resolveLink(registry, 'offer', {
    now: '2026-12-02T08:00:00Z',
    clickSequence: 1,
  });
  assert.equal(after, null);
});

test('unknown slugs resolve to null instead of throwing', () => {
  const { registry } = registryWith({ url: 'https://example.com/a', slug: 'known' });
  assert.equal(resolveLink(registry, 'missing', { now: NOW }), null);
});

/* ---------------------------------------------------------------- */
/* Weighted rotation                                                 */
/* ---------------------------------------------------------------- */

test('weighted rotation respects a 70/30 split within 3 points', () => {
  const { registry } = registryWith({
    url: 'https://example.com/default',
    slug: 'split',
    destinations: [
      { url: 'https://example.com/a', weight: 70 },
      { url: 'https://example.com/b', weight: 30 },
    ],
  });

  const counts = { a: 0, b: 0 };
  const runs = 2000;
  for (let sequence = 0; sequence < runs; sequence++) {
    const destination = resolveLink(registry, 'split', { now: NOW, clickSequence: sequence });
    if (destination === 'https://example.com/a') counts.a += 1;
    if (destination === 'https://example.com/b') counts.b += 1;
  }

  assert.equal(counts.a + counts.b, runs);
  const shareA = counts.a / runs;
  assert.ok(Math.abs(shareA - 0.7) <= 0.03, `share of A was ${shareA.toFixed(4)}`);
  const shareB = counts.b / runs;
  assert.ok(Math.abs(shareB - 0.3) <= 0.03, `share of B was ${shareB.toFixed(4)}`);
});

test('rotation is replayable for a given click sequence', () => {
  const { registry } = registryWith({
    url: 'https://example.com/default',
    slug: 'replay',
    destinations: [
      { url: 'https://example.com/a', weight: 50 },
      { url: 'https://example.com/b', weight: 50 },
    ],
  });

  const first = [];
  const second = [];
  for (let sequence = 0; sequence < 50; sequence++) {
    first.push(resolveLink(registry, 'replay', { now: NOW, clickSequence: sequence }));
    second.push(resolveLink(registry, 'replay', { now: NOW, clickSequence: sequence }));
  }
  assert.deepEqual(first, second);
  assert.ok(first.includes('https://example.com/a'));
  assert.ok(first.includes('https://example.com/b'));
});

test('a single destination link always resolves to its url', () => {
  const { registry } = registryWith({ url: 'https://example.com/only', slug: 'single' });
  for (let sequence = 0; sequence < 20; sequence++) {
    assert.equal(
      resolveLink(registry, 'single', { now: NOW, clickSequence: sequence }),
      'https://example.com/only',
    );
  }
});

/* ---------------------------------------------------------------- */
/* Deduplication                                                     */
/* ---------------------------------------------------------------- */

test('dedup drops a repeat at 29 minutes and keeps one at 31 minutes', () => {
  const link = { slug: 'dedupe' };
  const base = { referrer: 'google', device: 'mobile', country: 'US' };
  const result = ingestClicks(link, [
    { ...base, ts: 600, day: 0 },
    { ...base, ts: 629, day: 0 },
    { ...base, ts: 631, day: 0 },
  ]);

  assert.equal(DEDUP_WINDOW_MINUTES, 30);
  assert.equal(result.kept, 2);
  assert.equal(result.dropped, 1);
  assert.deepEqual(
    result.clicks.map((click) => click.ts),
    [600, 631],
  );
});

test('dedup keeps clicks exactly one window apart', () => {
  const link = { slug: 'boundary' };
  const base = { referrer: 'direct', device: 'desktop', country: 'GB' };
  const result = ingestClicks(link, [
    { ...base, ts: 100, day: 0 },
    { ...base, ts: 130, day: 0 },
  ]);
  assert.equal(result.kept, 2);
  assert.equal(result.dropped, 0);
});

test('dedup treats a different device, country or referrer as a new click', () => {
  const link = { slug: 'identity' };
  const result = ingestClicks(link, [
    { ts: 0, day: 0, referrer: 'google', device: 'mobile', country: 'US' },
    { ts: 1, day: 0, referrer: 'google', device: 'desktop', country: 'US' },
    { ts: 2, day: 0, referrer: 'google', device: 'mobile', country: 'AE' },
    { ts: 3, day: 0, referrer: 'twitter', device: 'mobile', country: 'US' },
    { ts: 4, day: 0, referrer: 'google', device: 'mobile', country: 'US' },
  ]);
  assert.equal(result.kept, 4);
  assert.equal(result.dropped, 1);
});

test('dedup result does not depend on delivery order', () => {
  const link = { slug: 'order' };
  const clicks = [
    { ts: 900, day: 0, referrer: 'google', device: 'mobile', country: 'US' },
    { ts: 100, day: 0, referrer: 'google', device: 'mobile', country: 'US' },
    { ts: 120, day: 0, referrer: 'google', device: 'mobile', country: 'US' },
  ];
  const forward = ingestClicks(link, clicks);
  const reversed = ingestClicks(link, [...clicks].reverse());
  assert.equal(forward.kept, 2);
  assert.equal(reversed.kept, 2);
  assert.deepEqual(
    forward.clicks.map((click) => click.ts),
    reversed.clicks.map((click) => click.ts),
  );
});

/* ---------------------------------------------------------------- */
/* Analytics                                                         */
/* ---------------------------------------------------------------- */

function fixtureClicks() {
  return [
    { ts: 600, day: 0, referrer: 'google', device: 'mobile', country: 'US', isQr: false },
    { ts: 900, day: 0, referrer: 'google', device: 'desktop', country: 'US', isQr: false },
    { ts: 120, day: 1, referrer: 'twitter', device: 'mobile', country: 'AE', isQr: true },
    { ts: 90, day: 2, referrer: 'direct', device: 'desktop', country: 'AE', isQr: false },
    { ts: 95, day: 2, referrer: 'newsletter', device: 'tablet', country: 'DE', isQr: false },
  ];
}

test('analytics aggregations are exact on a five click fixture', () => {
  const report = analytics(fixtureClicks(), { impressions: 50, topReferrers: 10 });

  assert.equal(report.totalClicks, 5);
  assert.deepEqual(report.clicksByDay, [2, 1, 2]);
  assert.deepEqual(report.referrerCounts, {
    google: 2,
    twitter: 1,
    direct: 1,
    newsletter: 1,
  });
  assert.deepEqual(report.clicksByReferrer, [
    { referrer: 'google', clicks: 2 },
    { referrer: 'direct', clicks: 1 },
    { referrer: 'newsletter', clicks: 1 },
    { referrer: 'twitter', clicks: 1 },
  ]);
  assert.deepEqual(report.clicksByDevice, { desktop: 2, mobile: 2, tablet: 1 });
  assert.deepEqual(report.peakDay, { day: 0, clicks: 2 });
  assert.equal(report.averageClicksPerDay, 5 / 3);
});

test('clicksByReferrer honours the top N limit', () => {
  const report = analytics(fixtureClicks(), { topReferrers: 2 });
  assert.equal(report.clicksByReferrer.length, 2);
  assert.equal(report.clicksByReferrer[0].referrer, 'google');
  assert.equal(report.clicksByReferrer[0].clicks, 2);
});

test('qrShare is the qr fraction of all clicks', () => {
  const report = analytics(fixtureClicks());
  assert.equal(report.qrClicks, 1);
  assert.equal(report.qrShare, 0.2);

  const empty = analytics([]);
  assert.equal(empty.qrShare, 0);
  assert.equal(empty.totalClicks, 0);
  assert.equal(empty.peakDay, null);
});

test('ctr is null without impressions and exact with them', () => {
  const without = analytics(fixtureClicks());
  assert.equal(without.ctr, null);

  const withImpressions = analytics(fixtureClicks(), { impressions: 50 });
  assert.equal(withImpressions.ctr, 0.1);

  const zeroImpressions = analytics(fixtureClicks(), { impressions: 0 });
  assert.equal(zeroImpressions.ctr, null);

  const emptyWithImpressions = analytics([], { impressions: 100 });
  assert.equal(emptyWithImpressions.ctr, 0);
});

test('device shares sum to one for a non empty click set', () => {
  const report = analytics(fixtureClicks());
  const total = Object.values(report.deviceShares).reduce((sum, value) => sum + value, 0);
  assert.ok(Math.abs(total - 1) < 1e-12);
  assert.equal(report.deviceShares.tablet, 0.2);
});

/* ---------------------------------------------------------------- */
/* Simulation                                                        */
/* ---------------------------------------------------------------- */

test('seeded simulation shows the planted newsletter spike', () => {
  const rng = createRng(424242);
  const clicks = simulateClicks(rng, { slug: 'spring-launch' }, { days: 14, baseRate: 30 });

  assert.ok(clicks.length > 300, `expected a few hundred clicks, got ${clicks.length}`);

  const report = analytics(clicks, { topReferrers: 6 });
  assert.equal(report.clicksByReferrer[0].referrer, 'newsletter');
  assert.ok(report.clicksByReferrer[0].clicks > 100);

  const newsletterOnDayThree = clicks.filter(
    (click) => click.day === 3 && click.referrer === 'newsletter',
  );
  const newsletterOnDayTwo = clicks.filter(
    (click) => click.day === 2 && click.referrer === 'newsletter',
  );
  assert.ok(newsletterOnDayThree.length > newsletterOnDayTwo.length * 3);
});

test('simulation has a mobile majority and plausible qr share', () => {
  const rng = createRng(7);
  const clicks = simulateClicks(rng, { slug: 'mobile-first' }, { days: 14, baseRate: 25 });
  const report = analytics(clicks);

  assert.ok(report.clicksByDevice.mobile / report.totalClicks > 0.5);
  assert.ok(report.qrShare > 0.1 && report.qrShare < 0.2);
  assert.equal(report.clicksByDay.length, 14);
  assert.ok(report.clicksByDay.every((count) => count > 0));
});

test('the same seed always produces the same click stream', () => {
  const first = simulateClicks(createRng(99), { slug: 'repeatable' }, { days: 7, baseRate: 12 });
  const second = simulateClicks(createRng(99), { slug: 'repeatable' }, { days: 7, baseRate: 12 });
  assert.deepEqual(first, second);
  assert.equal(hashString('repeatable'), hashString('repeatable'));
});

test('simulation validates its inputs', () => {
  assert.throws(
    () => simulateClicks(null, { slug: 'x' }, { days: 3, baseRate: 5 }),
    (error) => error instanceof LinkError && error.code === 'INVALID_RNG',
  );
  assert.throws(
    () => simulateClicks(createRng(1), { slug: 'x' }, { days: 0, baseRate: 5 }),
    (error) => error instanceof LinkError && error.code === 'INVALID_DAYS',
  );
});

/* ---------------------------------------------------------------- */
/* Determinism guard                                                 */
/* ---------------------------------------------------------------- */

test('no logic path reaches for Math.random', () => {
  const original = Math.random;
  Math.random = () => {
    throw new Error('Math.random must not be used');
  };
  try {
    const { registry } = registryWith({ url: 'https://example.com/no-random', slug: 'no-random' });
    const clicks = simulateClicks(createRng(5), { slug: 'no-random' }, { days: 5, baseRate: 10 });
    const ingested = ingestClicks(registry.links['no-random'], clicks);
    const report = analytics(ingested.clicks, { impressions: 500 });
    assert.ok(report.totalClicks > 0);
    assert.equal(typeof resolveLink(registry, 'no-random', { now: NOW, clickSequence: 3 }), 'string');
    assert.equal(dayIndexToMinutes(3), 4320);
  } finally {
    Math.random = original;
  }
});