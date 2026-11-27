/**
 * Cloudflare Worker — janas-recipes backend
 *
 * Accepts POST /api/save-recipe with a Bearer token in Authorization header.
 * On success, commits the recipe Markdown file to the GitHub repo via the
 * GitHub API, which triggers the GitHub Actions deploy workflow.
 *
 * Required Worker secrets (set via `wrangler secret put`):
 *   ADMIN_PASSWORD  — must match the password stored in the frontend localStorage
 *   GITHUB_TOKEN    — fine-grained GitHub token, only for this repo, "Contents: Read and write"
 *
 * Optional secrets for an e-mail alert when the admin gets locked (via https://resend.com):
 *   RESEND_API_KEY  — API key of the Resend account
 *   ALERT_EMAIL     — address that receives the alert (must be the Resend account's address
 *                     as long as no own domain is verified in Resend)
 */

interface Env {
  ADMIN_PASSWORD: string;
  GITHUB_TOKEN: string;
  GITHUB_REPO: string; // set in wrangler.toml, e.g. "unterreinerjana/janas_recipes"
  RATE_LIMIT: KVNamespace;
  RESEND_API_KEY?: string;
  ALERT_EMAIL?: string;
}

const MAX_SAVES_PER_DAY = 35;

// Brute-force protection
const MAX_FAILS_PER_IP = 3;          // after 3 wrong passwords from one IP address ...
const IP_LOCK_SECONDS = 60 * 60;     // ... this address is locked for 1 hour
const MAX_FAILS_PER_DAY = 10;        // 10 wrong passwords in total lock the admin for the rest of the day (UTC)

const ALLOWED_ORIGIN = 'https://unterreinerjana.github.io';

