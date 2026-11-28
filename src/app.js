    import {
      analytics,
      createLink,
      createRegistry,
      createRng,
      ingestClicks,
      resolveLink,
      simulateClicks,
      simulateImpressions,
    } from './logic.js';

    const DEMO_NOW = Date.parse('2026-11-28T09:00:00Z');
    const DAYS = 14;
    const number = new Intl.NumberFormat('en-US');
    const pct = (value, digits = 1) => `${(value * 100).toFixed(digits)}%`;

    const registry = createRegistry();

    const specs = [
      {
        url: 'https://fieldnotes.example.com/guides/2026-report',
        slug: 'field-guide',
        seed: 1207,
        baseRate: 21,
        impressionMultiplier: 9,
        note: 'Evergreen guide, steady weekday traffic',
      },
      {
        url: 'https://fieldnotes.example.com/webinar',
        slug: 'webinar-rsvp',
        seed: 4411,
        baseRate: 34,
        impressionMultiplier: 7,
        destinations: [
          { url: 'https://fieldnotes.example.com/webinar?variant=a', weight: 50 },
          { url: 'https://fieldnotes.example.com/webinar?variant=b', weight: 30 },
          { url: 'https://fieldnotes.example.com/webinar?variant=c', weight: 20 },
        ],
        note: 'A/B rotation, 50 / 30 / 20 by weight',
      },
      {
        url: 'https://fieldnotes.example.com/pricing-2026',
        slug: 'pricing-2026',
        seed: 9021,
        baseRate: 28,
        impressionMultiplier: 6,
        expiresAt: '2026-11-28T23:59:00Z',
        note: 'Expires tomorrow, resolution still live today',
      },
      {
        url: 'https://fieldnotes.example.com/launch-day',
        slug: 'launch-day',
        seed: 7318,
        baseRate: 18,
        impressionMultiplier: 11,
        note: 'Low volume, high intent launch page',
      },
    ];

    const rows = specs.map((spec) => {
      const link = createLink(spec, registry);
      const raw = simulateClicks(createRng(spec.seed), link, { days: DAYS, baseRate: spec.baseRate });
      const ingested = ingestClicks(link, raw);
      const impressions = simulateImpressions(createRng(spec.seed + 500), ingested.clicks, {
        multiplier: spec.impressionMultiplier,
      });
      const report = analytics(ingested.clicks, { impressions, topReferrers: 6 });

      const rotation = new Map();
      ingested.clicks.forEach((click, index) => {
        const destination = resolveLink(registry, link.slug, {
          now: DEMO_NOW,
          clickSequence: index,
        });
        if (!destination) return;
        const key = destination.includes('variant=')
          ? destination.split('variant=')[1].toUpperCase()
          : 'default';
        rotation.set(key, (rotation.get(key) || 0) + 1);
      });

      return {
        spec,
        link,
        rawCount: raw.length,
        ingested,
        report,
        impressions,
        rotation,
        state: resolveLink(registry, link.slug, { now: DEMO_NOW, clickSequence: 0 }),
      };
    });

    const allClicks = rows.flatMap((row) => row.ingested.clicks);
    const totalImpressions = rows.reduce((sum, row) => sum + row.impressions, 0);
    const totalDropped = rows.reduce((sum, row) => sum + row.ingested.dropped, 0);
    const campaign = analytics(allClicks, { impressions: totalImpressions, topReferrers: 6 });

    function node(tag, className, text) {
      const element = document.createElement(tag);
      if (className) element.className = className;
      if (text != null) element.textContent = text;
      return element;
    }

    function kpi(value, label, hint) {
      const card = node('div', 'kpi');
      card.append(node('span', 'value', value), node('span', 'label', label));
      if (hint) card.append(node('span', 'hint', hint));
      return card;
    }

    const demoDate = new Date(DEMO_NOW);
    const clockline = document.getElementById('clockline');
    const keptTotal = rows.reduce((sum, row) => sum + row.report.totalClicks, 0);
    clockline.append(
      node('span', '', `Demo clock ${demoDate.toISOString().slice(0, 16).replace('T', ' ')} UTC`),
      node('span', '', `Window ${DAYS} days`),
    );
    const strong = node('strong', '', `${number.format(keptTotal)} clicks kept`);
    clockline.append(strong);

    document.getElementById('kpis').append(
      kpi(number.format(campaign.totalClicks), 'Clicks kept'),
      kpi(campaign.ctr == null ? 'n/a' : pct(campaign.ctr), 'Blended CTR', `${number.format(totalImpressions)} impressions`),
      kpi(pct(campaign.qrShare), 'QR share', `${number.format(campaign.qrClicks)} scans`),
      kpi(number.format(totalDropped), 'Duplicates dropped', '30 minute cooldown per device, referrer and country'),
    );

    function spark(values, peakDay, className) {
      const chart = node('div', className || 'spark');
      const max = Math.max(1, ...values);
      values.forEach((value, day) => {
        const bar = node('div', 'bar');
        bar.style.height = `${Math.max(2, Math.round((value / max) * 100))}%`;
        bar.title = `Day ${day}: ${number.format(value)} clicks`;
        bar.setAttribute('aria-label', `Day ${day}, ${value} clicks`);
        if (peakDay != null && day === peakDay) bar.classList.add('peak');
        chart.append(bar);
      });
      return chart;
    }

    function card(row) {
      const article = node('article', 'card');

      const top = node('div', 'card-top');
      top.append(node('span', 'slug', `/${row.link.slug}`));
      const expired = row.state === null;
      const expiring = !expired && row.link.expiresAt != null;
      const pill = node('span', `pill ${expired ? 'expired' : expiring ? 'expiring' : 'live'}`);
      const daysLeft = expiring
        ? Math.max(1, Math.ceil((row.link.expiresAt - DEMO_NOW) / 86400000))
        : 0;
      pill.textContent = expired ? 'expired' : expiring ? `expires in ${daysLeft} day` : 'live';
      top.append(pill);
      article.append(top);

      article.append(node('p', 'dest', row.link.url));

      const stats = node('div', 'statrow');
      const statPairs = [
        [number.format(row.report.totalClicks), 'clicks', false],
        [row.report.ctr == null ? 'n/a' : pct(row.report.ctr), 'CTR', false],
        [pct(row.report.qrShare), 'QR share', false],
        [row.report.clicksByReferrer[0]?.referrer ?? 'n/a', 'top source', true],
      ];
      for (const [value, label, asText] of statPairs) {
        const cell = node('div', '');
        cell.append(node('span', asText ? 'value text' : 'value', value), node('span', 'label', label));
        stats.append(cell);
      }
      article.append(stats);

      const chartHead = node('div', 'chart-label');
      chartHead.append(node('span', '', 'Clicks per day'), node('span', '', `peak day ${row.report.peakDay?.day ?? 0}`));
      article.append(chartHead);
      article.append(spark(row.report.clicksByDay, row.report.peakDay?.day, 'spark'));

      const axis = node('div', 'axis');
      axis.append(node('span', '', 'day 0'), node('span', '', `day ${DAYS - 1}`));
      article.append(axis);

      if (row.link.rotatingTraffic) {
        const split = node('div', 'split');
        const total = [...row.rotation.values()].reduce((sum, value) => sum + value, 0);
        const classes = ['', 'alt', 'alt2'];
        [...row.rotation.entries()]
          .sort((a, b) => b[1] - a[1])
          .forEach(([name, value], index) => {
            const line = node('div', 'split-row');
            line.append(node('span', 'split-name', `variant ${name.toLowerCase()}`));
            const track = node('div', 'track');
            const fill = node('div', `fill ${classes[index % classes.length]}`);
            fill.style.width = `${total === 0 ? 0 : (value / total) * 100}%`;
            track.append(fill);
            line.append(track, node('span', 'split-value', pct(total === 0 ? 0 : value / total, 0)));
            split.append(line);
          });
        article.append(split);
      }

      const foot = node('div', 'card-foot');
      foot.textContent =
        `${number.format(row.rawCount)} raw events, ${number.format(row.report.totalClicks)} kept, ` +
        `${number.format(row.ingested.dropped)} dropped by dedup. ${row.spec.note}.`;
      article.append(foot);

      return article;
    }

    document.getElementById('cards').append(...rows.map(card));

    const refWrap = document.getElementById('referrers');
    const table = node('table', 'ref-table');
    const head = node('thead');
    const headRow = node('tr');
    for (const label of ['Referrer', '', 'Clicks', 'Share']) {
      const th = node('th', label === 'Referrer' ? '' : 'num', label);
      if (label === '') th.setAttribute('aria-hidden', 'true');
      headRow.append(th);
    }
    head.append(headRow);
    table.append(head);

    const body = node('tbody');
    const maxReferrer = Math.max(1, ...campaign.clicksByReferrer.map((entry) => entry.clicks));
    for (const entry of campaign.clicksByReferrer) {
      const tr = node('tr');
      const nameCell = node('td', 'ref-name');
      nameCell.append(node('span', '', entry.referrer));
      const barCell = node('td', '');
      const track = node('div', 'inline-track');
      const fill = node('div', 'inline-fill');
      fill.style.width = `${(entry.clicks / maxReferrer) * 100}%`;
      track.append(fill);
      barCell.append(track);
      tr.append(nameCell, node('td', 'num', number.format(entry.clicks)), node('td', 'num', pct(entry.clicks / campaign.totalClicks)));
      body.append(tr);
    }
    table.append(body);
    refWrap.append(table);

    const deviceWrap = document.getElementById('devices');
    const deviceLabels = { mobile: 'Mobile', desktop: 'Desktop', tablet: 'Tablet' };
    for (const device of ['mobile', 'desktop', 'tablet']) {
      const share = campaign.deviceShares[device] || 0;
      const row = node('div', 'device-row');
      const head = node('div', 'device-head');
      head.append(node('span', '', `${deviceLabels[device]} (${number.format(campaign.clicksByDevice[device] || 0)})`), node('span', '', pct(share)));
      const track = node('div', 'track');
      const fill = node('div', 'fill');
      fill.style.width = `${share * 100}%`;
      track.append(fill);
      row.append(head, track);
      deviceWrap.append(row);
    }

    const daily = campaign.clicksByDay;
    document.getElementById('daily').append(...spark(daily, campaign.peakDay?.day, 'big-spark').children);
    const bigAxis = document.getElementById('daily-axis');
    bigAxis.append(node('span', '', 'day 0'), node('span', '', `day ${DAYS - 1}`));
