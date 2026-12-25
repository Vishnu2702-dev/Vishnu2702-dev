'use strict';

/**
 * Live Spotify "now playing" card for the GitHub profile README.
 *
 * Vercel serverless function: returns a self-contained SVG (album art is
 * embedded as a data URI, because SVGs rendered inside <img> cannot load
 * external resources). No dependencies beyond Node's built-in fetch.
 *
 * Required env vars (set in the Vercel project):
 *   SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_REFRESH_TOKEN
 *
 * Refresh scopes needed on the token:
 *   user-read-currently-playing, user-read-recently-played
 */

const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const API_BASE = 'https://api.spotify.com/v1';

const W = 720;
const H = 168;

// ---------------------------------------------------------------------------
// Spotify API
// ---------------------------------------------------------------------------

let tokenCache = { value: null, expiresAt: 0 };

async function getAccessToken(env, force = false) {
  if (!force && tokenCache.value && Date.now() < tokenCache.expiresAt - 60_000) {
    return tokenCache.value;
  }
  const basic = Buffer.from(
    `${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`
  ).toString('base64');

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: env.SPOTIFY_REFRESH_TOKEN,
    }),
    signal: AbortSignal.timeout(6000),
  });

  if (!res.ok) throw new Error(`Spotify token request failed (${res.status})`);
  const json = await res.json();
  tokenCache = {
    value: json.access_token,
    expiresAt: Date.now() + (json.expires_in || 3600) * 1000,
  };
  return tokenCache.value;
}

function spotifyGet(path, token) {
  return fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(6000),
  });
}

function normalizeItem(item, { progressMs = null, isPlaying = false, playedAt = null } = {}) {
  if (!item) return null;
  const isEpisode = item.type === 'episode';
  const images = isEpisode
    ? (item.images && item.images.length ? item.images : item.show && item.show.images) || []
    : (item.album && item.album.images) || [];

  return {
    title: item.name || 'Unknown title',
    artists: isEpisode
      ? (item.show && (item.show.publisher || item.show.name)) || 'Podcast'
      : (item.artists || []).map((a) => a.name).join(', ') || 'Unknown artist',
    images,
    url: (item.external_urls && item.external_urls.spotify) || null,
    durationMs: typeof item.duration_ms === 'number' ? item.duration_ms : null,
    progressMs: typeof progressMs === 'number' ? progressMs : null,
    isPlaying: Boolean(isPlaying),
    playedAt: playedAt || null,
  };
}

async function fetchNowPlaying(env) {
  let token = await getAccessToken(env);

  const get = async (path) => {
    let res = await spotifyGet(path, token);
    if (res.status === 401) {
      // Access token expired early or was revoked: refresh once and retry.
      token = await getAccessToken(env, true);
      res = await spotifyGet(path, token);
    }
    return res;
  };

  // 1. Currently playing (also returns a paused track when there is one).
  const current = await get('/me/player/currently-playing');
  if (current.status === 200) {
    const data = await current.json().catch(() => null);
    if (data && data.item) {
      return normalizeItem(data.item, {
        progressMs: data.progress_ms,
        isPlaying: data.is_playing,
      });
    }
  }

  // 2. Nothing active: fall back to the most recently played track.
  const recent = await get('/me/player/recently-played?limit=1');
  if (recent.ok) {
    const data = await recent.json().catch(() => null);
    const entry = data && data.items && data.items[0];
    if (entry && entry.track) {
      return normalizeItem(entry.track, { playedAt: entry.played_at || null });
    }
  }

  return null;
}

function pickImage(images) {
  if (!Array.isArray(images) || !images.length) return null;
  const sorted = [...images]
    .filter((img) => img && img.url)
    .sort((a, b) => (a.width || 0) - (b.width || 0));
  if (!sorted.length) return null;
  // Smallest image that is still crisp when displayed, else the largest one.
  return sorted.find((img) => (img.width || 0) >= 160) || sorted[sorted.length - 1];
}

