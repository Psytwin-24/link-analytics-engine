# Link Analytics Engine

A short-link engine with click analytics, plain ES modules, no dependencies, no build step. It covers the unglamorous part of link management: turning raw click events into numbers that survive scrutiny.

It supports weighted A/B rotation, expiry windows, a 30 minute duplicate window, referral and device breakdowns, QR share, and a click-through rate that stays null when impressions were never measured. Everything is computed from the events themselves.

## What the tests enforce

- A repeat click from the same device, referrer and country inside 30 minutes is dropped, so a
  double-firing pixel or a refresh loop does not inflate the report. Clicks exactly 30 minutes
  apart are kept, which is the documented boundary.
- CTR is `null` when impressions were not measured. Zero and unknown are different facts, and the
  API keeps them apart.
- Rotation is a hash of slug and click sequence, not a random call. The same sequence replays to
  the same destination, so any past split can be audited after the fact.
- There is no `Math.random` in the logic. Every generated click comes from a seeded mulberry32
  generator, and one test fails the build if a code path reaches for the global.

## Run it

Requires Node 20 or newer. There is nothing to install.

```sh
npm test
```

Open the browser demo directly from the repository root:

```sh
open index.html
```

Or serve it if your browser blocks module imports from `file://`:

```sh
python3 -m http.server 8080
```

Then visit `http://localhost:8080`.

## API

```js
import {
  createRegistry,
  createLink,
  resolveLink,
  ingestClicks,
  analytics,
  createRng,
  simulateClicks,
} from './src/logic.js';

const registry = createRegistry();

const link = createLink({
  url: 'https://example.com/webinar',
  slug: 'webinar-rsvp',
  destinations: [
    { url: 'https://example.com/webinar?variant=a', weight: 50 },
    { url: 'https://example.com/webinar?variant=b', weight: 30 },
    { url: 'https://example.com/webinar?variant=c', weight: 20 },
  ],
}, registry);

// Resolution is pure and replayable.
resolveLink(registry, link.slug, { now: Date.now(), clickSequence: 42 });

const clicks = simulateClicks(createRng(7), link, { days: 14, baseRate: 30 });
const ingested = ingestClicks(link, clicks);
const report = analytics(ingested.clicks, { impressions: 4000 });

console.log(ingested.kept, ingested.dropped, report.ctr, report.peakDay);
```

### createLink(spec, registry)

Validates an `http` or `https` URL, then registers a link. A custom slug must be 3 to 40 characters
of lowercase letters, digits and hyphens, with no leading or trailing hyphen, and must not collide
with an existing slug in the registry. Omitting the slug generates one from the host name and a
base36 counter on the registry, which is deterministic and collision free within that registry.

`expiresAt` accepts an ISO string, a `Date` or epoch milliseconds. `destinations` accepts an array of
URLs or `{ url, weight }` objects. A single destination means no rotation.

Errors are `LinkError` instances with a stable `code`: `INVALID_URL`, `INVALID_SLUG`, `SLUG_TAKEN`,
`INVALID_WEIGHT`, `INVALID_EXPIRY`.

### resolveLink(registry, slug, context)

Returns the destination URL for one click, or `null` when the slug is unknown or the link has
expired at `context.now`. Validity is `now < expiresAt`, so the boundary instant itself is expired.
When `now` is omitted the current wall clock is used, which is convenient in a request handler and
unhelpful for replay, so tests and the demo always pass a fixed value.

### ingestClicks(link, clicks)

Accepts `{ ts, day, referrer, device, country, isQr }`. `ts` is minutes since the epoch, and when a
small minute offset is paired with an explicit `day`, the day wins. The function sorts events
chronologically, drops duplicates inside the cooldown window, and returns `kept`, `dropped`, the kept
`clicks` and the `droppedClicks`. The window is exported as `DEDUP_WINDOW_MINUTES`.

### analytics(clicks, options)

Returns `totalClicks`, `clicksByDay` (array indexed by campaign day), `clicksByReferrer` (top N,
sorted by clicks then name), `referrerCounts`, `clicksByDevice`, `deviceShares`, `qrClicks`,
`qrShare`, `ctr`, `peakDay` and `averageClicksPerDay`.

## Data note

All traffic in the demo is synthetic. Clicks are produced by `simulateClicks` from a fixed seed per
link, with a weekday shape, a mobile majority, a spread of countries and one planted newsletter spike
on day 3. Impressions are generated the same way. Reloading the page reproduces every figure exactly.
The data is shaped to exercise the engine, not to model any real campaign, and none of the numbers
should be read as benchmarks.

## What production would need

- An edge worker answering with a `302` and writing the click event asynchronously, because a
  database round trip on the redirect path taxes every click. Resolution here is deliberately pure
  so the same rules can run at the edge.
- Pre-rolled day buckets in a columnar store, with the dashboard reading buckets instead of raw
  events.
- Bot filtering: dedup catches double fires, not crawlers. Known user agents, datacenter ranges and
  headless browsers need a separate filter before analytics, or the referral report fills with
  noise.
- A geo decision: country comes from an IP lookup at the edge in production, which raises the
  storage and retention question, and VPN traffic makes it imprecise.
- An answer to cross-device identity. The 30 minute key is per device, referrer and country, so one
  person on a phone and a laptop counts twice. Fixing that is a product and privacy commitment, not
  a dedup key.
- Fixed weights per link. The hash mapping assumes weights do not change mid-flight.

## Layout

```
src/logic.js              pure domain logic, no DOM and no dependencies
src/app.js                demo wiring, reads the registry and renders the dashboard
index.html                dashboard shell with inline styles
tests/logic.test.mjs      node:test suite covering validation, rotation, dedup and analytics
.github/workflows/ci.yml  runs npm test on Node 22 for pushes and pull requests to main
```

## License

MIT. See [LICENSE](LICENSE).