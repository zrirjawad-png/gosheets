import 'dotenv/config';
import fs from 'fs';

const GEMINI_KEY = (process.env.GEMINI_API_KEY || '').trim();
const TELEGRAM_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TELEGRAM_CHAT = (process.env.TELEGRAM_CHAT_ID || '').trim();
const SERPER_KEY = (process.env.SERPER_API_KEY || '').trim();
const BOOKING_LINK = (process.env.BOOKING_LINK || '').trim();

const MAX_ALERTS_PER_RUN = 15;
const PACE_MS = 2500;
const MEMORY_FILE = './seen.json';

let seenSet = new Set(
  fs.existsSync(MEMORY_FILE) ? JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8')) : []
);

function normalizeUrl(rawUrl = '') {
  try {
    const u = new URL(rawUrl);
    u.search = '';
    u.hash = '';
    return `${u.hostname.replace(/^www\./, '').toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return rawUrl.split('?')[0].replace(/\/+$/, '').toLowerCase();
  }
}

function markSeen(id) {
  if (!seenSet.has(id)) {
    seenSet.add(id);
    const arr = Array.from(seenSet).slice(-5000);
    seenSet = new Set(arr);
    fs.writeFileSync(MEMORY_FILE, JSON.stringify(arr));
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

// Broad match for "moroccan", "marocan", and common variants/cities
const MOROCCAN_ANY_REGEX =
  /\b(morocc(o|an)|moroc(o|an)|marocan(a|e|os|as)?|marocain(e|s)?|marruecos|marrakech|agadir|fez|fes|essaouira|casablanca|rabat|tangier|tanger)\b/i;

// Someone searching, asking, or looking for something
const SEARCH_INTENT_REGEX =
  /\b(looking\s+for|search(ing)?\s+(for)?|find(ing)?|need(s|ing)?|want(s|ing)?|recommend(ation)?|where\s+(can\s+i|to)\s+(find|get|buy|hire)|anyone\s+(know|have|use)|help\s+with|hiring|wholesale|bulk|supplier|cherche(nt)?|besoin\s+de|trouver|busco)\b/i;

// Blocks spam/self-promo/obvious non-search noise
const BLOCK_REGEX =
  /(\[for\s*hire\]|dm\s*me\s*for|whatsapp\s*\+212|thrift|power\s*scal(e|ing)|cabinet|communique)/i;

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
    console.log(`✅ Lead #${sentCount} sent to Telegram!`);
    return true;
  } catch (err) {
    console.error('❌ Telegram Error:', err.message);
    return false;
  }
}

async function draftAiReply(candidate, modelsList) {
  if (quotaExhausted || !GEMINI_KEY || modelsList.length === 0) return null;

  const linkNote = BOOKING_LINK ? `Include ${BOOKING_LINK} naturally.` : 'Do not invent any placeholder URL.';
  const prompt = `
  Read this post where someone is searching for something related to Morocco/Moroccan/Marocan:
  Title/Body: "${candidate.text.slice(0, 800)}"

  Respond ONLY in valid JSON:
  {
    "summaryAr": "ملخص قصير بالعربية لما يبحث عنه الشخص في جملة واحدة",
    "reply": "Write a helpful, concise 2-sentence reply in the same language as the post. ${linkNote}"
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

  const normId = normalizeUrl(candidate.url);
  if (!normId || seenSet.has(normId)) return;
  markSeen(normId);

  if (BLOCK_REGEX.test(candidate.text)) return;
  if (!MOROCCAN_ANY_REGEX.test(candidate.text) || !SEARCH_INTENT_REGEX.test(candidate.text)) return;

  const ai = await draftAiReply(candidate, modelsList);

  let msg =
    `🔎 طلب بحث — Moroccan / Marocan\n` +
    `🌐 المصدر: ${candidate.source}\n` +
    `📝 العنوان: ${candidate.title}\n`;

  if (ai?.summaryAr) {
    msg += `💡 الملخص: ${ai.summaryAr}\n`;
  }

  msg += `\n🔗 الرابط:\n${candidate.url}\n`;

  if (ai?.reply) {
    msg += `\n💬 الرد المقترح:\n${ai.reply}`;
  }

  await sendTelegram(msg);
  await sleep(PACE_MS);
}

async function scanMoroccanSearches(modelsList) {
  if (!SERPER_KEY) {
    console.error('❌ Missing SERPER_API_KEY.');
    return;
  }

  console.log('🔎 Scanning for people searching "moroccan" / "marocan"...');

  const queries = [
    {
      label: 'Reddit Moroccan Searches (EN)',
      q: 'site:reddit.com ("moroccan" OR "morocco") ("looking for" OR "need" OR "where to" OR "recommend" OR "anyone know" OR "search")'
    },
    {
      label: 'Reddit Marocan / Marrocain / Marruecos',
      q: 'site:reddit.com ("marocan" OR "marocain" OR "marocaine" OR "marruecos") ("looking for" OR "cherche" OR "besoin" OR "busco" OR "need" OR "where")'
    },
    {
      label: 'Facebook Moroccan / Marocan Searches',
      q: 'site:facebook.com ("moroccan" OR "marocan" OR "marocain") ("looking for" OR "cherche" OR "need" OR "recommend" OR "wholesale")'
    },
    {
      label: 'Web Forums / Q&A Moroccan Searches',
      q: '("moroccan" OR "marocan") ("looking for" OR "where can i find" OR "anyone know" OR "recommend") -site:pinterest.com -site:amazon.com'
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
          body: JSON.stringify({ q: itemQuery.q, tbs: 'qdr:w', num: 12 })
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
        const normId = normalizeUrl(item.link);
        if (!normId || seenSet.has(normId)) continue;

        newCount++;
        const host = new URL(item.link).hostname.replace(/^www\./, '');
        await processCandidate(
          {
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
  if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT) {
    console.error('❌ Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID.');
    process.exit(1);
  }
  console.log('🚀 Starting Moroccan / Marocan Search Radar...');
  const modelsList = await getAvailableGeminiModels();
  await scanMoroccanSearches(modelsList);
  console.log(`🏁 Scan complete. Leads sent: ${sentCount}.`);
  process.exit(0);
}

runRadar();