async function fetchArtwork(images) {
  const img = pickImage(images);
  if (!img) return null;
  try {
    const res = await fetch(img.url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return null;
    const type = ((res.headers.get('content-type') || 'image/jpeg').split(';')[0] || '').trim();
    if (!/^image\/(jpeg|jpg|png|webp|gif)$/.test(type)) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 250_000) return null;
    return `data:${type};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// SVG rendering
// ---------------------------------------------------------------------------

const FONT =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function glyphFactor(ch) {
  if (/[\u0300-\u036f]/.test(ch)) return 0; // combining marks
  if (/\s/.test(ch)) return 0.3;
  if ("ilI.,'!|:;".includes(ch)) return 0.3;
  if ('mwMW@#%&'.includes(ch)) return 0.88;
  if (/[A-Z]/.test(ch)) return 0.68;
  if (/[0-9]/.test(ch)) return 0.6;
  if (/[\u2190-\uFFFF]/.test(ch)) return 1.0; // emoji / symbols (rough)
  return 0.56;
}

/** Truncate with an ellipsis using an approximate pixel width budget. */
function fitText(value, fontSize, maxWidth, bold = false) {
  const chars = Array.from(String(value));
  const factor = bold ? 1.05 : 1;
  const widthOf = (ch) => glyphFactor(ch) * fontSize * factor;
  let total = 0;
  for (const ch of chars) total += widthOf(ch);
  if (total <= maxWidth) return chars.join('');

  const budget = maxWidth - widthOf('…');
  const out = [];
  let used = 0;
  for (const ch of chars) {
    const w = widthOf(ch);
    if (used + w > budget) break;
    out.push(ch);
    used += w;
  }
  return out.join('').trimEnd() + '…';
}

function fmtTime(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function relTime(iso) {
  if (!iso) return 'recently';
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return 'recently';
  const sec = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (sec < 90) return 'just now';
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.round(hr / 24);
  return `${days}d ago`;
}

function equalizer(playing, paused) {
  if (!playing && !paused) return '';
  const colors = ['#1DB954', '#1ED760', '#38bdae', '#70a5fd', '#1DB954'];

  if (!playing) {
    // Static, dimmed bars while paused.
    const bars = [7, 11, 6, 10, 5]
      .map((h, i) => `<rect x="${i * 9}" y="${-h}" width="4" height="${h}" rx="2" fill="#5b6080"/>`)
      .join('');
    return `<g transform="translate(668,46)" aria-hidden="true">${bars}</g>`;
  }

  // Animated bars: initial height is already a varied bar so the static
  // frame still reads as an equalizer if SMIL animation is not running.
  const heights = [7, 13, 8, 14, 6];
  const bars = heights
    .map((h, i) => {
      const x = i * 9;
      const begin = i * 0.13;
      const dur = [0.72, 0.9, 0.8, 1.02, 0.76][i];
      const vals = [h, 15 - (i % 2) * 2, 6, 12 + (i % 3), h].join(';');
      const ys = vals
        .split(';')
        .map((v) => -Number(v))
        .join(';');
      return `<rect x="${x}" y="${-h}" width="4" height="${h}" rx="2" fill="${colors[i]}"><animate attributeName="height" values="${vals}" dur="${dur}s" begin="${begin}s" repeatCount="indefinite"/><animate attributeName="y" values="${ys}" dur="${dur}s" begin="${begin}s" repeatCount="indefinite"/></rect>`;
    })
    .join('');

  return `<g transform="translate(668,46)" aria-hidden="true">${bars}</g>`;
}

function renderCard(track, options = {}) {
  const errorKind = options.error || null; // 'unconfigured' | 'unavailable' | null
  const playing = Boolean(track && track.isPlaying);
  const paused = Boolean(track && !playing && track.progressMs != null);
  const recent = Boolean(track && !playing && track.progressMs == null);
  const art = track && track.art ? track.art : null;

  let statusLabel;
  let dotColor;
  let title;
  let artist;

  if (errorKind === 'unconfigured') {
    statusLabel = 'SPOTIFY · SETUP PENDING';
    dotColor = '#f5c451';
    title = 'Spotify is warming up';
    artist = 'Add the Spotify keys in Vercel to go live';
  } else if (errorKind === 'unavailable' || !track) {
    statusLabel = errorKind ? 'SPOTIFY · OFFLINE' : 'NOT PLAYING';
    dotColor = '#8a8fa8';
    title = errorKind ? 'Spotify is taking a break' : 'Nothing playing right now';
    artist = errorKind
      ? 'The live card will be back shortly'
      : 'Live from Spotify · updates about once a minute';
  } else {
    title = fitText(track.title, 25, 524, true);
    artist = fitText(track.artists, 15.5, 524, false);
    if (playing) {
      statusLabel = 'NOW PLAYING';
      dotColor = '#1DB954';
    } else if (paused) {
      statusLabel = 'PAUSED';
      dotColor = '#f5c451';
    } else {
      statusLabel = `LAST PLAYED · ${relTime(track.playedAt).toUpperCase()}`;
      dotColor = '#8a8fa8';
    }
  }

  const statusColor = playing ? '#1DB954' : dotColor;

  // Progress bar
  const barX = 164;
  const barY = 119;
  const barW = 528;
  const barH = 6;
  let barFill = '';
  let elapsedLabel = '';
  let durationLabel = '';

  if (track && track.durationMs && (playing || paused)) {
    const frac = Math.max(0, Math.min(1, (track.progressMs || 0) / track.durationMs));
    const fillW = frac > 0 ? Math.max(barH, Math.round(barW * frac)) : 0;
    const remainingSec = Math.max(1, (track.durationMs - (track.progressMs || 0)) / 1000);
    const animate = playing
      ? `<animate attributeName="width" from="${fillW}" to="${barW}" dur="${remainingSec.toFixed(
          1
        )}s" fill="freeze"/>`
      : '';
    if (fillW > 0) {
      barFill = `<rect x="${barX}" y="${barY}" width="${fillW}" height="${barH}" rx="${barH / 2}" fill="url(#accent)">${animate}</rect>`;
    }
    elapsedLabel = `<text x="${barX}" y="142" font-size="11" fill="#8a8fa8">${esc(
      fmtTime(track.progressMs)
    )}</text>`;
    durationLabel = `<text x="${barX + barW}" y="142" text-anchor="end" font-size="11" fill="#8a8fa8">${esc(
      fmtTime(track.durationMs)
    )}</text>`;
  } else if (recent) {
    elapsedLabel = `<text x="${barX}" y="142" font-size="11" fill="#8a8fa8">Last played ${esc(
      relTime(track.playedAt)
    )}</text>`;
    if (track.durationMs) {
      durationLabel = `<text x="${barX + barW}" y="142" text-anchor="end" font-size="11" fill="#8a8fa8">${esc(
        fmtTime(track.durationMs)
      )}</text>`;
    }
  }

  let background;
  if (art) {
    background = `<image href="${art}" width="${W}" height="${H}" preserveAspectRatio="xMidYMid slice" filter="url(#blur)" opacity="0.62"/>
      <rect width="${W}" height="${H}" fill="url(#shade)"/>`;
  } else {
    background = `<rect width="${W}" height="${H}" fill="#14151f"/>
      <circle cx="640" cy="20" r="170" fill="#1DB954" opacity="0.16"/>
      <circle cx="720" cy="170" r="130" fill="#70a5fd" opacity="0.14"/>
      <circle cx="560" cy="180" r="110" fill="#bf91f3" opacity="0.10"/>`;
  }

  const artwork = art
    ? `<image href="${art}" x="28" y="26" width="116" height="116" preserveAspectRatio="xMidYMid slice" clip-path="url(#artClip)"/>`
    : `<g clip-path="url(#artClip)">
        <rect x="28" y="26" width="116" height="116" fill="url(#artGrad)"/>
        <circle cx="86" cy="84" r="30" fill="#14151f" opacity="0.55"/>
        <circle cx="86" cy="84" r="9" fill="#e8eaf6" opacity="0.9"/>
      </g>`;

  const aria = esc(`${statusLabel}: ${title} — ${artist}`);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${aria}" font-family="${FONT}">
  <title>${aria}</title>
  <defs>
    <clipPath id="cardClip"><rect width="${W}" height="${H}" rx="18"/></clipPath>
    <clipPath id="artClip"><rect x="28" y="26" width="116" height="116" rx="12"/></clipPath>
    <filter id="blur" x="-30%" y="-30%" width="160%" height="160%">
      <feGaussianBlur stdDeviation="28"/>
    </filter>
    <linearGradient id="shade" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#14151f" stop-opacity="0.97"/>
      <stop offset="0.6" stop-color="#14151f" stop-opacity="0.86"/>
      <stop offset="1" stop-color="#14151f" stop-opacity="0.46"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#1DB954"/>
      <stop offset="1" stop-color="#70a5fd"/>
    </linearGradient>
    <linearGradient id="artGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#1DB954"/>
      <stop offset="0.55" stop-color="#70a5fd"/>
      <stop offset="1" stop-color="#bf91f3"/>
    </linearGradient>
  </defs>

  <g clip-path="url(#cardClip)">
    ${background}
  </g>
  <rect x="0.75" y="0.75" width="${W - 1.5}" height="${H - 1.5}" rx="17.25" fill="none" stroke="#383d5e" stroke-width="1.5"/>

  <!-- Album art -->
  ${artwork}
  <rect x="28" y="26" width="116" height="116" rx="12" fill="none" stroke="#ffffff" stroke-opacity="0.14"/>

  <!-- Status -->
  <circle cx="168" cy="39" r="4" fill="${dotColor}">
    ${playing ? '<animate attributeName="opacity" values="1;0.3;1" dur="1.6s" repeatCount="indefinite"/>' : ''}
  </circle>
  <text x="180" y="43" font-size="11.5" font-weight="700" letter-spacing="1.6" fill="${statusColor}">${esc(
    statusLabel
  )}</text>
  ${equalizer(playing, paused)}

  <!-- Track info -->
  <text x="164" y="74" font-size="25" font-weight="700" fill="#ffffff" letter-spacing="-0.2">${esc(
    title
  )}</text>
  <text x="164" y="100" font-size="15.5" fill="#b7bcd4">${esc(artist)}</text>

  <!-- Progress -->
  <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="${barH / 2}" fill="#ffffff" fill-opacity="0.12"/>
  ${barFill}
  ${elapsedLabel}
  ${durationLabel}
