/**
 * inject-faq.js
 * ─────────────
 * Liest die sichtbaren FAQ-<details>-Blöcke aus jeder HTML-Datei
 * und generiert daraus automatisch den JSON-LD FAQPage-Block.
 *
 * HTML ist die Single Source of Truth.
 * JSON-LD wird bei jedem Build neu geschrieben.
 *
 * Usage:  node js/inject-faq.js
 */

import { readFileSync, writeFileSync, readdirSync } from 'fs';
import { load } from 'cheerio';
import { join } from 'path';

const ROOT_DIR = process.cwd();
const BASE_URL = 'https://designare.at';

// Alle HTML-Dateien im Root
const htmlFiles = readdirSync(ROOT_DIR).filter(f => f.endsWith('.html'));

let updated = 0;
let skipped = 0;

for (const file of htmlFiles) {
  const filePath = join(ROOT_DIR, file);
  const html = readFileSync(filePath, 'utf-8');
  const $ = load(html, { decodeEntities: false });

  // ── 1. FAQ-Blöcke aus dem sichtbaren HTML lesen ──────

  const details = $('details[name="faq-group"], details[name="expert-faq"]');
  if (details.length === 0) {
    skipped++;
    continue;
  }

  const faqs = [];
  details.each((_, el) => {
    const question = $(el).find('summary').first().text().trim();
    let answerHtml = $(el).find('.faq-content').first().html() || '';

    // JSON-LD-Version ableiten:
    // 1. Relative Links → absolute URLs
    answerHtml = answerHtml.replace(
      /<a\s[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi,
      (match, href, text) => {
        if (href.startsWith('http') || href.startsWith('#') || href.startsWith('mailto:')) {
          return `<a href="${href}">${text}</a>`;
        }
        const absHref = `${BASE_URL}/${href.replace(/\.html$/, '')}`;
        return `<a href="${absHref}">${text}</a>`;
      }
    );

    // 2. Alle HTML-Tags außer <a> entfernen
    const answerText = answerHtml
      .replace(/<(?!\/?a[\s>])\/?[^>]+>/gi, '')
      .replace(/\s+/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .trim();

    if (question && answerText) {
      faqs.push({ question, answer: answerText });
    }
  });

  if (faqs.length === 0) {
    skipped++;
    continue;
  }

  // ── 2. JSON-LD FAQPage-Block bauen ───────────────────

  const slug = file.replace(/\.html$/, '');
  const faqPageNode = {
    '@type': 'FAQPage',
    '@id': `${BASE_URL}/${slug === 'index' ? '' : slug}#faq`,
    mainEntity: faqs.map(f => ({
      '@type': 'Question',
      name: f.question,
      acceptedAnswer: {
        '@type': 'Answer',
        text: f.answer
      }
    }))
  };

  // ── 3. JSON-LD im HTML ersetzen ──────────────────────

  let replaced = false;

  $('script[type="application/ld+json"]').each((_, el) => {
    if (replaced) return;
    try {
      const data = JSON.parse($(el).html());

      // Pattern A: @graph-Array
      if (data['@graph']) {
        const idx = data['@graph'].findIndex(n => n['@type'] === 'FAQPage');
        if (idx !== -1) {
          data['@graph'][idx] = faqPageNode;
        } else {
          data['@graph'].push(faqPageNode);
        }
        $(el).html('\n' + JSON.stringify(data, null, 2) + '\n');
        replaced = true;
        return;
      }

      // Pattern B: Standalone FAQPage-Block
      if (data['@type'] === 'FAQPage') {
        const updated = { '@context': 'https://schema.org', ...faqPageNode };
        $(el).html('\n' + JSON.stringify(updated, null, 2) + '\n');
        replaced = true;
      }
    } catch { /* skip malformed JSON-LD */ }
  });

  if (!replaced) {
    console.warn(`⚠  ${file}: Kein JSON-LD-Block gefunden → übersprungen`);
    skipped++;
    continue;
  }

  writeFileSync(filePath, $.html(), 'utf-8');
  console.log(`✓ ${file} (${faqs.length} FAQs)`);
  updated++;
}

console.log(`\n✅ ${updated} aktualisiert, ${skipped} übersprungen`);