const corsHeaders = {
  'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

/**
 * Builds the filename from a recipe title, e.g. "Gefüllte Paprika" -> "gefuellte-paprika".
 * Umlauts are transliterated instead of dropped, other accents are removed (é -> e).
 */
function slugify(title: string): string {
  return title
    .normalize('NFC')
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Compares the password in constant time, so the response time does not reveal anything. */
function isAuthorized(request: Request, env: Env): boolean {
  const encoder = new TextEncoder();
  const given = encoder.encode(request.headers.get('Authorization') ?? '');
  const expected = encoder.encode(`Bearer ${env.ADMIN_PASSWORD}`);
  if (given.byteLength !== expected.byteLength) return false;
  return crypto.subtle.timingSafeEqual(given, expected);
}

async function readCount(env: Env, key: string): Promise<number> {
  return parseInt((await env.RATE_LIMIT.get(key)) ?? '0', 10) || 0;
}

interface LockInfo {
  ip: string;
  ipFails: number;
  dayFails: number;
}

/** Sends an e-mail via Resend. Does nothing if the optional secrets are not set. */
async function sendLockAlert(env: Env, request: Request, info: LockInfo): Promise<void> {
  if (!env.RESEND_API_KEY || !env.ALERT_EMAIL) return;

  const time = new Date().toLocaleString('de-DE', { timeZone: 'Europe/Berlin' });
  const country = (request.cf as { country?: string } | undefined)?.country ?? 'unbekannt';
  const userAgent = request.headers.get('User-Agent') ?? 'unbekannt';
  const locks = [
    info.ipFails >= MAX_FAILS_PER_IP ? `- diese IP-Adresse für ${IP_LOCK_SECONDS / 60} Minuten` : '',
    info.dayFails >= MAX_FAILS_PER_DAY ? '- der gesamte Admin-Bereich bis Mitternacht (UTC)' : '',
  ].filter(Boolean);

  const text = [
    'Im Admin-Bereich von Janas Rezepte wurde mehrmals ein falsches Passwort eingegeben.',
    '',
    `Zeitpunkt: ${time} (deutsche Zeit)`,
    `IP-Adresse: ${info.ip} (Land: ${country})`,
    `Browser: ${userAgent}`,
    `Fehlversuche von dieser IP-Adresse: ${info.ipFails}`,
    `Fehlversuche heute insgesamt: ${info.dayFails} von ${MAX_FAILS_PER_DAY}`,
    '',
    'Gesperrt:',
    ...locks,
    '',
    'Warst du das selbst (z. B. vertippt), kannst du diese Mail ignorieren.',
    'Wenn nicht, ändere das Admin-Passwort: im Ordner "worker" den Befehl',
    '"npx wrangler secret put ADMIN_PASSWORD" ausführen.',
  ].join('\n');

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: 'Janas Rezepte <onboarding@resend.dev>',
        to: [env.ALERT_EMAIL],
        subject: 'Janas Rezepte: Admin-Bereich nach Fehlversuchen gesperrt',
        text,
      }),
    });
    if (!res.ok) console.error('Alert e-mail failed:', res.status, await res.text());
  } catch (err) {
    console.error('Alert e-mail failed:', err);
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405, headers: corsHeaders });
    }

    // Brute-force protection: refuse everything while locked, even the correct password
    const ip = request.headers.get('CF-Connecting-IP') ?? 'unbekannt';
    const today = new Date().toISOString().slice(0, 10);
    const ipKey = `fail:ip:${ip}`;
    const dayKey = `fail:day:${today}`;
    const [ipFails, dayFails] = await Promise.all([readCount(env, ipKey), readCount(env, dayKey)]);

    if (ipFails >= MAX_FAILS_PER_IP || dayFails >= MAX_FAILS_PER_DAY) {
      return new Response(
        'Zu viele falsche Passwörter – der Admin-Bereich ist vorübergehend gesperrt. Bitte später erneut versuchen.',
        { status: 429, headers: corsHeaders }
      );
    }

    // Verify Bearer token
    if (!isAuthorized(request, env)) {
      const info: LockInfo = { ip, ipFails: ipFails + 1, dayFails: dayFails + 1 };
      await Promise.all([
        env.RATE_LIMIT.put(ipKey, String(info.ipFails), { expirationTtl: IP_LOCK_SECONDS }),
        env.RATE_LIMIT.put(dayKey, String(info.dayFails), { expirationTtl: 172800 }), // 48h TTL
      ]);
      // Send one e-mail at the moment a lock starts (not for every single attempt)
      if (info.ipFails === MAX_FAILS_PER_IP || info.dayFails === MAX_FAILS_PER_DAY) {
        ctx.waitUntil(sendLockAlert(env, request, info));
      }
      return new Response('Unauthorized', { status: 401, headers: corsHeaders });
    }

    // Correct password: forget earlier typos from this address
    if (ipFails > 0) {
      ctx.waitUntil(env.RATE_LIMIT.delete(ipKey));
    }

    // Parse body
    let content: string;
    let existingSlug: string | undefined;
    try {
      const body = await request.json() as { content?: unknown; slug?: unknown };
      if (typeof body.content !== 'string' || !body.content) {
        return new Response('Missing content field', { status: 400, headers: corsHeaders });
      }
      content = body.content;
      // When editing, the frontend sends the slug of the existing file so that
      // exactly this file gets updated (even if the title was changed).
      if (body.slug !== undefined) {
        if (typeof body.slug !== 'string' || !/^[\p{L}\p{N}-]+$/u.test(body.slug)) {
          return new Response('Invalid slug', { status: 400, headers: corsHeaders });
        }
        existingSlug = body.slug;
      }
    } catch {
      return new Response('Invalid JSON body', { status: 400, headers: corsHeaders });
    }

    // Derive filename from title in frontmatter
    const titleMatch = content.match(/^title:\s*(.+)$/m);
    if (!titleMatch) {
      return new Response('Missing title in frontmatter', { status: 400, headers: corsHeaders });
    }

    const title = titleMatch[1].trim();
    const slug = existingSlug ?? slugify(title);
    if (!slug) {
      return new Response('Title does not produce a valid filename', { status: 400, headers: corsHeaders });
    }

    const filename = `${slug}.md`;
    const path = `recipes/${filename}`;

    const githubHeaders = {
      'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
      'User-Agent': 'janas-recipes-worker',
      'Accept': 'application/vnd.github.v3+json',
      'Content-Type': 'application/json',
    };

    // Check if file already exists (needed for update — requires sha)
    let sha: string | undefined;
    const checkRes = await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPO}/contents/${path}`,
      { headers: githubHeaders }
    );
    if (checkRes.ok) {
      const existing = await checkRes.json() as { sha: string };
      sha = existing.sha;
    } else if (existingSlug) {
      // Editing must never silently create a second file
      return new Response(`Recipe file not found: ${filename}`, { status: 404, headers: corsHeaders });
    }

    // Base64-encode content for GitHub API
    const encodedContent = btoa(
      encodeURIComponent(content).replace(/%([0-9A-F]{2})/g, (_, p1) =>
        String.fromCharCode(parseInt(p1, 16))
      )
    );

    // Check daily rate limit
    const currentCount = await readCount(env, today);
    if (currentCount >= MAX_SAVES_PER_DAY) {
      return new Response('Too Many Requests', { status: 429, headers: corsHeaders });
    }

    // Commit file via GitHub API
    const commitRes = await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPO}/contents/${path}`,
      {
        method: 'PUT',
        headers: githubHeaders,
        body: JSON.stringify({
          message: `Add recipe: ${title}`,
          content: encodedContent,
          ...(sha ? { sha } : {}),
        }),
      }
    );

    if (!commitRes.ok) {
      const errorText = await commitRes.text();
      return new Response(`GitHub API error: ${errorText}`, { status: 502, headers: corsHeaders });
    }

    // Increment daily save counter after successful commit
    await env.RATE_LIMIT.put(today, String(currentCount + 1), { expirationTtl: 172800 }); // 48h TTL

    return new Response(JSON.stringify({ slug, filename }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  },
};