</svg>
`;
}

// ---------------------------------------------------------------------------
// HTTP handler
// ---------------------------------------------------------------------------

function clampCache(res, value) {
  res.setHeader('Cache-Control', value);
}

module.exports = async function handler(req, res) {
  const env = process.env;
  const query = (req && req.query) || {};
  const wantsJson = query.format === 'json';

  const configured = Boolean(
    env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET && env.SPOTIFY_REFRESH_TOKEN
  );

  try {
    let track = null;
    if (configured) {
      track = await fetchNowPlaying(env);
      if (track) {
        track.art = await fetchArtwork(track.images);
        delete track.images;
      }
    }

    if (wantsJson) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      clampCache(res, 'no-store');
      res.end(
        JSON.stringify({
          configured,
          track: track
            ? {
                title: track.title,
                artists: track.artists,
                url: track.url,
                isPlaying: track.isPlaying,
                progressMs: track.progressMs,
                durationMs: track.durationMs,
                playedAt: track.playedAt,
                hasArt: Boolean(track.art),
              }
            : null,
        })
      );
      return;
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    if (!configured) {
      clampCache(res, 'public, max-age=30, s-maxage=30, stale-while-revalidate=30');
      res.end(renderCard(null, { error: 'unconfigured' }));
      return;
    }

    clampCache(res, 'public, max-age=45, s-maxage=45, stale-while-revalidate=45');
    res.end(renderCard(track));
  } catch (err) {
    if (wantsJson) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      clampCache(res, 'no-store');
      res.end(JSON.stringify({ configured, error: String((err && err.message) || err) }));
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    clampCache(res, 'no-store');
    res.end(renderCard(null, { error: configured ? 'unavailable' : 'unconfigured' }));
  }
};
