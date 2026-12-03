import 'dotenv/config';
import fs from 'fs';

const GEMINI_KEY = (process.env.GEMINI_API_KEY || '').trim();
const TELEGRAM_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TELEGRAM_CHAT = (process.env.TELEGRAM_CHAT_ID || '').trim();
const SERPER_KEY = (process.env.SERPER_API_KEY || '').trim();
const CONSULTATION_LINK = (process.env.BOOKING_LINK || 'https://your-sheets-site.com').trim();

// Prevents flooding your phone on the very first run; adjust up/down anytime
const MAX_ALERTS_PER_RUN = 15;
const AI_PACE_MS = 4000;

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

// Only blocks obvious freelancer self-promotion ads
const HARD_SPAM_REGEX = /\[for hire\]|for hire:|i will build your|dm me for rates|fiverr\.com/i;

async function getAvailableGeminiModels() {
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

    const selected =
      allModels.length > 0
        ? allModels.slice(0, 4)
        : ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
    console.log(`🤖 Active AI Pool: ${selected.join(', ')}`);
    return selected;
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
    } else {
      sentCount++;
      console.log(`✅ Lead #${sentCount} sent to Telegram!`);
      return true;
    }
  } catch (err) {
    console.error('❌ Telegram Timeout/Error:', err.message);
    return false;
  }
}

// Optional AI helper: writes a quick Arabic summary + reply.
// If Gemini is busy or out of quota, returns null so the lead STILL gets sent!
async function draftAiReply(candidate, modelsList) {
  if (quotaExhausted || !GEMINI_KEY) return null;

  const prompt = `
  You are an assistant for a Google Sheets & Apps Script freelancer (${CONSULTATION_LINK}).
  Read this post:
  Platform: ${candidate.source}
  Title/Body: "${candidate.text.slice(0, 800)}"

  Respond ONLY in valid JSON:
  {
    "summaryAr": "ملخص قصير بالعربية لما يحتاجه صاحب المنشور في جملة واحدة",
    "reply": "Write a helpful 2-sentence reply in the same language as the post offering to help solve their Google Sheets / Apps Script issue and mentioning ${CONSULTATION_LINK}"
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
            generationConfig: {
              responseMimeType: 'application/json',
              temperature: 0.2
            }
          })
        },
        15000
      );

      if (data.candidates?.[0]?.content?.parts?.[0]?.text) {
        const rawText = data.candidates[0].content.parts[0].text
          .replace(/```json|```/g, '')
          .trim();
        return JSON.parse(rawText);
      } else if (data.error) {
        if (/quota|billing/i.test(data.error.message || '')) {
          quotaExhausted = true;
          console.log('⚠️ Gemini quota hit — continuing to send leads directly without AI summary.');
          return null;
        }
      }
    } catch {
      // Try next model silently
    }
  }
  return null;
}

async function processCandidate(candidate, modelsList) {
  if (sentCount >= MAX_ALERTS_PER_RUN) return;

  if (HARD_SPAM_REGEX.test(candidate.text)) {
    console.log(`🛑 Skipped [For Hire] Ad: ${candidate.title.slice(0, 50)}`);
    markAsSeen(candidate.id);
    return;
  }

  const ai = await draftAiReply(candidate, modelsList);

  const statsLine =
    candidate.ageHours !== null
      ? `⏱️ منذ ${candidate.ageHours} ساعة | 💬 ${candidate.comments} ردود\n`
      : '';

  let msg =
    `📌 عميل محتمل — Google Sheets\n` +
    `🌐 المصدر: ${candidate.source}\n` +
    statsLine +
    `📝 العنوان: ${candidate.title}\n`;

  if (ai?.summaryAr) {
    msg += `💡 الملخص: ${ai.summaryAr}\n`;
  }

  msg += `\n🔗 الرابط:\n${candidate.url}\n`;

  if (ai?.reply) {
    msg += `\n💬 الرد المقترح:\n${ai.reply}`;
  }

  const ok = await sendTelegram(msg);
  if (ok) {
    markAsSeen(candidate.id);
  }
  await sleep(AI_PACE_MS);
}

// 1. DIRECT REDDIT PULL (No Google Search delay)
async function scanRedditDirect(modelsList) {
  console.log('🔴 Pulling directly from Reddit...');

  const feeds = [
    { name: 'r/googlesheets', url: 'https://www.reddit.com/r/googlesheets/new.json?limit=12' },
    { name: 'r/GoogleAppsScript', url: 'https://www.reddit.com/r/GoogleAppsScript/new.json?limit=12' },
    { name: 'r/forhire', url: 'https://www.reddit.com/r/forhire/search.json?q=google+sheets+OR+apps+script+OR+spreadsheet&restrict_sr=1&sort=new&limit=10' },
    { name: 'r/smallbusiness', url: 'https://www.reddit.com/r/smallbusiness/search.json?q=google+sheets+OR+spreadsheet&restrict_sr=1&sort=new&limit=8' },
    { name: 'r/ecommerce', url: 'https://www.reddit.com/r/ecommerce/search.json?q=google+sheets+OR+spreadsheet&restrict_sr=1&sort=new&limit=8' }
  ];

  for (const feed of feeds) {
    if (sentCount >= MAX_ALERTS_PER_RUN) break;
    try {
      const data = await fetchWithTimeout(
        feed.url,
        { headers: { 'User-Agent': 'script:gosheets-radar:v2.0 (by /u/gosheets_radar)' } },
        12000
      );

      const posts = data?.data?.children || [];
      let newCount = 0;

      for (const item of posts) {
        if (sentCount >= MAX_ALERTS_PER_RUN) break;
        const p = item.data;
        if (!p || !p.permalink) continue;

        const id = `reddit_${p.id}`;
        if (seenIds.includes(id)) continue;

        newCount++;
        const ageHours = Math.max(0, Math.round((Date.now() / 1000 - p.created_utc) / 3600));
        await processCandidate(
          {
            id,
            source: `Reddit (${feed.name})`,
            title: p.title || 'Untitled',
            text: `${p.title || ''} — ${(p.selftext || '').slice(0, 600)}`,
            url: `https://www.reddit.com${p.permalink}`,
            ageHours,
            comments: p.num_comments ?? 0
          },
          modelsList
        );
      }
      console.log(`📡 Direct ${feed.name}: ${posts.length} fetched, ${newCount} new.`);
    } catch (err) {
      console.error(`⚠️ Reddit direct fetch failed (${feed.name}): ${err.message}`);
    }
  }
}

