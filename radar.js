import 'dotenv/config';
import fs from 'fs';

const GEMINI_KEY = (process.env.GEMINI_API_KEY || '').trim();
const TELEGRAM_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TELEGRAM_CHAT = (process.env.TELEGRAM_CHAT_ID || '').trim();
const SERPER_KEY = (process.env.SERPER_API_KEY || '').trim();
const CATALOG_LINK = (process.env.BOOKING_LINK || 'https://your-wholesale-catalog.com').trim();

const MAX_ALERTS_PER_RUN = 15;
const PACE_MS = 2500;

const MEMORY_FILE = './seen.json';
let seenIds = fs.existsSync(MEMORY_FILE)
  ? JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'))
  : [];

function markAsSeen(id) {
  if (!seenIds.includes(id)) {
    seenIds.push(id);
    if (seenIds.length > 5000) seenIds.shift();
    fs.writeFileSync(MEMORY_FILE, JSON.stringify(seenIds));
  }
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

async function fetchWithTimeout(url, options = {}, ms = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// 1. MOROCCAN ORIGIN + HANDMADE PRODUCT CATEGORIES (Broad coverage)
const MOROCCAN_PRODUCT_REGEX =
  /\b(morocc(o|an)|marrakech|fez|fes|agadir|essaouira|atlas|berber|amazigh|beni\s*ourain|boujad|azilal|boucherouite|kilim|zellige|tamegroute|babouche|sabrah|cactus\s*silk|thuya|argan|ghassoul|rhassoul|beldi|pouf|tagine|tajine|brass\s*lamp|lantern|woven\s*basket|straw\s*bag|handmade|handcrafted|artisan(al)?|artisanal\s*maroc|fait\s*main)\b/i;

// 2. WHOLESALE, BULK & B2B SOURCING INTENT (EN + FR)
const WHOLESALE_BUYER_REGEX =
  /\b(wholesale|wholesaler|bulk|supplier(s)?|vendor(s)?|source|sourcing|manufacturer(s)?|exporter(s)?|distributor(s)?|private\s*label|white\s*label|dropship(ping)?|moq|minimum\s*order|import(ing)?\s*from\s*morocco|stock\s*for\s*my\s*(shop|store|boutique)|for\s*my\s*(shop|store|boutique)|looking\s*for\s*(a\s*)?(supplier|vendor|artisan|maker|manufacturer|wholesale)|recommend\s*(a\s*)?(supplier|vendor|wholesaler)|where\s*to\s*(buy|source)\s*(bulk|wholesale)|grossiste|fournisseur|en\s*gros|artisanat\s*marocain\s*gros)\b/i;

// 3. BLOCKS OTHER EXPORTERS / WHOLESALERS ADVERTISING THEIR OWN CATALOG
const SELLER_SPAM_REGEX =
  /(we\s*are\s*(a\s*)?(wholesale|manufacturer|exporter|supplier)|dm\s*us\s*for\s*(catalog|catalogue|wholesale|prices)|whatsapp\s*\+212|contact\s*us\s*for\s*wholesale|our\s*catalog(ue)?|factory\s*direct\s*prices|alibaba\.com|made-in-china\.com|indiamart\.com)/i;

async function getAvailableGeminiModels() {
  if (!GEMINI_KEY) return [];
  try {
    const data = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${GEMINI_KEY}`,
      {},
      12000
    );
    if (data.error) return ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];

    const allModels = (data.models || [])
      .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
      .map((m) => m.name.replace('models/', ''))
      .filter(
        (name) =>
          (name.includes('lite') || name.includes('3.8-flash')) &&
          !name.includes('preview') &&
          !name.includes('2.5') &&
          !name.includes('2.0') &&
          !name.includes('1.5') &&
          !name.includes('latest') &&
          !name.includes('tts') &&
          !name.includes('image')
      );

    return allModels.length > 0
      ? allModels.slice(0, 4)
      : ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
  } catch {
    return ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
  }
}

let callCounter = 0;
let sentCount = 0;
let quotaExhausted = false;

async function sendTelegram(text) {
  try {
    const data = await fetchWithTimeout(
      `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: TELEGRAM_CHAT,
          text,
          disable_web_page_preview: false
        })
      },
      12000
    );
    if (!data.ok) {
      console.error('❌ Telegram Error:', data.description);
      return false;
    }
    sentCount++;
    console.log(`✅ Wholesale Lead #${sentCount} sent to Telegram!`);
    return true;
  } catch (err) {
    console.error('❌ Telegram Error:', err.message);
    return false;
  }
}

