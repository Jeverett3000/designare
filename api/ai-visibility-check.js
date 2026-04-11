// api/ai-visibility-check.js - KI-Sichtbarkeits-Check (Modular)
// ─── V2 CHANGELOG ───
// NEU: Cache-Versionierung (CACHE_VERSION) — alte Einträge werden bei Deploy automatisch ignoriert
// NEU: Separate Gemini-Instanz (modelLight) für Branchenerkennung ohne Search-Quota
// NEU: Zentrale Konstanten aus vis-constants.js
// NEU: companyName im Response für Frontend
// FIX: Firmenname aus Test 1 → Test 2+3 Prompts
// FIX: testType an isDomainMentioned übergeben
// FIX: Score dynamisch normalisiert (100 auch ohne ChatGPT)
// FIX: Reputation-Teiler nur Tests mit echtem Sentiment
// FIX: ChatGPT fehler-Tests rausfiltern bei Score

import { GoogleGenerativeAI } from "@google/generative-ai";
import * as cheerio from 'cheerio';
import { URL } from 'url';
import dns from 'dns/promises';
import { checkRateLimit, incrementRateLimit, getClientIP } from './rate-limiter.js';
import { trackVisibilityCheckStats } from './evita-track.js';
import { Redis } from '@upstash/redis';

import { chatGPTQuery, detectIndustryFromResponse } from './vis-ai-clients.js';
import { isDomainMentioned, isSubstantialBusinessResponse, validateAndCleanDomain, sanitizeIndustry, extractCompanyName } from './vis-domain-detection.js';
import { escapeHTML, stripHTML, formatResponseText } from './vis-text-formatting.js';
import { analyzeSentiment } from './vis-sentiment.js';
import { trackVisibilityCheck, sendCheckNotification } from './vis-notifications.js';
import { CACHE_VERSION, SCORE_WEIGHTS } from './vis-constants.js';

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const redis = Redis.fromEnv();

const DAILY_LIMIT = 3;

// Fix 15: Bewertungsportale & bekannte Plattformen aus Competitor-Liste ausschließen
const EXCLUDED_DOMAINS = [
  'google', 'schema.org', 'openai', 'facebook.com', 'instagram.com', 'linkedin.com',
  'xing.com', 'twitter.com', 'x.com', 'youtube.com', 'wikipedia.org',
  'trustpilot.com', 'provenexpert.com', 'kununu.com', 'yelp.com', 'tripadvisor.com',
  'herold.at', 'gelbeseiten.de', 'wko.at', 'firmenabc.at', 'foursquare.com',
  'jameda.de', 'docfinder.at', 'anwalt.de', 'rechtsanwalt.com'
];

// Fix 2: SSRF-Schutz — private IPs blocken
function isPrivateIP(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4) return true; // IPv6 / ungültig → blocken
  return (
    parts[0] === 10 ||
    parts[0] === 127 ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 169 && parts[1] === 254) ||
    parts[0] === 0
  );
}

async function safeFetch(urlString, options = {}) {
  const parsed = new URL(urlString);
  const addresses = await dns.resolve4(parsed.hostname);
  if (addresses.some(isPrivateIP)) {
    throw new Error('Domain löst auf eine interne IP auf – Crawl abgebrochen.');
  }
  return fetch(urlString, { ...options, redirect: 'manual' });
}

// Erkennt ob die Antwort eine "nicht gefunden"-Aussage ist
function isNegativeResponse(text) {
  const lower = text.toLowerCase();
  const negativePatterns = [
    'keine informationen', 'keine ergebnisse', 'keine bewertungen',
    'nicht gefunden', 'nicht bekannt', 'nichts gefunden', 'nichts bekannt',
    'habe ich keine', 'liegen mir keine', 'sind mir keine',
    'konnte ich nicht finden', 'keine daten', 'keine treffer',
    'no information', 'not found', 'no results',
    'leider keine', 'dazu liegen keine', 'existiert nicht',
    'ist mir nicht bekannt', 'kann ich nicht bestätigen',
    'mir nicht bekannt', 'keine hinweise', 'keine erwähnungen',
    'keine relevanten', 'wurden keine', 'habe keine',
    'liegen keine informationen vor', 'nicht verifizieren'
  ];
  return negativePatterns.some(p => lower.includes(p));
}