// 2. FACEBOOK PULL (Via Serper since Meta blocks direct scraping)
async function scanFacebookViaSerper(modelsList) {
  if (!SERPER_KEY || sentCount >= MAX_ALERTS_PER_RUN) return;
  console.log('🔵 Scanning Facebook public posts via Serper...');

  const fbQueries = [
    'site:facebook.com "google sheets" (help OR hire OR automate OR custom OR dashboard)',
    'site:facebook.com "apps script" OR "google sheets" (template OR inventory OR fix)'
  ];

  for (const q of fbQueries) {
    if (sentCount >= MAX_ALERTS_PER_RUN) break;
    try {
      const data = await fetchWithTimeout(
        'https://google.serper.dev/search',
        {
          method: 'POST',
          headers: {
            'X-API-KEY': SERPER_KEY,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ q, tbs: 'qdr:w', num: 10 })
        },
        15000
      );

      const results = data.organic || [];
      let newCount = 0;

      for (const item of results) {
        if (sentCount >= MAX_ALERTS_PER_RUN) break;
        const id = `fb_${item.link}`;
        if (seenIds.includes(id)) continue;

        newCount++;
        await processCandidate(
          {
            id,
            source: 'Facebook',
            title: item.title || 'Facebook Post',
            text: `${item.title} — ${item.snippet}`,
            url: item.link,
            ageHours: null,
            comments: null
          },
          modelsList
        );
      }
      console.log(`📡 Facebook Serper: ${results.length} found, ${newCount} new.`);
    } catch (err) {
      console.error('❌ Facebook Serper error:', err.message);
    }
  }
}

async function runRadar() {
  console.log('🚀 Starting Inclusive Direct Reddit + Facebook Lead Radar...');
  const modelsList = await getAvailableGeminiModels();

  await scanRedditDirect(modelsList);
  await scanFacebookViaSerper(modelsList);

  console.log(`🏁 Scan cycle complete. Total leads sent to Telegram: ${sentCount}.`);
  process.exit(0);
}

runRadar();
