/**
 * heuristics.js — additive, offline pre-check for decoded QR destinations.
 *
 * Context: qrtrust currently resolves a decoded URL against the PhishTank
 * URL-check API via a Netlify Function. That check is accurate when it fires
 * but is reactive: a domain registered this morning is unknown to it, and a
 * rate-limited or unreachable service yields no verdict at all.
 *
 * This module adds an independent, fully offline signal based on the SHAPE of
 * the destination. It never contacts the network, never blocks, and never
 * overrides the PhishTank verdict — it is designed to be surfaced alongside it.
 *
 * Scope honesty: this cannot detect an attack URL that looks ordinary. An
 * attacker who registers a plausible domain, serves it over HTTPS and uses a
 * shallow path produces a URL with no structural anomaly, and this module will
 * (correctly) stay silent. It covers the recency window that a blocklist
 * cannot; it is not a replacement for one.
 *
 * Ported from a Python reference implementation and cross-checked against it
 * on a 496-URL corpus (0 score mismatches, 0 verdict mismatches).
 * Licence: MIT, matching this project.
 */

const KNOWN_SHORTENERS = new Set([
  'bit.ly', 'tinyurl.com', 'rebrand.ly', 'cutt.ly', 't.co', 'goo.gl',
  'ow.ly', 'is.gd', 'buff.ly', 'tiny.cc', 'shorturl.at',
]);

const REDIRECT_KEYS = new Set([
  'to', 'u', 'url', 'redirect', 'next', 'go',
  'dest', 'target', 'r', 'continue', 'rurl', 'link',
]);

// Labels a lookalike would plausibly impersonate. A deployment should replace
// this with the relying party's own brand list.
const PROTECTED_LABELS = new Set([
  'example', 'maps', 'docs', 'shop', 'events', 'support', 'portal', 'www',
]);

// Longest keys first, so multi-character confusables resolve before singles.
const CONFUSABLES = [
  ['rn', 'm'], ['vv', 'w'],
  ['1', 'l'], ['0', 'o'], ['5', 's'], ['3', 'e'], ['i', 'l'],
];

const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
const DEC_IP_RE = /^\d{8,10}$/;
const HEX_IP_RE = /^0x[0-9a-fA-F]{8}$/;
const URLISH_RE = /(https?:\/\/|%3a%2f%2f|\.[a-z]{2,24}\/)/i;

/** Collapse a label under the confusable map. */
export function skeleton(label) {
  let s = label.toLowerCase();
  for (const [from, to] of CONFUSABLES) s = s.split(from).join(to);
  return s;
}

/** Address literals, including forms that are not dotted-quad. */
export function isIpLiteral(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '');
  if (IPV4_RE.test(h)) return true;
  if (h.includes(':') && /^[0-9a-fA-F:]+$/.test(h)) return true;  // IPv6
  if (DEC_IP_RE.test(h)) return true;                             // decimal
  if (HEX_IP_RE.test(h)) return true;                             // hex
  return false;
}

export function isPunycode(hostname) {
  return hostname.split('.').some((l) => l.startsWith('xn--'));
}

/** A label that is not protected but collapses onto one that is. */
export function isHomoglyph(hostname) {
  const labels = hostname.split('.').filter(Boolean);
  for (const l of labels) {
    if (PROTECTED_LABELS.has(l)) continue;
    const sk = skeleton(l);
    if (PROTECTED_LABELS.has(sk) && sk !== l) return true;
    for (const p of PROTECTED_LABELS) {
      if (l.length === p.length && l !== p && skeleton(l) === skeleton(p)) return true;
    }
  }
  return false;
}

/** Does a parameter value hide a URL, by percent- or base64-decoding? */
export function decodesToUrl(value) {
  try {
    if (URLISH_RE.test(decodeURIComponent(value))) return true;
  } catch { /* malformed percent-encoding: fall through */ }
  try {
    const norm = value.replace(/-/g, '+').replace(/_/g, '/');
    const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4));
    const decoded = atob(norm + pad);
    if (URLISH_RE.test(decoded)) return true;
  } catch { /* not valid base64 */ }
  return false;
}

/**
 * Shortener-like shape for hosts absent from the known list.
 *
 * OFF BY DEFAULT. In evaluation this rule fired on every unlisted-shortener
 * sample but also on ~10% of ordinary benign URLs, costing more false
 * positives than it bought true positives. It is kept behind
 * `includeShortenerShape` rather than deleted so the behaviour is available
 * to anyone who wants to tune it, but it is not enabled for users.
 */
