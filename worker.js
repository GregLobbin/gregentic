/**
 * GREGENTIC DATA WORKER v4
 * Deploy to: Cloudflare Workers → gregentic-data
 *
 * Routes:
 *   GET /        → health check
 *   GET /adsb    → adsb.lol live aircraft
 *   GET /markets → Yahoo Finance: S&P 500, Brent Crude, 30Y Treasury (^TYX)
 *   GET /news    → RSS feed proxy
 *   GET /history → 1y weekly closes (S&P, 10Y, 30Y, 13W bill, Brent, BTC, VIX) for /mhc
 *   GET /quakes  → USGS real-time earthquakes, trimmed (?feed=2.5_day default; see QUAKE_FEEDS)
 *   GET /gdelt   → GDELT 2.0 Events 15-min export zip, passed through unparsed
 *                  (?n=0 latest … ?n=7 = 105 min earlier); the browser unzips + filters
 */

// USGS summary feeds we allow through (feed name = <magnitude>_<window>)
const QUAKE_FEEDS = [
  'significant_day', 'significant_week', 'significant_month',
  '4.5_day', '4.5_week', '4.5_month',
  '2.5_hour', '2.5_day', '2.5_week',
  '1.0_hour', '1.0_day',
  'all_hour', 'all_day',
];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Content-Type': 'application/json',
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const path = url.pathname;

    // ── Health check ────────────────────────────────────
    if (path === '/') {
      return json({ status: 'GREGENTIC DATA WORKER', version: '4.3', ts: Date.now() });
    }

    // ── GDELT: 15-min Events export, edge-cached pass-through ─
    // Kept as raw bytes on purpose: unzip/parse happens in the browser, so the
    // Worker spends ~no CPU (stays well inside the free-plan CPU limit).
    if (path === '/gdelt') {
      const n = Math.min(Math.max(parseInt(url.searchParams.get('n') || '0', 10) || 0, 0), 7);
      const cache = caches.default;
      try {
        // Latest stamp from lastupdate.txt (cached 2 min)
        const luKey = new Request('https://cache.gregentic/gdelt-lastupdate');
        let lu = await cache.match(luKey);
        if (!lu) {
          const r = await fetch('https://data.gdeltproject.org/gdeltv2/lastupdate.txt', { signal: AbortSignal.timeout(6000) });
          if (!r.ok) throw new Error(`GDELT lastupdate HTTP ${r.status}`);
          lu = new Response(await r.text(), { headers: { 'Cache-Control': 'public, max-age=120' } });
          ctx.waitUntil(cache.put(luKey, lu.clone()));
        }
        const m = (await lu.text()).match(/(\d{14})\.export\.CSV\.zip/);
        if (!m) throw new Error('GDELT lastupdate unparseable');
        const s = m[1];
        const t0 = Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12));
        const stamp = new Date(t0 - n * 15 * 60000).toISOString().replace(/\D/g, '').slice(0, 14);

        const zKey = new Request(`https://cache.gregentic/gdelt-${stamp}`);
        const hit = await cache.match(zKey);
        if (hit) return hit;
        const z = await fetch(`https://data.gdeltproject.org/gdeltv2/${stamp}.export.CSV.zip`, { signal: AbortSignal.timeout(8000) });
        if (!z.ok) throw new Error(`GDELT export ${stamp} HTTP ${z.status}`);
        const resp = new Response(z.body, {
          headers: {
            ...CORS,
            'Content-Type': 'application/zip',
            'Cache-Control': 'public, max-age=3600', // a given 15-min file never changes
            'X-GDELT-Stamp': stamp,
            'Access-Control-Expose-Headers': 'X-GDELT-Stamp',
          },
        });
        ctx.waitUntil(cache.put(zKey, resp.clone()));
        return resp;
      } catch (e) {
        return json({ error: e.message }, 502);
      }
    }

    // ── Quakes: USGS real-time GeoJSON, trimmed + edge-cached ─
    if (path === '/quakes') {
      const req = url.searchParams.get('feed');
      const feed = QUAKE_FEEDS.includes(req) ? req : '2.5_day';
      const cache = caches.default;
      const ck = new Request(`https://cache.gregentic/quakes-${feed}`);
      const hit = await cache.match(ck);
      if (hit) return hit;
      try {
        const r = await fetch(
          `https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/${feed}.geojson`,
          { headers: { 'User-Agent': 'gregentic/4.2' }, signal: AbortSignal.timeout(8000) }
        );
        if (!r.ok) throw new Error(`USGS HTTP ${r.status}`);
        const d = await r.json();
        const quakes = (d.features || [])
          .filter(f => f.geometry?.coordinates && f.properties?.mag != null)
          .map(f => {
            const p = f.properties, [lon, lat, depth] = f.geometry.coordinates;
            return {
              id: f.id, mag: p.mag, place: p.place || p.title || '', time: p.time,
              lat, lon, depth, url: p.url, tsunami: p.tsunami === 1,
              alert: p.alert || null, sig: p.sig ?? null, type: p.type,
            };
          });
        const body = JSON.stringify({ feed, generated: d.metadata?.generated ?? Date.now(), count: quakes.length, quakes });
        const resp = new Response(body, { headers: { ...CORS, 'Cache-Control': 'public, max-age=60' } });
        ctx.waitUntil(cache.put(ck, resp.clone()));
        return resp;
      } catch (e) {
        return json({ error: e.message, quakes: [] }, 502);
      }
    }

    // ── ADS-B: concurrent adsb.lol + OpenSky, edge-cached ─
    if (path === '/adsb') {
      const lat  = parseFloat(url.searchParams.get('lat')  || '39.1157');
      const lon  = parseFloat(url.searchParams.get('lon')  || '-77.5636');
      const dist = parseFloat(url.searchParams.get('dist') || '50');

      // Serve from edge cache if fresh (avoids upstream rate limits)
      const cache = caches.default;
      const ck = new Request(`https://cache.gregentic/adsb?lat=${lat.toFixed(3)}&lon=${lon.toFixed(3)}&dist=${dist}`);
      const hit = await cache.match(ck);
      if (hit) return hit;

      // Race both sources concurrently — first success wins
      const adsbLol = fetch(
        `https://api.adsb.lol/v2/lat/${lat}/lon/${lon}/dist/${dist}`,
        {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
            'Accept': 'application/json',
            'Referer': 'https://adsb.lol/',
          },
          signal: AbortSignal.timeout(6000),
        }
      ).then(r => { if (!r.ok) throw new Error(`adsb.lol ${r.status}`); return r.json(); });

      const latDelta = dist / 60;
      const lonDelta = dist / (60 * Math.cos(lat * Math.PI / 180));
      const bbox = `lamin=${(lat-latDelta).toFixed(4)}&lomin=${(lon-lonDelta).toFixed(4)}&lamax=${(lat+latDelta).toFixed(4)}&lomax=${(lon+lonDelta).toFixed(4)}`;
      const openSky = fetch(
        `https://opensky-network.org/api/states/all?${bbox}`,
        { signal: AbortSignal.timeout(6000) }
      ).then(async r => {
        if (!r.ok) throw new Error(`OpenSky ${r.status}`);
        const d = await r.json();
        return {
          ac: (d.states || []).filter(s => s[5] != null && s[6] != null).map(s => ({
            hex: s[0], flight: s[1] ? s[1].trim() : s[0],
            lat: s[6], lon: s[5],
            alt_baro: s[8] ? 0 : (s[7] != null ? Math.round(s[7] * 3.28084) : null),
            gs: s[9] != null ? Math.round(s[9] * 1.94384) : null,
            track: s[10] || 0, t: '', r: '', dbFlags: 0,
          })),
          src: 'opensky',
        };
      });

      const results = await Promise.allSettled([adsbLol, openSky]);
      const winner = results.find(r => r.status === 'fulfilled');

      if (winner) {
        const body = JSON.stringify(winner.value);
        const resp = new Response(body, {
          headers: { ...CORS, 'Cache-Control': 'public, max-age=22' },
        });
        ctx.waitUntil(cache.put(ck, resp.clone()));
        return resp;
      }

      return json({ error: 'All ADS-B sources failed', ac: [] }, 502);
    }

    // ── Markets: S&P 500, Brent Crude, 30Y Treasury ─────
    if (path === '/markets') {
      const results = {};
      await Promise.all(['^GSPC', 'BZ=F', '^TYX'].map(async sym => {
        try {
          const r = await fetch(
            `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=7d&interval=1d`,
            {
              headers: { 'User-Agent': 'Mozilla/5.0 (compatible; gregentic/4.0)' },
              signal: AbortSignal.timeout(8000)
            }
          );
          if (!r.ok) throw new Error(`Yahoo HTTP ${r.status}`);
          results[sym] = await r.json();
        } catch (e) {
          results[sym] = { error: e.message };
        }
      }));
      return json(results);
    }

    // ── History: 1y weekly closes for MHC trend lines ───
    if (path === '/history') {
      const SYMS = ['^GSPC', '^TNX', '^TYX', '^IRX', 'BZ=F', 'BTC-USD', '^VIX'];
      const cache = caches.default;
      const ck = new Request('https://cache.gregentic/history-v2');
      const hit = await cache.match(ck);
      if (hit) return hit;
      const out = {};
      await Promise.all(SYMS.map(async sym => {
        try {
          const r = await fetch(
            `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=1y&interval=1wk`,
            { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; gregentic/4.0)' }, signal: AbortSignal.timeout(8000) }
          );
          if (!r.ok) throw new Error(`Yahoo HTTP ${r.status}`);
          const d = await r.json();
          const res = d.chart?.result?.[0];
          const t = res?.timestamp || [];
          const c = res?.indicators?.quote?.[0]?.close || [];
          const pts = t.map((ts, i) => [ts, c[i]]).filter(p => p[1] != null);
          out[sym] = { t: pts.map(p => p[0]), c: pts.map(p => +p[1].toFixed(4)), price: res?.meta?.regularMarketPrice ?? null };
        } catch (e) {
          out[sym] = { error: e.message };
        }
      }));
      const resp = new Response(JSON.stringify(out), { headers: { ...CORS, 'Cache-Control': 'public, max-age=300' } });
      ctx.waitUntil(cache.put(ck, resp.clone()));
      return resp;
    }

    // ── RSS News feed ────────────────────────────────────
    if (path === '/news') {
      const rssUrl = url.searchParams.get('url') || 'https://feeds.bbci.co.uk/news/world/rss.xml';
      try {
        const r = await fetch(rssUrl, {
          headers: { 'User-Agent': 'gregentic/4.0' },
          signal: AbortSignal.timeout(8000)
        });
        if (!r.ok) throw new Error(`RSS HTTP ${r.status}`);
        return new Response(await r.text(), {
          headers: { ...CORS, 'Content-Type': 'application/xml' }
        });
      } catch (e) {
        return json({ error: e.message }, 502);
      }
    }

    return json({ error: 'Not found' }, 404);
  },
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS });
}
