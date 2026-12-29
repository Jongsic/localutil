// Injects SEO metadata into public/*.html and regenerates sitemap.xml / robots.txt.
// Idempotent — run after adding, renaming, or editing a tool page:  node scripts/gen-seo.mjs
//
// Per page:
//   - <title>, meta description, og:title, og:description — from the SEO map below
//   - <link rel="canonical">          — the page's live URL
//   - JSON-LD (schema.org)            — WebApplication per tool, WebSite on index
// Plus: prefills the static <h1>/<p> title placeholders so crawlers that skip
// JavaScript still see the tool name and description (app.js overwrites them
// with the same registry values at runtime).
//
// SEO copy style: titles are plain keyword phrases anyone can recognize at a
// glance ("SVG to PNG / JPEG Converter"), descriptions state exactly what the
// tool does in the first sentence, then the runs-locally note.
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUB = join(ROOT, 'public');
const BASE = 'https://jongsic.github.io/localutil/';
const REPO = 'https://github.com/Jongsic/localutil';

const escapeHtml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = s => escapeHtml(s).replace(/"/g, '&quot;');

// --- Per-page SEO copy (title is used without the "— LocalUtil" suffix as the JSON-LD name) ---
const LOCAL = 'Runs 100% in your browser — nothing is uploaded.';
const SEO = {
    'index.html': {
        title: 'LocalUtil — Free Online Developer Tools, 100% Local & Private',
        desc: 'Free online developer tools — Base64, JWT decoder, JSON formatter, epoch converter, QR codes, hashes, and more. Everything runs locally in your browser; your data never leaves your machine.',
    },
    'base64.html': {
        title: 'Base64 Encode / Decode Online',
        desc: `Encode text or files to Base64 and decode Base64 back, with the SHA-256 of the original. ${LOCAL}`,
    },
    'url-encode.html': {
        title: 'URL Encode / Decode Online',
        desc: `Percent-encode and decode URLs, query strings, and cookies, with a full URL breakdown. ${LOCAL}`,
    },
    'hex-ascii.html': {
        title: 'Hex to ASCII / ASCII to Hex Converter',
        desc: `Convert hexadecimal to ASCII text and ASCII text to hex bytes. ${LOCAL}`,
    },
    'js-minify.html': {
        title: 'JavaScript Beautifier & Minifier (Terser)',
        desc: `Beautify minified or messy JavaScript into readable code, minify it with Terser, and validate JSON with exact error locations. ${LOCAL}`,
    },
    'markdown-preview.html': {
        title: 'Markdown Preview Online',
        desc: `Paste Markdown and see the rendered result instantly. ${LOCAL}`,
    },
    'json.html': {
        title: 'JSON Formatter & Validator',
        desc: `Format, validate, and explore JSON in a collapsible tree view. ${LOCAL}`,
    },
    'csv-md.html': {
        title: 'CSV to Markdown Table Converter',
        desc: `Convert CSV to a Markdown table, and Markdown tables back to CSV. ${LOCAL}`,
    },
    'diff.html': {
        title: 'Text Diff / Compare Tool',
        desc: `Compare two texts side by side and highlight the differences. ${LOCAL}`,
    },
    'regex.html': {
        title: 'Regex Tester (JavaScript)',
        desc: `Test JavaScript regular expressions with live match highlighting and capture groups. ${LOCAL}`,
    },
    'jwt.html': {
        title: 'JWT Encoder / Decoder',
        desc: 'Decode, verify, and sign JWTs (JSON Web Tokens) — HS256, RS256, ES256, EdDSA and more, with a secret, PEM key, or JWK. Runs 100% in your browser — tokens never leave your machine.',
    },
    'gpg.html': {
        title: 'GPG / PGP Key Inspector',
        desc: 'Inspect a GPG / PGP key: key ID, fingerprint, algorithm, subkeys, and expiry. Runs 100% in your browser — keys never leave your machine.',
    },
    'ssh-key.html': {
        title: 'SSH Key Converter (PEM / PuTTY PPK)',
        desc: 'Convert SSH keys: extract public keys, switch private keys between OpenSSH / PEM and PuTTY .ppk, and view any public key as OpenSSH / PEM / RFC 4716 with SHA256 and MD5 fingerprints. Runs 100% in your browser — keys never leave your machine.',
    },
    'keypair.html': {
        title: 'Key Pair Generator & Inspector (RSA / EC / Ed25519 — PEM / DER / JWK)',
        desc: 'Generate RSA, EC (P-256/384/521), Ed25519, and X25519 key pairs or symmetric secrets, download them as PEM / DER / JWK, and inspect any pasted key — algorithm, curve, key size, fingerprints. Runs 100% in your browser — keys never leave your machine.',
    },
    'keystore.html': {
        title: 'Keystore & Certificate Inspector (JKS / P12 / CRT / CSR)',
        desc: 'Read a Java or Android keystore (.jks / .p12) or a certificate file (.crt / .pem / .der / .csr / .p7b): subject, SAN, and SHA-1 / SHA-256 fingerprints with and without colons. Runs 100% in your browser.',
    },
    'password.html': {
        title: 'Password Generator',
        desc: `Generate strong random passwords with custom length and character sets. ${LOCAL}`,
    },
    'hash.html': {
        title: 'MD5 / SHA-256 Hash & HMAC Generator',
        desc: `Compute MD5, SHA-1, SHA-256, SHA-512 digests and HMAC signatures from text. ${LOCAL}`,
    },
    'totp.html': {
        title: 'TOTP Code Generator (2FA)',
        desc: 'Generate time-based one-time passwords (TOTP) from a 2FA secret key. Runs 100% in your browser — secrets never leave your machine.',
    },
    'passkey.html': {
        title: 'Passkey / WebAuthn Debugger & Tester',
        desc: 'Create and test WebAuthn passkeys against a simulated local server: decode authenticatorData, CBOR and COSE keys, and verify signatures step by step. Runs 100% in your browser — credentials never leave your machine.',
    },
    'encrypt.html': {
        title: 'Encrypt / Decrypt Text & Files (Security Key, Password, or Public Key)',
        desc: `Encrypt and decrypt text or files with AES-256-GCM, keyed by a YubiKey / security key via the WebAuthn PRF extension, a password, a raw 32-byte key, or an RSA / EC key pair. The key is derived from the source you pick, so whatever locks the data is what unlocks it, and the ciphertext comes out separately from the salt / iteration / IV parameters. ${LOCAL}`,
    },
    'mtls-cert.html': {
        title: 'Client Certificate Generator for mTLS (Private CA + P12)',
        desc: `Create a private CA and issue client certificates signed by it: the CA .crt to trust, and the client .crt, .key and a password-protected .p12 for mutual TLS. No CSR step, no OpenSSL install. ${LOCAL}`,
    },
    'sign.html': {
        title: 'Sign & Verify Text with a Security Key or Private Key',
        desc: `Sign any text with a WebAuthn security key or an EC / RSA / Ed25519 private key, in standard formats only: a compact JWS (RFC 7515) for keys, and the WebAuthn authentication response JSON for security keys. Then verify it check by check — challenge-to-message binding, rpIdHash, authenticator flags and signature. ${LOCAL}`,
    },
    'hd-wallet.html': {
        title: 'HD Wallet Deriver (BIP-39 Seed Phrase)',
        desc: 'Derive HD wallet accounts from a BIP-39 seed phrase, a raw hex root key or an encrypted keystore file, or inspect a public key: addresses, public and private keys. Runs 100% in your browser — keys never leave your machine.',
    },
    'calldata.html': {
        title: 'Ethereum ABI Encoder / Calldata Decoder',
        desc: `Encode Ethereum calldata and event topics, or decode calldata and logs — from a function signature or ABI. ${LOCAL}`,
    },
    'tx-sign.html': {
        title: 'Offline Ethereum Transaction Signer',
        desc: 'Sign an EIP-1559 or legacy transaction for any EVM chain with a private key or a Ledger and get the raw signed hex, without broadcasting it. Runs 100% in your browser — keys never leave your machine.',
    },
    'tx-decode.html': {
        title: 'Raw Transaction Decoder (Ethereum & Bitcoin)',
        desc: `Decode a raw Ethereum / EVM or Bitcoin transaction from hex: sender, recipient, calldata, fees, inputs, outputs and hashes. ${LOCAL}`,
    },
    'qr-generator.html': {
        title: 'QR Code Generator',
        desc: `Create QR codes from text or URLs, with an optional center logo. ${LOCAL}`,
    },
    'qr-reader.html': {
        title: 'QR Code Reader from Image',
        desc: 'Read and decode a QR code from an image file or screenshot. Runs 100% in your browser — images are never uploaded.',
    },
    'deeplink.html': {
        title: 'Deep Link & Universal Link Tester',
        desc: `Build custom-scheme, universal / app link, and Android intent URLs for any path, each with a QR code, and share the whole set as a link or QR. ${LOCAL}`,
    },
    'ico.html': {
        title: 'ICO Converter (PNG to ICO)',
        desc: 'Convert PNG images into a multi-resolution Windows .ico favicon file, or inspect an existing .ico. Runs 100% in your browser — images are never uploaded.',
    },
    'gif.html': {
        title: 'GIF Maker / Frame Inspector',
        desc: 'Create an animated GIF from images, and inspect the frames of an existing GIF. Runs 100% in your browser — images are never uploaded.',
    },
    'passport-photo.html': {
        title: 'Passport Photo Maker (3.5 x 4.5 cm)',
        desc: 'Fit a photo into a 3.5 x 4.5 cm passport frame and export 413 x 531 px at 300 DPI. Runs 100% in your browser — photos are never uploaded.',
    },
    'csv-view.html': {
        title: 'CSV Viewer (TSV, DIF, any delimiter)',
        desc: `Open a CSV, TSV or DIF file — or paste a copied range — and view it as a table with every value kept exactly as written: no numbers, dates or leading zeros reinterpreted. Any delimiter, auto-detected encoding (UTF-8, EUC-KR / CP949 …), filter and sort. ${LOCAL}`,
    },
    'php-serialize.html': {
        title: 'PHP Unserialize / Serialize Online',
        desc: `Unserialize PHP serialize() strings — a:2:{s:4:"name";…} — into a collapsible tree and JSON, or serialize JSON back to PHP. Objects, protected and private properties, references and nested serialized strings included; lengths counted in UTF-8 bytes. ${LOCAL}`,
    },
    'unicode-hygiene.html': {
        title: 'Invisible Unicode Character Detector & Remover',
        desc: `Find zero-width spaces, direction overrides (Trojan Source), tag characters and other invisible Unicode in text, decode hidden messages, and remove them with a list of every change. Hide your own message or a per-recipient watermark without changing how the text looks. ${LOCAL}`,
    },
    'sqlite.html': {
        title: 'SQLite Viewer & SQL Runner',
        desc: `Open a .sqlite / .db file to browse its tables, views and indexes — rows with paging and sorting, CREATE statements and columns — and run SQL against it, then download the changed database. ${LOCAL}`,
    },
    'pdf-imposition.html': {
        title: 'PDF Booklet & Print Layout (2 pages per side)',
        desc: `Lay out PDF pages two per side for double-sided printing — a saddle-stitch booklet (side or top binding), cut-and-stack sheets, or plain 2-up. Join several PDFs, pick pages, crop print-shop margins. ${LOCAL}`,
    },
    'pdf-recolor.html': {
        title: 'PDF Background Color Remover',
        desc: `Replace colored page and picture backgrounds in a PDF with white (or any color) to save ink and print cleaner. Fonts and vector art stay untouched. ${LOCAL}`,
    },
    'pdf-upscale.html': {
        title: 'PDF Image Upscaler (AI, in-browser)',
        desc: `Sharpen the low-resolution pictures inside a PDF with an AI super-resolution model that runs in your browser (WebGPU or CPU). Text and vector art stay untouched. ${LOCAL}`,
    },
    'image-resize.html': {
        title: 'Image Resizer (cm / inch / px + DPI)',
        desc: 'Place an image on a custom-size canvas in cm, inches, or pixels at a chosen DPI, and export it. Runs 100% in your browser — images are never uploaded.',
    },
    'svg-to-image.html': {
        title: 'SVG to PNG / JPEG Converter',
        desc: `Convert SVG markup or .svg files to PNG or JPEG — copy the result or download it. ${LOCAL}`,
    },
    'image-base64.html': {
        title: 'Image to Base64 Data URI Converter',
        desc: `Convert an image to a Base64 data URI and decode data URIs back to images. Resize first, cap how long the output may get, compare PNG / JPEG / WebP sizes, and copy the ready-made HTML img or CSS background snippet. ${LOCAL}`,
    },
    'paste-board.html': {
        title: 'Clipboard Paste Board — Save Screenshots & Text',
        desc: `Paste screenshots, copied images and text into a list, view images at their original size, copy them back or download each as a file. Kept only while the tab is open. ${LOCAL}`,
    },
    'epoch.html': {
        title: 'Epoch / Unix Timestamp Converter',
        desc: `Convert Unix timestamps (seconds or milliseconds) to human-readable dates, and dates back to timestamps. ${LOCAL}`,
    },
    'cron.html': {
        title: 'Cron Expression Parser',
        desc: `Explain a cron expression in plain English and preview its next run times. ${LOCAL}`,
    },
    'cidr.html': {
        title: 'CIDR Calculator (IPv4 / IPv6 Subnet)',
        desc: `Calculate network, broadcast, host range, netmask and wildcard from a CIDR — with adjacent blocks, subnet splitting, IP membership check, and IP range to CIDR. ${LOCAL}`,
    },
    'iam-diff.html': {
        title: 'AWS IAM Policy Diff / Compare',
        desc: `Compare two AWS IAM policy sets by the permissions they actually grant — statements flattened, wildcards matched as wildcards, explicit Deny applied — or diff them statement by statement as written. ${LOCAL}`,
    },
    'iam-normalize.html': {
        title: 'AWS IAM Policy Normalizer',
        desc: `Merge duplicate and overlapping statements in an AWS IAM policy into one canonical document — sorted, deduplicated, and measured against the policy size limit. ${LOCAL}`,
    },
    'pwa-check.html': {
        title: 'PWA Install Checker (Manifest & Service Worker)',
        desc: 'Audit PWA installability from page HTML and manifest JSON — install criteria checklist, icon previews, maskable safe zone, and service worker guidance. Runs in your browser.',
    },
    'seo-check.html': {
        title: 'SEO Meta Tag Checker',
        desc: 'Audit title, description, canonical, robots, Open Graph, and JSON-LD from a page URL or pasted HTML — with search and social previews. Runs in your browser.',
    },
    'tg-bot.html': {
        title: 'Telegram Bot Update Logger',
        desc: 'Poll a Telegram bot\'s getUpdates from your browser and inspect incoming updates as JSON. Your bot token is only ever sent to api.telegram.org.',
    },
};

// --- Tool registry, parsed from app.js (single source of truth) ---
const appJs = await readFile(join(PUB, 'app.js'), 'utf8');
const tools = new Map();
for (const m of appJs.matchAll(/\{ file: '([^']+)', name: '([^']+)', desc: '([^']+)'/g)) {
    tools.set(m[1], { name: m[2], desc: m[3] });
}
if (!tools.size) throw new Error('could not parse TOOLS from public/app.js');

function gitLastMod(file) {
    try {
        const out = execFileSync('git', ['log', '-1', '--format=%cs', '--', join('public', file)],
            { cwd: ROOT, encoding: 'utf8' }).trim();
        if (out) return out;
    } catch { /* fall through */ }
    return new Date().toISOString().slice(0, 10);
}

const sitemapEntries = [];
const files = (await readdir(PUB)).filter(f => f.endsWith('.html')).sort();

for (const file of files) {
    let html = await readFile(join(PUB, file), 'utf8');

    // Redirect stubs (meta refresh) stay out of the sitemap and get no metadata.
    if (html.includes('http-equiv="refresh"')) continue;

    const isIndex = file === 'index.html';
    const url = isIndex ? BASE : BASE + file;
    const tool = tools.get(file);

    // --- title / description / OG copy from the SEO map ---
    const seo = SEO[file];
    if (!seo) console.warn(`! no SEO entry for ${file} — add one to scripts/gen-seo.mjs`);
    const fullTitle = seo ? (isIndex ? seo.title : `${seo.title} — LocalUtil`) : null;
    if (seo) {
        html = html.replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(fullTitle)}</title>`);
        html = html.replace(/(<meta name="description" content=")[^"]*(">)/, `$1${escapeAttr(seo.desc)}$2`);
        html = html.replace(/(<meta property="og:title" content=")[^"]*(">)/, `$1${escapeAttr(fullTitle)}$2`);
        html = html.replace(/(<meta property="og:description" content=")[^"]*(">)/, `$1${escapeAttr(seo.desc)}$2`);
    }
    const description = seo ? seo.desc
        : html.match(/<meta name="description" content="([^"]*)">/)?.[1].replace(/&amp;/g, '&') ?? '';

    // --- canonical: drop any existing one, re-insert after the description meta ---
    html = html.replace(/^\s*<link rel="canonical"[^>]*>\n/m, '');
    html = html.replace(/^(\s*)(<meta name="description"[^>]*>\n)/m,
        `$1$2$1<link rel="canonical" href="${url}">\n`);

    // --- JSON-LD: drop any existing block, re-insert before <!-- /social --> ---
    const ld = isIndex
        ? {
            '@context': 'https://schema.org',
            '@type': 'WebSite',
            name: 'LocalUtil',
            url: BASE,
            description,
            sameAs: [REPO],
        }
        : {
            '@context': 'https://schema.org',
            '@type': 'WebApplication',
            name: seo ? seo.title : tool ? tool.name : file,
            url,
            description,
            applicationCategory: 'DeveloperApplication',
            operatingSystem: 'Any',
            offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
            isPartOf: { '@type': 'WebSite', name: 'LocalUtil', url: BASE },
        };
    html = html.replace(/^\s*<script type="application\/ld\+json">[\s\S]*?<\/script>\n/m, '');
    html = html.replace(/^(\s*)(<!-- \/social -->)/m,
        `$1<script type="application/ld+json">${JSON.stringify(ld)}</script>\n$1$2`);

    // --- static <h1>/<p> prefill so the heading survives without JavaScript ---
    const h1 = tool ? tool.name : (isIndex ? 'LocalUtil' : null);
    const desc = tool ? tool.desc : (isIndex ? 'A clean set of developer utilities' : null);
    if (h1) {
        html = html.replace(/(<h1 id="current-tool-title">)[^<]*(<\/h1>)/, `$1${escapeHtml(h1)}$2`);
        html = html.replace(/(<p id="current-tool-desc" class="topbar-desc">)[^<]*(<\/p>)/, `$1${escapeHtml(desc)}$2`);
    }

    await writeFile(join(PUB, file), html);
    sitemapEntries.push({ url, lastmod: gitLastMod(file), priority: isIndex ? '1.0' : '0.8' });
}

// --- sitemap.xml ---
const sitemap = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    sitemapEntries.map(e =>
        `  <url>\n    <loc>${e.url}</loc>\n    <lastmod>${e.lastmod}</lastmod>\n    <priority>${e.priority}</priority>\n  </url>`
    ).join('\n') + '\n</urlset>\n';
await writeFile(join(PUB, 'sitemap.xml'), sitemap);

// --- robots.txt ---
await writeFile(join(PUB, 'robots.txt'),
    `User-agent: *\nAllow: /\n\nSitemap: ${BASE}sitemap.xml\n`);

console.log(`updated ${sitemapEntries.length} pages, sitemap.xml, robots.txt`);