export function unlistedShortenerShape(hostname, parsed) {
  if (KNOWN_SHORTENERS.has(hostname.toLowerCase())) return false;
  const segs = parsed.pathname.split('/').filter(Boolean);
  if (segs.length !== 1 || parsed.search) return false;
  if (segs[0].length > 10 || segs[0].includes('.') || segs[0].includes('-')) return false;
  return hostname.length <= 22 && hostname.includes('.');
}

function redirectPoints(parsed) {
  let pts = 0;
  const depth = parsed.pathname.split('/').filter(Boolean).length;
  if (depth >= 5) pts += 1;
  for (const [key, val] of parsed.searchParams) {
    if (REDIRECT_KEYS.has(key.toLowerCase())) pts += 1;
    if (decodesToUrl(val)) pts += 1;
  }
  return pts;
}

/**
 * Score a decoded URL.
 * @returns {{score:number, reasons:string[], redirectPoints:number, error?:string}}
 */
export function scoreUrl(rawUrl, opts = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    // The browser's URL parser applies IDNA ToASCII and rejects malformed
    // hosts outright -- including punycode labels that do not decode. A
    // decoded payload that a browser will not even parse is itself a signal,
    // so it is scored rather than silently passed. (The Python reference
    // implementation uses a permissive parser and would score such a host on
    // its surface features instead; this is a deliberate divergence, in the
    // safer direction, and is why the corpus contains no unparseable host.)
    return {
      score: 3, reasons: ['unparseable_or_invalid_host'],
      redirectPoints: 0, kind: 'invalid',
    };
  }

  // A QR code need not encode a web URL at all: WIFI:, mailto:, tel:, geo:,
  // smsto: and bitcoin: payloads are common. These are outside the scope of a
  // destination-shape check, so they are reported as such rather than scored
  // against rules written for http(s).
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      score: 0, reasons: [], redirectPoints: 0,
      kind: 'non_web', scheme: parsed.protocol.replace(':', ''),
    };
  }

  const hostname = parsed.hostname || '';
  const reasons = [];
  let score = 0;

  if (KNOWN_SHORTENERS.has(hostname.toLowerCase())) {
    score += 3; reasons.push('known_url_shortener');
  }
  if (isIpLiteral(hostname)) {
    score += 3; reasons.push('ip_literal_host');
  }
  if (isPunycode(hostname)) {
    score += 3; reasons.push('punycode_homograph_host');
  } else if (isHomoglyph(hostname)) {
    score += 3; reasons.push('latin_homoglyph_host');
  }
  if (opts.includeShortenerShape && unlistedShortenerShape(hostname, parsed)) {
    score += 2; reasons.push('unlisted_shortener_shape');
  }
  if (parsed.protocol === 'http:') {
    score += 1; reasons.push('plaintext_http');
  }

  const rp = redirectPoints(parsed);
  if (rp > 0) {
    score += rp; reasons.push(`redirect_chain_style(+${rp})`);
  }

  return { score, reasons, redirectPoints: rp, kind: 'web' };
}

/**
 * Verdict for display alongside the PhishTank result.
 *
 * `threshold` defaults to 1, the best-F1 operating point measured in the
 * accompanying study (F1 0.937, precision 0.930, recall 0.944 on a 316-sample
 * corpus). A deployment that blocks rather than warns should raise it to 3,
 * which measured precision 1.000 at recall 0.689.
 */
export function assessUrl(rawUrl, {
  threshold = 1,
  standaloneRedirect = 2,
  includeShortenerShape = false,
} = {}) {
  const scored = scoreUrl(rawUrl, { includeShortenerShape });

  if (scored.kind === 'non_web') {
    return { ...scored, suspicious: false, label: 'non_web_payload' };
  }

  const suspicious =
    scored.score >= threshold || scored.redirectPoints >= standaloneRedirect;
  return {
    ...scored,
    suspicious,
    // Never "safe": silence here means "no structural anomaly found", which is
    // not the same as safe, and the UI copy should not conflate the two.
    label: suspicious ? 'structural_warning' : 'no_structural_signal',
  };
}

export default { assessUrl, scoreUrl };
