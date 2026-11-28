import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assessUrl, scoreUrl, skeleton, isIpLiteral, isPunycode,
  isHomoglyph, decodesToUrl,
} from '../src/heuristics.js';

test('known shorteners are flagged', () => {
  for (const u of ['https://bit.ly/abc123', 'https://tinyurl.com/xyz']) {
    assert.equal(assessUrl(u).suspicious, true);
  }
});

test('address literals are flagged in every encoding', () => {
  assert.ok(isIpLiteral('203.0.113.10'));          // dotted quad
  assert.ok(isIpLiteral('2001:db8::1'));           // IPv6
  assert.ok(isIpLiteral('3405803786'));            // decimal
  assert.ok(isIpLiteral('0xc000020a'));            // hexadecimal
  assert.equal(isIpLiteral('example.com'), false);
});

test('punycode and Latin homoglyph hosts are flagged', () => {
  assert.ok(isPunycode('xn--80ak6aa92e.com'));
  assert.ok(isHomoglyph('exarnple.com'));          // rn -> m
  assert.ok(isHomoglyph('examp1e.com'));           // 1 -> l
  assert.equal(isHomoglyph('example.com'), false);
  assert.equal(skeleton('exarnple'), 'example');
});

test('nested redirect URLs are flagged', () => {
  assert.ok(decodesToUrl('https%3A%2F%2Felsewhere.example%2Flogin'));
  assert.equal(decodesToUrl('aGVsbG8gd29ybGQ'), false);  // opaque token
  assert.equal(
    assessUrl('https://example.com/go?to=https%3A%2F%2Felsewhere.example%2Fx').suspicious,
    true);
});

test('ordinary URLs stay silent', () => {
  for (const u of ['https://example.com/menu',
                   'https://shop.example.com/product/1234',
                   'https://docs.example.org/handbook.pdf']) {
    const r = assessUrl(u);
    assert.equal(r.suspicious, false, `${u} should not be flagged`);
    assert.equal(r.label, 'no_structural_signal');
  }
});

test('silence is never reported as "safe"', () => {
  // The label must not imply safety: this check cannot establish it.
  assert.equal(assessUrl('https://example.com/menu').label, 'no_structural_signal');
});

test('the shortener-shape rule is off by default', () => {
  const u = 'https://s.ex-link.co/ab12';
  assert.equal(assessUrl(u).suspicious, false);
  assert.equal(assessUrl(u, { includeShortenerShape: true, threshold: 2 }).suspicious, true);
});

test('non-web QR payloads are reported, not scored', () => {
  for (const u of ['WIFI:S=Guest;T=WPA;P=secret;;', 'mailto:a@example.com', 'tel:+123']) {
    const r = assessUrl(u);
    assert.equal(r.kind, 'non_web');
    assert.equal(r.suspicious, false);
  }
});

test('hosts the browser rejects are surfaced, not silently passed', () => {
  // WHATWG URL applies IDNA ToASCII; xn--exmple-4ve does not decode.
  const r = assessUrl('https://xn--exmple-4ve.com/a', { threshold: 3 });
  assert.equal(r.kind, 'invalid');
  assert.equal(r.suspicious, true);
});

test('every verdict carries machine-readable reasons', () => {
  const r = scoreUrl('http://203.0.113.10/login/verify');
  assert.ok(Array.isArray(r.reasons) && r.reasons.length > 0);
  assert.ok(r.reasons.includes('ip_literal_host'));
  assert.ok(r.reasons.includes('plaintext_http'));
});