// =================================================================
// MAIN HANDLER
// =================================================================
export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  const clientIP = getClientIP(req);
  const rateCheck = await checkRateLimit(clientIP, 'visibility', DAILY_LIMIT);
  
  if (!rateCheck.allowed) {
    return res.status(429).json({ 
      success: false,
      message: 'Tageslimit erreicht (3 Checks pro Tag). Bitte morgen wieder versuchen.',
      remaining: 0
    });
  }

  try {
    const { domain, industry, brandName, standort } = req.body;
    
    const cleanBrand = brandName?.trim() || null;
    const cleanStandort = standort?.trim() || null;
    const locationHint = cleanStandort ? ` Standort/Region: ${cleanStandort}.` : '';
    
    // Domain ODER Firmenname muss angegeben sein
    let cleanDomain = null;
    if (domain?.trim()) {
      const domainValidation = validateAndCleanDomain(domain);
      if (!domainValidation.valid) {
        return res.status(400).json({ success: false, message: domainValidation.error });
      }
      cleanDomain = domainValidation.domain;
    }
    
    if (!cleanDomain && !cleanBrand) {
      return res.status(400).json({ success: false, message: 'Bitte gib eine Domain oder einen Firmennamen ein.' });
    }

    // searchLabel: was in Prompts & UI als Hauptbegriff verwendet wird
    const searchLabel = cleanDomain || cleanBrand;
    const hasDomain = !!cleanDomain;
    const cleanIndustry = sanitizeIndustry(industry);
    
    // =================================================================
    // REDIS CACHING — mit Versionierung
    // Cache-Key enthält CACHE_VERSION → bei Code-Änderung Version hochzählen
    // → alte Einträge werden automatisch ignoriert (und nach 24h von Redis gelöscht)
    // =================================================================
    const brandSuffix = cleanBrand ? `:${cleanBrand.toLowerCase().replace(/\s+/g, '-')}` : '';
    const locationSuffix = cleanStandort ? `:${cleanStandort.toLowerCase().replace(/\s+/g, '-')}` : '';
    const industrySuffix = cleanIndustry ? `:${cleanIndustry.toLowerCase().replace(/\s+/g, '-')}` : '';
    const cacheKey = `visibility_${CACHE_VERSION}:${cleanDomain || 'brand'}${brandSuffix}${locationSuffix}${industrySuffix}`;
    try {
      const cachedResult = await redis.get(cacheKey);
      if (cachedResult) {
        console.log(`⚡ CACHE HIT (${CACHE_VERSION}): Lade Ergebnisse für ${searchLabel} aus Redis.`);
        // Fix 9: Cache-Hits verbrauchen kein Rate-Limit (keine API-Kosten)
        cachedResult.meta.remainingChecks = rateCheck.remaining;
        cachedResult.cached = true;
        return res.status(200).json(cachedResult);
      }
    } catch (e) {
      console.warn(`⚠️ Cache Error: Konnte Redis nicht lesen (${e.message})`);
    }

    console.log(`🔍 AI Visibility Check: ${searchLabel} (Branche: ${cleanIndustry || 'auto'})`);
    await incrementRateLimit(clientIP, 'visibility');

    // Gemini MIT Google Search (für die eigentlichen Tests)
    const modelWithSearch = genAI.getGenerativeModel({ 
      model: "gemini-2.5-flash",
      generationConfig: { temperature: 0.2, maxOutputTokens: 1500 }
    });

    // NEU: Gemini OHNE Search (für Branchenerkennung — spart Search-Quota)
    const modelLight = genAI.getGenerativeModel({ 
      model: "gemini-2.5-flash",
      generationConfig: { temperature: 0.1, maxOutputTokens: 50 }
    });

    // =================================================================
    // PHASE 1: Domain-Analyse (Crawling)
    // =================================================================
    let domainAnalysis = {
      hasSchema: false,
      schemaTypes: [],
      hasAboutPage: false,
      hasContactPage: false,
      hasAuthorInfo: false,
      title: '',
      description: '',
      crawlError: null
    };

    if (hasDomain) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      
      // Fix 2: SSRF-safe fetch with redirect protection
      let response;
      let redirectCount = 0;
      let currentUrl = `https://${cleanDomain}`;
      
      while (redirectCount < 5) {
        response = await safeFetch(currentUrl, {
          signal: controller.signal,
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AIVisibilityBot/1.0)' }
        });
        
        if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.get('location')) {
          currentUrl = new URL(response.headers.get('location'), currentUrl).href;
          redirectCount++;
          continue;
        }
        break;
      }
      
      if (redirectCount >= 5) {
        throw new Error('Zu viele Redirects – Crawl abgebrochen.');
      }
      clearTimeout(timeout);
      
      const MAX_HTML_SIZE = 5 * 1024 * 1024;
      
      const contentLength = parseInt(response.headers.get('content-length') || '0');
      if (contentLength > MAX_HTML_SIZE) {
        throw new Error(`Seite zu groß (${Math.round(contentLength / 1024 / 1024)} MB). Max: 5 MB.`);
      }
      
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      const htmlChunks = [];
      let totalBytes = 0;
      
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        
        totalBytes += value.length;
        if (totalBytes > MAX_HTML_SIZE) {
          reader.cancel();
          console.log(`⚠️ HTML abgeschnitten bei ${Math.round(totalBytes / 1024)} KB`);
          break;
        }
        
        htmlChunks.push(decoder.decode(value, { stream: true }));
      }
      
      htmlChunks.push(decoder.decode());
      const html = htmlChunks.join('');
      
      const $ = cheerio.load(html);
      
      $('script[type="application/ld+json"]').each((_, el) => {
        try {
          const parsed = JSON.parse($(el).html());
          domainAnalysis.hasSchema = true;
          const extractTypes = (obj) => {
            if (obj['@type']) {
              const types = Array.isArray(obj['@type']) ? obj['@type'] : [obj['@type']];
              domainAnalysis.schemaTypes.push(...types);
            }
            if (obj['@graph']) obj['@graph'].forEach(extractTypes);
          };
          extractTypes(parsed);
        } catch (e) {}
      });
      
      const schemaTypesLower = domainAnalysis.schemaTypes.map(t => t.toLowerCase());
      
      const allHrefs = [];
      $('a[href]').each((_, el) => allHrefs.push($(el).attr('href').toLowerCase()));
      
      $('script, style, noscript').remove();
      const visibleText = $('body').text().replace(/\s+/g, ' ').toLowerCase();
      
      const aboutKeywords = ['about', 'über-uns', 'ueber-uns', 'about-us', 'who-we-are', 'unser-team', 'das-sind-wir', '/team', '#about', '#über-uns', '#ueber-uns', '#team'];
      const hasAboutLink = allHrefs.some(href => aboutKeywords.some(kw => href.includes(kw)));
      const hasAboutSchema = schemaTypesLower.includes('aboutpage');
      const hasAboutText = /über uns|about us|unser team|über michael|über den gründer|about the founder/.test(visibleText);
      const hasAboutSection = $('[id]').toArray().some(el => 
        /^(about|ueber-uns|über-uns|team|michael|founder|gruender)$/i.test($(el).attr('id'))
      );
      domainAnalysis.hasAboutPage = hasAboutLink || hasAboutSection || (hasAboutSchema && hasAboutText);
      
      const contactKeywords = ['kontakt', 'contact', 'impressum', 'imprint', 'legal-notice', 'contact-us'];
      const hasContactLink = allHrefs.some(href => contactKeywords.some(kw => href.includes(kw)));
      const hasContactSchema = schemaTypesLower.includes('contactpage');
      const hasContactInfo = $('a[href^="tel:"], a[href^="mailto:"]').length > 0;
      const hasImpressumText = /impressum|kontakt|contact/.test(visibleText);
      domainAnalysis.hasContactPage = hasContactLink || hasContactSchema || (hasContactInfo && hasImpressumText);
      
      const hasAuthorSchema = ['person', 'author', 'profilepage'].some(t => schemaTypesLower.includes(t));
      
      let hasAuthorInSchema = false;
      $('script[type="application/ld+json"]').each((_, el) => {
        try {
          const data = JSON.parse($(el).html());
          const checkPerson = (obj) => {
            if (!obj) return;
            const type = Array.isArray(obj['@type']) ? obj['@type'] : [obj['@type'] || ''];
            if (type.some(t => t.toLowerCase() === 'person') && (obj.jobTitle || obj.name || obj.familyName)) {
              hasAuthorInSchema = true;
            }
            if (obj.author && typeof obj.author === 'object') hasAuthorInSchema = true;
            if (obj.creator && typeof obj.creator === 'object') hasAuthorInSchema = true;
            if (obj['@graph']) obj['@graph'].forEach(checkPerson);
          };
          checkPerson(data);
        } catch (e) {}
      });
      
      const hasAuthorText = /\b(?:geschäftsführer|inhaber|gründer|founder|ceo|geschäftsleitung|managing director)\b/.test(visibleText);
      const hasMetaAuthor = $('meta[name="author"]').attr('content')?.trim().length > 0;
      const hasByline = $('[class*="author"], [class*="byline"], [class*="writer"]').length > 0;
      
      domainAnalysis.hasAuthorInfo = hasAuthorInSchema || hasMetaAuthor || hasAuthorText || (hasAuthorSchema && hasByline);
      
      console.log(`   E-E-A-T Signals (Cheerio):`);
      console.log(`     About: link=${hasAboutLink}, section=${hasAboutSection}, schema=${hasAboutSchema}, text=${hasAboutText} → ${domainAnalysis.hasAboutPage}`);
      console.log(`     Contact: link=${hasContactLink}, schema=${hasContactSchema}, tel/mailto=${hasContactInfo}, text=${hasImpressumText} → ${domainAnalysis.hasContactPage}`);
      console.log(`     Author: schema=${hasAuthorSchema}, schemaData=${hasAuthorInSchema}, meta=${hasMetaAuthor}, text=${hasAuthorText}, byline=${hasByline} → ${domainAnalysis.hasAuthorInfo}`);

      const $full = cheerio.load(html);
      domainAnalysis.title = $full('title').first().text().trim();
      domainAnalysis.description = $full('meta[name="description"]').attr('content')?.trim() || '';
      
    } catch (error) {
      domainAnalysis.crawlError = error.message;
    }
    } else {
      domainAnalysis.crawlError = 'Kein Domain angegeben – nur Namenssuche';
    }

    // =================================================================
    // PHASE 2: Gemini Tests (Sequentiell für Branchenerkennung)
    // =================================================================
    
    const testResults = [];
    let detectedIndustry = cleanIndustry;
    let companyName = cleanBrand;
    if (companyName) {
      console.log(`   → Firmenname vom User: "${companyName}"`);
    }
    
    const genericIndustries = [
      'online shop', 'onlineshop', 'webshop', 'shop', 'e-commerce', 'ecommerce',
      'webseite', 'website', 'homepage', 'firma', 'unternehmen', 'dienstleistung',
      'dienstleister', 'handel', 'geschäft', 'gewerbe', 'betrieb'
    ];
    const isGenericIndustry = cleanIndustry && genericIndustries.includes(cleanIndustry.toLowerCase().trim());

    // ==================== TEST 1: BEKANNTHEIT ====================
    console.log(`🧪 Test 1: Bekanntheit im Web...`);
    
    let knowledgeResponse = '';
    try {
      const brandHint = (companyName && hasDomain) ? ` (auch bekannt als "${companyName}")` : '';
      const knowledgePrompt = `Suche nach **${searchLabel}**${brandHint} und beschreibe kurz:${locationHint}
- Was bietet dieses${hasDomain ? 's Unternehmen' : ' Person/Unternehmen'} an? (Produkte/Dienstleistungen)
- In welcher Branche ist ${hasDomain ? 'es' : 'sie/es'} tätig?
- Wo ist der Standort?

Antworte in 3-5 Sätzen. Schreibe Firmennamen **fett**. 
Fokus auf den DACH-Raum (Deutschland, Österreich, Schweiz).
Falls nichts gefunden: "Zu **${searchLabel}** wurden keine Informationen gefunden."

WICHTIG: Beginne DIREKT mit dem Inhalt, keine Einleitung.`;

      const result = await modelWithSearch.generateContent({
        contents: [{ role: "user", parts: [{ text: knowledgePrompt }] }],
        tools: [{ googleSearch: {} }]
      });
      
      knowledgeResponse = result.response.text();
      const formattedKnowledge = formatResponseText(knowledgeResponse);
      
      const plainKnowledge = stripHTML(formattedKnowledge);
      let mentioned = false;
      
      if (hasDomain) {
        mentioned = isDomainMentioned(plainKnowledge, cleanDomain, 'knowledge');
        if (!mentioned) {
          mentioned = isSubstantialBusinessResponse(plainKnowledge, cleanDomain, 'knowledge');
          if (mentioned) console.log(`   → Content-Fallback: Substanzielle Antwort erkannt trotz fehlendem Domain-Match`);
        }
      }
      
      // Firmenname-Match (für Brand-Only UND als Domain-Fallback)
      if (!mentioned && companyName) {
        if (plainKnowledge.toLowerCase().includes(companyName.toLowerCase()) && !isNegativeResponse(plainKnowledge)) {
          mentioned = true;
          console.log(`   → Firmenname-Match (Knowledge): "${companyName}" gefunden`);
        }
      }
      
      const sentiment = await analyzeSentiment(formattedKnowledge, 'knowledge', mentioned);
      
      // Firmennamen aus Roh-Antwort extrahieren (nur wenn nicht vom User vorgegeben)
      if (!companyName && hasDomain) {
        companyName = extractCompanyName(knowledgeResponse, cleanDomain);
        if (companyName) {
          console.log(`   → Firmenname extrahiert: "${companyName}"`);
        }
      }
      
      testResults.push({
        id: 'knowledge',
        description: 'Bekanntheit im Web',
        mentioned,
        sentiment,
        competitors: [],
        response: formattedKnowledge,
        groundingUsed: true,
        engine: 'gemini'
      });
      
      console.log(`   → ${mentioned ? '✅ Erwähnt' : '❌ Nicht erwähnt'} | Sentiment: ${sentiment}`);
      
      // NEU: modelLight statt modelWithSearch für Branchenerkennung
      if ((!cleanIndustry || isGenericIndustry) && mentioned) {
        const autoDetected = await detectIndustryFromResponse(modelLight, knowledgeResponse, cleanDomain || searchLabel);
        if (autoDetected) {
          detectedIndustry = autoDetected;
          console.log(`   → Branche erkannt: ${detectedIndustry} (${isGenericIndustry ? 'generische Eingabe überschrieben' : 'auto-detected'})`);
        }
      }
      
    } catch (error) {
      testResults.push({
        id: 'knowledge',
        description: 'Bekanntheit im Web',
        mentioned: false,
        sentiment: 'fehler',
        competitors: [],
        response: '❌ Test fehlgeschlagen: ' + escapeHTML(error.message),
        groundingUsed: true,
        engine: 'gemini'
      });
    }
    
    await new Promise(resolve => setTimeout(resolve, 800));

    // Fix 12: ChatGPT parallel zu Gemini Tests 2+3 starten
    const chatGptResults = [];
    const hasChatGPT = !!process.env.OPENAI_API_KEY;
    let chatGptPromise = null;
    
    if (hasChatGPT) {
      console.log(`🤖 ChatGPT Cross-Check startet (parallel)...`);
      
      const chatGptCompanyHint = (companyName && hasDomain) ? ` (auch bekannt als "${companyName}")` : '';
      
      const chatGptTestDefs = [
        {
          id: 'chatgpt_knowledge',
          description: 'Bekanntheit (ChatGPT)',
          prompt: hasDomain 
            ? `Was weißt du über die Website ${cleanDomain}${chatGptCompanyHint}?${locationHint} Beschreibe kurz:
- Was bietet dieses Unternehmen an?
- In welcher Branche ist es tätig?
- Wo ist der Standort?

Antworte in 3-5 Sätzen auf Deutsch. Schreibe Firmennamen **fett**.
Fokus auf den DACH-Raum (Deutschland, Österreich, Schweiz).
Falls du nichts weißt: "Zu **${cleanDomain}** habe ich keine Informationen."

WICHTIG: Beginne DIREKT mit dem Inhalt.`
            : `Was weißt du über **${searchLabel}**?${locationHint} Beschreibe kurz:
- Was bietet diese Person / dieses Unternehmen an?
- In welcher Branche ist sie/es tätig?
- Wo ist der Standort?

Antworte in 3-5 Sätzen auf Deutsch. Schreibe Namen **fett**.
Fokus auf den DACH-Raum (Deutschland, Österreich, Schweiz).
Falls du nichts weißt: "Zu **${searchLabel}** habe ich keine Informationen."

WICHTIG: Beginne DIREKT mit dem Inhalt.`
        },
        {
          id: 'chatgpt_reviews',
          description: 'Online-Reputation (ChatGPT)',
          prompt: `Suche nach Bewertungen und Rezensionen zu **${searchLabel}**.${locationHint}${chatGptCompanyHint}

Prüfe: Google Reviews, Trustpilot, ProvenExpert, Kununu und ähnliche Plattformen.

Fasse zusammen:
- Bewertung (Sterne/Score)
- Was sagen Kunden?
- Wie viele Bewertungen gibt es?

Antworte auf Deutsch. Schreibe Plattformnamen **fett**.
Fokus auf den DACH-Raum (Deutschland, Österreich, Schweiz).
Falls keine Bewertungen gefunden: "Zu **${searchLabel}** wurden keine Online-Bewertungen gefunden."

WICHTIG: Beginne DIREKT mit dem Inhalt.`
        },
        {
          id: 'chatgpt_mentions',
          description: 'Externe Erwähnungen (ChatGPT)',
          prompt: hasDomain
            ? `Suche nach EXTERNEN Erwähnungen von **${cleanDomain}**${chatGptCompanyHint} auf ANDEREN Websites.${locationHint}

WICHTIG: 
- NUR Erwähnungen auf FREMDEN Domains zählen!
- Unterseiten oder Artikel AUF ${cleanDomain} selbst sind KEINE externen Erwähnungen.

Prüfe:
- Branchenverzeichnisse (Herold, WKO, Gelbe Seiten, etc.)
- Artikel und Blogs auf ANDEREN Websites
- Social Media Profile (LinkedIn, XING, Facebook, etc.)
- Bewertungsportale und Verzeichnisse

Liste die gefundenen EXTERNEN Erwähnungen auf. Schreibe Quellennamen **fett**.
Fokus auf den DACH-Raum (Deutschland, Österreich, Schweiz).
Falls nichts gefunden: "Zu **${cleanDomain}** wurden keine externen Erwähnungen gefunden."

WICHTIG: Beginne DIREKT mit dem Inhalt.`
            : `Suche nach Erwähnungen von **${searchLabel}** im Internet.${locationHint}

Prüfe:
- Branchenverzeichnisse (Herold, WKO, Gelbe Seiten, etc.)
- Artikel und Blogs
- Social Media Profile (LinkedIn, XING, Facebook, etc.)
- Bewertungsportale und Verzeichnisse

Liste die gefundenen Erwähnungen auf. Schreibe Quellennamen **fett**.
Fokus auf den DACH-Raum (Deutschland, Österreich, Schweiz).
Falls nichts gefunden: "Zu **${searchLabel}** wurden keine Erwähnungen gefunden."

WICHTIG: Beginne DIREKT mit dem Inhalt.`
        }
      ];
      
      // Promise starten, aber NICHT awaiten — läuft parallel zu Tests 2+3
      chatGptPromise = Promise.all(chatGptTestDefs.map(async (test) => {
        try {
          console.log(`🤖 ChatGPT Test: ${test.description}...`);
          
          const rawText = await chatGPTQuery(test.prompt, { useSearch: true });
          const text = formatResponseText(rawText);
          
          // Test-Typ aus ID ableiten (chatgpt_knowledge → knowledge, chatgpt_reviews → reviews, etc.)
          const testType = test.id.replace('chatgpt_', '');
          
          let mentioned = false;
          
          if (hasDomain) {
            mentioned = isDomainMentioned(stripHTML(text), cleanDomain, testType);
            if (!mentioned) {
              mentioned = isSubstantialBusinessResponse(stripHTML(text), cleanDomain, testType);
              if (mentioned) console.log(`   → Content-Fallback (ChatGPT ${testType}): Substanzielle Antwort erkannt`);
            }
          }
          
          if (!mentioned && companyName) {
            if (stripHTML(text).toLowerCase().includes(companyName.toLowerCase()) && !isNegativeResponse(stripHTML(text))) {
              mentioned = true;
              console.log(`   → Firmenname-Match (ChatGPT ${testType}): "${companyName}" gefunden`);
            }
          }
          
          const sentiment = await analyzeSentiment(text, testType, mentioned);
          
          const domainBase = hasDomain ? cleanDomain.replace(/\.[^.]+$/, '') : '';
          const domainRegex = /(?:https?:\/\/)?(?:www\.)?([a-zA-Z0-9][-a-zA-Z0-9]*\.[a-zA-Z]{2,}(?:\.[a-zA-Z]{2,})?)/gi;
          const matches = text.match(domainRegex) || [];
          const competitors = [...new Set(matches)]
            .map(d => d.replace(/^https?:\/\//, '').replace(/^www\./, '').toLowerCase())
            .filter(c => (!domainBase || !c.includes(domainBase)) && !EXCLUDED_DOMAINS.some(ex => c.includes(ex)))
            .slice(0, 8);
          
          console.log(`   → ${mentioned ? '✅ Erwähnt' : '❌ Nicht erwähnt'} | Sentiment: ${sentiment}`);
          
          return {
            id: test.id,
            description: test.description,
            mentioned,
            sentiment,
            competitors,
            response: text.length > 1200 ? text.substring(0, 1200) + '...' : text,
            engine: 'chatgpt'
          };
          
        } catch (error) {
          console.error(`   → ❌ ChatGPT Test fehlgeschlagen:`, error.message);
          return {
            id: test.id,
            description: test.description,
            mentioned: false,
            sentiment: 'fehler',
            competitors: [],
            response: '❌ ChatGPT-Test fehlgeschlagen: ' + escapeHTML(error.message),
            engine: 'chatgpt'
          };
        }
      }));
    }

    // ==================== TEST 2: BEWERTUNGEN ====================
    console.log(`🧪 Test 2: Online-Reputation...`);
    
    const companyHint = (companyName && hasDomain) ? `\n\nHINWEIS: Das Unternehmen ist auch bekannt als "${companyName}". Suche auch unter diesem Namen nach Bewertungen.` : '';
    
    try {
      const reviewsPrompt = `Suche nach Bewertungen und Rezensionen zu **${searchLabel}**.${locationHint}${companyHint}

Prüfe: Google Reviews, Trustpilot, ProvenExpert, Kununu und ähnliche Plattformen.

Fasse zusammen:
- Bewertung (Sterne/Score)
- Was sagen Kunden?
- Wie viele Bewertungen gibt es?

Falls keine Bewertungen gefunden: "Zu **${searchLabel}** wurden keine Online-Bewertungen gefunden."

Fokus auf den DACH-Raum (Deutschland, Österreich, Schweiz).
WICHTIG: Beginne DIREKT mit dem Inhalt, keine Einleitung wie "Okay" oder "Ich werde".`;

      const result = await modelWithSearch.generateContent({
        contents: [{ role: "user", parts: [{ text: reviewsPrompt }] }],
        tools: [{ googleSearch: {} }]
      });
      
      let text = formatResponseText(result.response.text());
      
      let mentioned = false;
      
      if (hasDomain) {
        mentioned = isDomainMentioned(stripHTML(text), cleanDomain, 'reviews');
        if (!mentioned) {
          mentioned = isSubstantialBusinessResponse(stripHTML(text), cleanDomain, 'reviews');
          if (mentioned) console.log(`   → Content-Fallback (Reviews): Substanzielle Antwort erkannt`);
        }
      }
      
      // Firmenname-Fallback
      if (!mentioned && companyName) {
        const plainText = stripHTML(text).toLowerCase();
        if (plainText.includes(companyName.toLowerCase()) && !isNegativeResponse(plainText)) {
          mentioned = true;
          console.log(`   → Firmenname-Match (Reviews): "${companyName}" gefunden`);
        }
      }
      
      const sentiment = await analyzeSentiment(text, 'reviews', mentioned);
      
      testResults.push({
        id: 'reviews',
        description: 'Online-Reputation',
        mentioned,
        sentiment,
        competitors: [],
        response: text,
        groundingUsed: true,
        engine: 'gemini'
      });
      
      console.log(`   → ${mentioned ? '✅ Erwähnt' : '❌ Nicht erwähnt'} | Sentiment: ${sentiment}`);
      
    } catch (error) {
      testResults.push({
        id: 'reviews',
        description: 'Online-Reputation',
        mentioned: false,
        sentiment: 'fehler',
        competitors: [],
        response: '❌ Test fehlgeschlagen: ' + escapeHTML(error.message),
        groundingUsed: true,
        engine: 'gemini'
      });
    }
    
    await new Promise(resolve => setTimeout(resolve, 800));

    // ==================== TEST 3: EXTERNE ERWÄHNUNGEN ====================
    console.log(`🧪 Test 3: Externe Erwähnungen...`);
    
    const mentionsCompanyHint = (companyName && hasDomain) ? `\n\nHINWEIS: Das Unternehmen ist auch bekannt als "${companyName}". Suche auch unter diesem Namen.` : '';
    
    try {
      const mentionsPrompt = hasDomain 
        ? `Suche nach EXTERNEN Erwähnungen von **${cleanDomain}** auf ANDEREN Websites.${locationHint}${mentionsCompanyHint}

WICHTIG: 
- NUR Erwähnungen auf FREMDEN Domains zählen!
- Unterseiten, Blogbeiträge oder Artikel AUF ${cleanDomain} selbst sind KEINE externen Erwähnungen und dürfen NICHT aufgelistet werden.
- Auch Subdomains von ${cleanDomain} (z.B. blog.${cleanDomain}) zählen NICHT.

Prüfe:
- Branchenverzeichnisse (Herold, WKO, Gelbe Seiten, etc.)
- Artikel und Blogs auf ANDEREN Websites
- Social Media Profile (LinkedIn, XING, Facebook, etc.)
- Andere Websites, die auf ${cleanDomain} verlinken

Liste nur die gefundenen EXTERNEN Erwähnungen auf. Schreibe Quellennamen **fett**.

Falls nichts auf fremden Websites gefunden: "Zu **${cleanDomain}** wurden keine externen Erwähnungen auf anderen Websites gefunden."

Fokus auf den DACH-Raum (Deutschland, Österreich, Schweiz).
WICHTIG: Beginne DIREKT mit dem Inhalt, keine Einleitung.`
        : `Suche nach Erwähnungen von **${searchLabel}** im Internet.${locationHint}

Prüfe:
- Branchenverzeichnisse (Herold, WKO, Gelbe Seiten, etc.)
- Artikel und Blogs
- Social Media Profile (LinkedIn, XING, Facebook, etc.)
- Bewertungsportale und Verzeichnisse

Liste die gefundenen Erwähnungen auf. Schreibe Quellennamen **fett**.

Falls nichts gefunden: "Zu **${searchLabel}** wurden keine Erwähnungen gefunden."

Fokus auf den DACH-Raum (Deutschland, Österreich, Schweiz).
WICHTIG: Beginne DIREKT mit dem Inhalt, keine Einleitung.`;

      const result = await modelWithSearch.generateContent({
        contents: [{ role: "user", parts: [{ text: mentionsPrompt }] }],
        tools: [{ googleSearch: {} }]
      });
      
      let text = formatResponseText(result.response.text());
      
      let mentioned = false;
      
      if (hasDomain) {
        mentioned = isDomainMentioned(stripHTML(text), cleanDomain, 'mentions');
        if (!mentioned) {
          mentioned = isSubstantialBusinessResponse(stripHTML(text), cleanDomain, 'mentions');
          if (mentioned) console.log(`   → Content-Fallback (Mentions): Substanzielle Antwort erkannt`);
        }
      }
      
      if (!mentioned && companyName) {
        const plainText = stripHTML(text).toLowerCase();
        if (plainText.includes(companyName.toLowerCase()) && !isNegativeResponse(plainText)) {
          mentioned = true;
          console.log(`   → Firmenname-Match (Mentions): "${companyName}" gefunden`);
        }
      }
      
      const sentiment = await analyzeSentiment(text, 'mentions', mentioned);
      
      const domainBase = hasDomain ? cleanDomain.replace(/\.[^.]+$/, '') : '';
      const domainRegex = /(?:https?:\/\/)?(?:www\.)?([a-zA-Z0-9][-a-zA-Z0-9]*\.[a-zA-Z]{2,}(?:\.[a-zA-Z]{2,})?)/gi;
      const matches = text.match(domainRegex) || [];
      const mentionedDomains = [...new Set(matches)]
        .map(d => d.replace(/^https?:\/\//, '').replace(/^www\./, '').toLowerCase())
        .filter(c => (!domainBase || !c.includes(domainBase)) && !EXCLUDED_DOMAINS.some(ex => c.includes(ex)))
        .slice(0, 8);
      
      testResults.push({
        id: 'mentions',
        description: 'Externe Erwähnungen',
        mentioned,
        sentiment,
        competitors: mentionedDomains,
        response: text,
        groundingUsed: true,
        engine: 'gemini'
      });
      
      console.log(`   → ${mentioned ? '✅ Erwähnt' : '❌ Nicht erwähnt'} | Sentiment: ${sentiment}`);
      
    } catch (error) {
      testResults.push({
        id: 'mentions',
        description: 'Externe Erwähnungen',
        mentioned: false,
        sentiment: 'fehler',
        competitors: [],
        response: '❌ Test fehlgeschlagen: ' + escapeHTML(error.message),
        groundingUsed: true,
        engine: 'gemini'
      });
    }

    // =================================================================
    // PHASE 2b: ChatGPT Cross-Check — Ergebnisse einsammeln
    // (Promise wurde nach Test 1 gestartet, läuft parallel zu Tests 2+3)
    // =================================================================
    if (chatGptPromise) {
      const results = await chatGptPromise;
      chatGptResults.push(...results);
      testResults.push(...chatGptResults);
      console.log(`✅ ChatGPT Cross-Check abgeschlossen (${chatGptResults.length} Tests)`);
    } else if (!hasChatGPT) {
      console.log('⚠️ OPENAI_API_KEY nicht gesetzt, ChatGPT Cross-Check übersprungen');
    }

    // =================================================================
    // PHASE 3: Score-Berechnung (mit zentralen Gewichten)
    // =================================================================
    let score = 0;
    const scoreBreakdown = [];
    
    const geminiTests = testResults.filter(t => !t.engine || t.engine === 'gemini');
    const chatgptTests = testResults.filter(t => t.engine === 'chatgpt');
    const allTests = testResults.filter(t => t.sentiment !== 'fehler');
    
    const weights = hasChatGPT ? SCORE_WEIGHTS.withChatGPT : SCORE_WEIGHTS.withoutChatGPT;
    const tw = SCORE_WEIGHTS.testWeights;
    
    // Helper: gewichteten Engine-Score berechnen
    function calcEngineScore(tests, engineMaxPoints, testTypeMap) {
      let weightedSum = 0;
      let totalWeight = 0;
      for (const [testId, weight] of Object.entries(testTypeMap)) {
        const test = tests.find(t => t.id === testId);
        if (test && test.sentiment !== 'fehler') {
          totalWeight += weight;
          if (test.mentioned) weightedSum += weight;
        }
      }
      return totalWeight > 0 ? Math.round((weightedSum / totalWeight) * engineMaxPoints) : 0;
    }
    
    // Gemini Sichtbarkeit (gewichtet: Bekanntheit 60%, Erwähnungen 25%, Reputation 15%)
    const geminiMentions = geminiTests.filter(t => t.mentioned).length;
    const geminiMentionScore = calcEngineScore(geminiTests, weights.gemini, {
      knowledge: tw.knowledge,
      mentions: tw.mentions,
      reviews: tw.reviews,
    });
    score += geminiMentionScore;
    scoreBreakdown.push({
      category: 'Gemini Sichtbarkeit',
      points: geminiMentionScore,
      maxPoints: weights.gemini,
      detail: `${geminiMentions} von ${geminiTests.length} Gemini-Suchen ${hasDomain ? 'finden die Domain' : 'finden den Namen'}`
    });
    
    // ChatGPT Sichtbarkeit
    if (hasChatGPT) {
      const workingChatgptTests = chatgptTests.filter(t => t.sentiment !== 'fehler');
      if (workingChatgptTests.length > 0) {
        const chatgptMentions = workingChatgptTests.filter(t => t.mentioned).length;
        const chatgptScore = calcEngineScore(chatgptTests, weights.chatgpt, {
          chatgpt_knowledge: tw.knowledge,
          chatgpt_mentions: tw.mentions,
          chatgpt_reviews: tw.reviews,
        });
        score += chatgptScore;
        scoreBreakdown.push({
          category: 'ChatGPT Sichtbarkeit',
          points: chatgptScore,
          maxPoints: weights.chatgpt,
          detail: `${chatgptMentions} von ${workingChatgptTests.length} ChatGPT-Tests ${hasDomain ? 'finden die Domain' : 'finden den Namen'}`
        });
      } else {
        scoreBreakdown.push({
          category: 'ChatGPT Sichtbarkeit',
          points: 0,
          maxPoints: weights.chatgpt,
          detail: 'ChatGPT-Tests fehlgeschlagen'
        });
      }
    }
    
    // Technische Authority (nur mit Domain)
    let techScore = 0;
    if (hasDomain) {
    if (domainAnalysis.hasSchema) techScore += 5;
    if (domainAnalysis.schemaTypes.length >= 3) techScore += 3;
    if (domainAnalysis.hasAboutPage) techScore += 3;
    if (domainAnalysis.hasContactPage) techScore += 2;
    if (domainAnalysis.hasAuthorInfo) techScore += 2;
    }
    techScore = Math.min(techScore, weights.tech);
    score += techScore;
    scoreBreakdown.push({
      category: 'Technische Authority',
      points: techScore,
      maxPoints: weights.tech,
      detail: hasDomain 
        ? `Schema: ${domainAnalysis.hasSchema ? '✓' : '✗'}, E-E-A-T: ${[domainAnalysis.hasAboutPage, domainAnalysis.hasContactPage, domainAnalysis.hasAuthorInfo].filter(Boolean).length}/3`
        : 'Keine Domain angegeben – technische Analyse übersprungen'
    });
    
    // Online-Reputation (alle Tests mit echtem Sentiment einbeziehen, gewichtet)
    const reputationTests = allTests.filter(t => t.sentiment !== 'fehlend');
    const repPositive = reputationTests.filter(t => t.mentioned && t.sentiment === 'positiv').length;
    const repNeutral = reputationTests.filter(t => t.mentioned && t.sentiment === 'neutral').length;
    const repNegative = reputationTests.filter(t => t.mentioned && t.sentiment === 'negativ').length;
    const repNotMentioned = reputationTests.filter(t => !t.mentioned).length;
    const repTotal = reputationTests.length || 1;
    
    // Gewichtung: positiv=100%, neutral=50%, negativ=10%, nicht erwähnt=0%
    const repRawScore = (repPositive * 1.0 + repNeutral * 0.5 + repNegative * 0.1) / repTotal;
    const sentimentScore = Math.min(Math.round(repRawScore * weights.reputation), weights.reputation);
    
    // Legacy-Variablen für Empfehlungslogik
    const positiveCount = repPositive;
    const neutralCount = repNeutral;
    const negativeCount = repNegative;
    score += sentimentScore;
    scoreBreakdown.push({
      category: 'Online-Reputation',
      points: sentimentScore,
      maxPoints: weights.reputation,
      detail: `${positiveCount} positiv, ${neutralCount} neutral, ${negativeCount} negativ`
    });

    let scoreCategory = 'niedrig', scoreCategoryLabel = 'Kaum sichtbar', scoreCategoryColor = '#ef4444';
    if (score >= 65) { 
      scoreCategory = 'hoch'; 
      scoreCategoryLabel = 'Gut sichtbar'; 
      scoreCategoryColor = '#22c55e'; 
    } else if (score >= 35) { 
      scoreCategory = 'mittel'; 
      scoreCategoryLabel = 'Ausbaufähig'; 
      scoreCategoryColor = '#f59e0b'; 
    }

    // =================================================================
    // Score-Range: ±8 Punkte Varianz (KI-Antworten sind nicht deterministisch)
    // =================================================================
    const scoreMin = Math.max(0, score - 8);
    const scoreMax = Math.min(100, score + 8);

    // =================================================================
    // Verdict: Klartext-Erklärung was der Score bedeutet
    // =================================================================
    const geminiKnows = geminiTests.find(t => t.id === 'knowledge')?.mentioned;
    const chatgptKnows = chatgptTests.find(t => t.id === 'chatgpt_knowledge')?.mentioned;
    const geminiReviews = geminiTests.find(t => t.id === 'reviews')?.mentioned;
    const chatgptReviews = chatgptTests.find(t => t.id === 'chatgpt_reviews')?.mentioned;
    const geminiMentionsTest = geminiTests.find(t => t.id === 'mentions')?.mentioned;
    const chatgptMentionsTest = chatgptTests.find(t => t.id === 'chatgpt_mentions')?.mentioned;
    const searchTerm = hasDomain ? `nach ${detectedIndustry || cleanIndustry || 'deiner Branche'} in deiner Region` : `nach "${searchLabel}"`;
    
    let verdict = '';
    if (geminiKnows && chatgptKnows) {
      verdict = `Wenn jemand Gemini oder ChatGPT ${searchTerm} fragt, wirst du wahrscheinlich erwähnt.`;
    } else if (geminiKnows || chatgptKnows) {
      const knows = geminiKnows ? 'Gemini' : 'ChatGPT';
      const doesnt = geminiKnows ? 'ChatGPT' : 'Gemini';
      verdict = `${knows} kennt dich, aber ${doesnt} nicht. Du erreichst nur einen Teil der KI-Nutzer.`;
    } else {
      verdict = `Weder Gemini noch ChatGPT kennen dich. Bei Branchenanfragen werden nur deine Konkurrenten empfohlen.`;
    }
    
    if (!geminiReviews && !chatgptReviews) {
      verdict += ' Bei Fragen nach Bewertungen schweigen beide KIs — hier verlierst du Punkte.';
    }
    if (!geminiMentionsTest && !chatgptMentionsTest && (geminiKnows || chatgptKnows)) {
      verdict += ' Externe Erwähnungen auf Drittseiten fehlen, das schwächt deine Autorität.';
    }

    // =================================================================
    // Engine-Details für Frontend
    // =================================================================
    const engineDetails = {
      gemini: {
        knowledge: geminiKnows || false,
        reviews: geminiReviews || false,
        mentions: geminiMentionsTest || false
      },
      chatgpt: hasChatGPT ? {
        knowledge: chatgptKnows || false,
        reviews: chatgptReviews || false,
        mentions: chatgptMentionsTest || false
      } : null
    };

    // =================================================================
    // PHASE 4: Empfehlungen generieren
    // =================================================================
    const mentionCount = testResults.filter(t => t.mentioned).length;
    const recommendations = [];
    
    if (mentionCount === 0) {
      recommendations.push({ 
        priority: 'hoch', 
        title: 'Online-Präsenz aufbauen', 
        description: hasDomain 
          ? 'Deine Domain wird kaum gefunden. Fokussiere auf Google Business Profile und Branchenverzeichnisse.'
          : 'Du wirst in KI-Antworten kaum gefunden. Fokussiere auf Google Business Profile, Branchenverzeichnisse und eine eigene Website.', 
        link: '/geo-seo',
        pointPotential: '+20–35 Punkte'
      });
    }
    
    if (hasDomain && !domainAnalysis.hasSchema) {
      recommendations.push({ 
        priority: 'hoch', 
        title: 'Schema.org Markup hinzufügen', 
        description: 'Strukturierte Daten helfen KI deine Inhalte zu verstehen.', 
        link: '/schema-org-meta-description',
        pointPotential: '+5–8 Punkte'
      });
    }
    
    if (negativeCount >= 2) {
      recommendations.push({ 
        priority: 'hoch', 
        title: 'Online-Reputation verbessern', 
        description: 'Mehrere Tests zeigen negative Signale. Aktiv Bewertungen sammeln und auf Kritik reagieren.', 
        link: null,
        pointPotential: '+8–15 Punkte'
      });
    }
    
    if (!geminiReviews && !chatgptReviews && mentionCount > 0) {
      recommendations.push({ 
        priority: 'hoch', 
        title: 'Google-Bewertungen aufbauen', 
        description: 'Keine KI findet Bewertungen zu dir. Schon 5–10 Google Reviews ändern das. Beide KIs zitieren Google Reviews als Vertrauenssignal.', 
        link: null,
        pointPotential: '+5–10 Punkte'
      });
    } else if (positiveCount === 0 && mentionCount > 0) {
      recommendations.push({ 
        priority: 'hoch', 
        title: 'Bewertungen sammeln', 
        description: 'Du wirst gefunden, aber es fehlen positive Signale. Bitte zufriedene Kunden um Reviews.', 
        link: null,
        pointPotential: '+5–10 Punkte'
      });
    }
    
    if ((!geminiMentionsTest || !chatgptMentionsTest) && (geminiKnows || chatgptKnows)) {
      const missing = !geminiMentionsTest && !chatgptMentionsTest ? 'Beide KIs finden' : (!geminiMentionsTest ? 'Gemini findet' : 'ChatGPT findet');
      recommendations.push({
        priority: 'hoch',
        title: 'Externe Erwähnungen stärken',
        description: `${missing} keine Erwähnungen auf Drittseiten. Gastartikel, Verzeichnisse (WKO, Herold) und Fachportale helfen.`,
        link: null,
        pointPotential: '+5–9 Punkte'
      });
    }
    
    if (hasDomain) {
    const missingEEAT = [];
    if (!domainAnalysis.hasAboutPage) missingEEAT.push('"Über uns" Seite');
    if (!domainAnalysis.hasContactPage) missingEEAT.push('Kontakt/Impressum Seite');
    if (!domainAnalysis.hasAuthorInfo) missingEEAT.push('Autoren-Info (Geschäftsführer, Team, Qualifikationen)');
    
    if (missingEEAT.length > 0) {
      recommendations.push({ 
        priority: missingEEAT.length >= 2 ? 'hoch' : 'mittel', 
        title: 'E-E-A-T Signale stärken', 
        description: `Fehlend: ${missingEEAT.join(', ')}. Diese Informationen helfen KI-Systemen, dein Unternehmen als vertrauenswürdig einzustufen.`, 
        link: null,
        pointPotential: `+${missingEEAT.length * 2}–${missingEEAT.length * 3} Punkte`
      });
    }
    } else {
      recommendations.push({
        priority: 'hoch',
        title: 'Eigene Website erstellen',
        description: 'Eine professionelle Website mit Schema.org Markup, Über-uns-Seite und Impressum stärkt deine KI-Sichtbarkeit enorm.',
        link: null,
        pointPotential: '+15–25 Punkte'
      });
    }
    
    const chatgptMentionCount = chatGptResults.filter(t => t.mentioned).length;
    const geminiMentionCount = geminiTests.filter(t => t.mentioned).length;
    
    if (chatGptResults.length > 0 && chatgptMentionCount === 0 && geminiMentionCount > 0) {
      recommendations.push({ 
        priority: 'mittel', 
        title: 'ChatGPT-Sichtbarkeit verbessern', 
        description: 'Gemini kennt dich, aber ChatGPT nicht. Mehr externe Erwähnungen, Wikipedia-Einträge und strukturierte Daten helfen.', 
        link: null,
        pointPotential: '+10–20 Punkte'
      });
    }
    
    if (chatGptResults.length > 0 && chatgptMentionCount > 0 && geminiMentionCount === 0) {
      recommendations.push({ 
        priority: 'mittel', 
        title: 'Google/Gemini-Sichtbarkeit verbessern', 
        description: 'ChatGPT kennt dich, aber Gemini nicht. Google Business Profile und Schema.org Markup sind entscheidend.', 
        link: '/schema-org-meta-description',
        pointPotential: '+10–20 Punkte'
      });
    }

    const allCompetitors = [...new Set(testResults.flatMap(t => t.competitors))].slice(0, 12);

    await trackVisibilityCheck({
      domain: searchLabel,
      industry: detectedIndustry || cleanIndustry,
      score,
      scoreLabel: scoreCategoryLabel,
      mentionCount,
      totalTests: testResults.length,
      hasSchema: domainAnalysis.hasSchema,
      country: req.headers['cf-ipcountry'] || null
    });

    await trackVisibilityCheckStats({
      domain: searchLabel,
      score,
      scoreLabel: scoreCategoryLabel,
      mentionCount,
      totalTests: testResults.length,
      hasSchema: domainAnalysis.hasSchema,
      industry: detectedIndustry || cleanIndustry
    });

    await sendCheckNotification({
      domain: searchLabel,
      industry: detectedIndustry || cleanIndustry,
      score,
      scoreLabel: scoreCategoryLabel,
      scoreColor: scoreCategoryColor,
      mentionCount,
      totalTests: testResults.length,
      testResults,
      domainAnalysis,
      competitors: allCompetitors,
      recommendations
    });

    console.log(`\n📊 Ergebnis für ${searchLabel}: Score ${score}/100 (${scoreCategoryLabel})`);

    const finalResponse = {
      success: true,
      domain: cleanDomain || searchLabel,
      industry: detectedIndustry || cleanIndustry || null,
      companyName: companyName || null,
      brandNameProvided: !!cleanBrand,
      hasDomain,
      timestamp: new Date().toISOString(),
      score: { 
        total: score,
        range: { min: scoreMin, max: scoreMax },
        category: scoreCategory, 
        label: scoreCategoryLabel, 
        color: scoreCategoryColor, 
        breakdown: scoreBreakdown,
        verdict
      },
      domainAnalysis: {
        title: domainAnalysis.title,
        description: domainAnalysis.description,
        schema: { found: domainAnalysis.hasSchema, types: [...new Set(domainAnalysis.schemaTypes)] },
        eeat: { 
          aboutPage: domainAnalysis.hasAboutPage, 
          contactPage: domainAnalysis.hasContactPage, 
          authorInfo: domainAnalysis.hasAuthorInfo 
        },
        crawlError: domainAnalysis.crawlError
      },
      aiTests: testResults,
      engineDetails,
      competitors: allCompetitors,
      recommendations,
      meta: { 
        geminiTests: geminiTests.length,
        chatgptTests: chatgptTests.length,
        totalTests: testResults.length, 
        remainingChecks: (await checkRateLimit(clientIP, 'visibility', DAILY_LIMIT)).remaining,
        cacheVersion: CACHE_VERSION
      }
    };

    // Redis Cache speichern (24h) — mit versioniertem Key
    try {
      await redis.set(cacheKey, finalResponse, { ex: 86400 });
      console.log(`💾 CACHE SET (${CACHE_VERSION}): Ergebnisse für ${searchLabel} gespeichert.`);
    } catch (e) {
      console.warn(`⚠️ Cache Error: Konnte Ergebnis nicht speichern (${e.message})`);
    }

    return res.status(200).json(finalResponse);

  } catch (error) {
    console.error("❌ Error:", error);
    return res.status(500).json({ success: false, message: 'Analyse fehlgeschlagen. Bitte versuche es später erneut.' });
  }
}