async function draftAiReply(candidate, modelsList) {
  if (quotaExhausted || !GEMINI_KEY || modelsList.length === 0) return null;

  const prompt = `
  You are an export & wholesale assistant for a Moroccan Handmade Products supplier (${CATALOG_LINK}).
  Read this post:
  Title/Body: "${candidate.text.slice(0, 800)}"

  Respond ONLY in valid JSON:
  {
    "summaryAr": "ملخص قصير بالعربية للمنتج المغربي التقليدي والكمية أو الطلب في جملة واحدة",
    "reply": "Write a warm, professional 2-sentence reply in the same language as the post (English or French) offering direct Moroccan artisan wholesale sourcing, low MOQ, and international shipping, with a link to ${CATALOG_LINK}"
  }`;

  const startIdx = callCounter % modelsList.length;
  callCounter++;

  for (let i = 0; i < modelsList.length; i++) {
    const modelName = modelsList[(startIdx + i) % modelsList.length];
    try {
      const data = await fetchWithTimeout(
        `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${GEMINI_KEY}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: 'application/json', temperature: 0.2 }
          })
        },
        12000
      );

      if (data.candidates?.[0]?.content?.parts?.[0]?.text) {
        const rawText = data.candidates[0].content.parts[0].text.replace(/```json|```/g, '').trim();
        return JSON.parse(rawText);
      } else if (data.error && /quota|billing/i.test(data.error.message || '')) {
        quotaExhausted = true;
        return null;
      }
    } catch {
      // try next model
    }
  }
  return null;
}

async function processCandidate(candidate, modelsList) {
  if (sentCount >= MAX_ALERTS_PER_RUN) return;

  if (SELLER_SPAM_REGEX.test(candidate.text)) {
    console.log(`🛑 Blocked Exporter/Wholesaler Ad: ${candidate.title.slice(0, 55)}`);
    markAsSeen(candidate.id);
    return;
  }

  if (!MOROCCAN_PRODUCT_REGEX.test(candidate.text) || !WHOLESALE_BUYER_REGEX.test(candidate.text)) {
    markAsSeen(candidate.id);
    return;
  }

  const ai = await draftAiReply(candidate, modelsList);

  let msg =
    `🏺 فرصة بيع بالجملة — منتجات مغربية تقليدية\n` +
    `🌐 المصدر: ${candidate.source}\n` +
    `📝 العنوان: ${candidate.title}\n`;

  if (ai?.summaryAr) {
    msg += `💡 الملخص: ${ai.summaryAr}\n`;
  }

  msg += `\n🔗 الرابط:\n${candidate.url}\n`;

  if (ai?.reply) {
    msg += `\n💬 الرد المقترح:\n${ai.reply}`;
  }

  const ok = await sendTelegram(msg);
  if (ok) markAsSeen(candidate.id);
  await sleep(PACE_MS);
}

async function scanMoroccanWholesaleLeads(modelsList) {
  if (!SERPER_KEY) {
    console.error('❌ Missing SERPER_API_KEY.');
    return;
  }

  console.log('🔎 Scanning Reddit, Facebook & Forums for Moroccan Handmade Wholesale Buyers...');

  // 8 targeted queries covering every product category + EN/FR wholesale intent
  const queries = [
    {
      label: 'Reddit General Moroccan Wholesale',
      q: 'site:reddit.com ("morocco" OR "moroccan") ("wholesale" OR "bulk" OR "supplier" OR "sourcing" OR "vendor" OR "manufacturer")'
    },
    {
      label: 'Reddit Rugs & Textiles Wholesale',
      q: 'site:reddit.com ("moroccan rug" OR "beni ourain" OR "boujad" OR "azilal" OR "kilim" OR "cactus silk" OR "sabrah" OR "berber rug") ("wholesale" OR "bulk" OR "supplier" OR "source" OR "vendor")'
    },
    {
      label: 'Reddit Leather, Poufs & Babouche',
      q: 'site:reddit.com ("moroccan pouf" OR "leather pouf" OR "babouche" OR "moroccan leather" OR "fez leather") ("wholesale" OR "bulk" OR "supplier" OR "source" OR "manufacturer")'
    },
    {
      label: 'Reddit Ceramics, Zellige & Lamps',
      q: 'site:reddit.com ("zellige" OR "tamegroute" OR "moroccan pottery" OR "moroccan ceramic" OR "tagine" OR "moroccan lamp" OR "brass lantern") ("wholesale" OR "bulk" OR "supplier" OR "source")'
    },
    {
      label: 'Reddit Baskets, Decor & Argan/Cosmetics',
      q: 'site:reddit.com ("moroccan basket" OR "straw bag" OR "thuya" OR "argan oil" OR "moroccan black soap" OR "ghassoul") ("wholesale" OR "bulk" OR "supplier" OR "private label" OR "source")'
    },
    {
      label: 'Reddit Boutique/Etsy/Shopify Sourcing',
      q: 'site:reddit.com ("for my shop" OR "for my boutique" OR "for my store" OR "etsy shop") ("morocco" OR "moroccan" OR "handmade" OR "artisan") ("supplier" OR "wholesale" OR "source")'
    },
    {
      label: 'Facebook Moroccan Handmade Wholesale (EN)',
      q: 'site:facebook.com ("moroccan" OR "morocco") ("handmade" OR "rugs" OR "pouf" OR "ceramics" OR "baskets" OR "argan") ("wholesale" OR "bulk" OR "supplier" OR "looking for")'
    },
    {
      label: 'Reddit & Facebook Grossiste Artisanat Maroc (FR)',
      q: '(site:reddit.com OR site:facebook.com) ("artisanat marocain" OR "tapis berbère" OR "pouf marocain" OR "babouche" OR "huile d\'argan") ("grossiste" OR "fournisseur" OR "en gros" OR "cherche")'
    }
  ];

  for (const itemQuery of queries) {
    if (sentCount >= MAX_ALERTS_PER_RUN) break;
    try {
      const data = await fetchWithTimeout(
        'https://google.serper.dev/search',
        {
          method: 'POST',
          headers: { 'X-API-KEY': SERPER_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ q: itemQuery.q, tbs: 'qdr:m', num: 10 })
        },
        15000
      );

      if (data.message || data.error) {
        console.error(`❌ Serper error (${itemQuery.label}):`, data.message || JSON.stringify(data.error));
        continue;
      }

      const results = data.organic || [];
      let newCount = 0;

      for (const item of results) {
        if (sentCount >= MAX_ALERTS_PER_RUN) break;
        const id = `morocco_ws_${item.link}`;
        if (seenIds.includes(id)) continue;

        newCount++;
        const host = new URL(item.link).hostname.replace('www.', '');
        await processCandidate(
          {
            id,
            source: host,
            title: item.title || 'Post',
            text: `${item.title || ''} — ${item.snippet || ''}`,
            url: item.link
          },
          modelsList
        );
      }
      console.log(`📡 ${itemQuery.label}: ${results.length} found, ${newCount} new.`);
    } catch (err) {
      console.error(`❌ Serper fetch failed (${itemQuery.label}): ${err.message}`);
    }
  }
}

async function runRadar() {
  console.log('🚀 Starting Moroccan Handmade Wholesale Lead Radar...');
  const modelsList = await getAvailableGeminiModels();

  await scanMoroccanWholesaleLeads(modelsList);

  console.log(`🏁 Scan complete. Wholesale leads sent: ${sentCount}.`);
  process.exit(0);
}

runRadar();
