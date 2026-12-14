import 'dotenv/config';
import fs from 'fs';

const GEMINI_KEY = (process.env.GEMINI_API_KEY || '').trim();
const TELEGRAM_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TELEGRAM_CHAT = (process.env.TELEGRAM_CHAT_ID || '').trim();
const SERPER_KEY = (process.env.SERPER_API_KEY || '').trim();
const CONSULTATION_LINK = (process.env.BOOKING_LINK || 'https://your-site.com').trim();

const MAX_ALERTS_PER_RUN = 10;
const PACE_MS = 3000;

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

const TOPIC_REGEX =
  /\b(telegram\s*bot|discord\s*bot|web\s*scrap(e|er|ing)|scraper|monitor(ing)?\s*(bot|script|tool|page|site)|alert\s*bot|auto(mate|mation)|cron|webhook|api\s*bot)\b/i;

const BUYER_INTENT_REGEX =
  /(looking\s*for|need\s*(a|someone|help)|\[hiring\]|\bhiring\b|willing\s*to\s*pay|pay\s*someone|budget|(\$|€|£)\s?\d+|anyone\s*(built|know|recommend)|how\s*(can\s*i|to)\s*(scrape|monitor|automate|build)|tool\s*for|service\s*for)/i;

const SELLER_SPAM_REGEX =
  /\[for\s*hire\]|\[offer\]|for\s*hire:|i\s*will\s*(build|scrape|create|automate)|dm\s*me\s*for|my\s*portfolio|fiverr\.com|upwork\.com\/freelancers/i;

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
    console.log(`✅ Bot/Pipeline Lead #${sentCount} sent to Telegram!`);
    return true;
  } catch (err) {
    console.error('❌ Telegram Error:', err.message);
    return false;
  }
}

async function draftAiReply(candidate, modelsList) {
  if (quotaExhausted || !GEMINI_KEY || modelsList.length === 0) return null;

  const prompt = `
  You are an assistant for a developer building custom scrapers, bots, and automation pipelines (${CONSULTATION_LINK}).
  Read this post:
  Title/Body: "${candidate.text.slice(0, 800)}"

  Respond ONLY in valid JSON:
  {
    "summaryAr": "ملخص قصير بالعربية للبوت أو الأتمتة المطلوبة في جملة واحدة",
    "reply": "Write a concise, practical 2-sentence reply in the same language as the post explaining how you can build and run that bot/scraper/pipeline and linking ${CONSULTATION_LINK}"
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
    markAsSeen(candidate.id);
    return;
  }

  if (!TOPIC_REGEX.test(candidate.text)) {
    markAsSeen(candidate.id);
    return;
  }

  if (!BUYER_INTENT_REGEX.test(candidate.text)) {
    console.log(`ℹ️ Topic match without buyer phrase: ${candidate.title.slice(0, 60)}`);
    markAsSeen(candidate.id);
    return;
  }

  const ai = await draftAiReply(candidate, modelsList);

  let msg =
    `🤖 فرصة بوت / أتمتة — متابعة فورية\n` +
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

async function scanViaSerper(modelsList) {
  if (!SERPER_KEY) {
    console.error('❌ Missing SERPER_API_KEY.');
    return;
  }

  console.log('🔎 Scanning Reddit & Facebook via Serper (bypasses Reddit 403 block)...');

  const queries = [
    { label: 'Reddit r/webscraping', q: 'site:reddit.com/r/webscraping (scraper OR scrape OR bot OR need OR help OR hiring)' },
    { label: 'Reddit r/TelegramBots', q: 'site:reddit.com/r/TelegramBots (bot OR alert OR webhook OR need OR help OR looking)' },
    { label: 'Reddit r/forhire Bots/Scrapers', q: 'site:reddit.com/r/forhire (hiring OR need) (bot OR scraper OR scrape OR automation OR telegram)' },
    { label: 'Global Reddit Bot/Scraper Buyers', q: 'site:reddit.com ("telegram bot" OR "discord bot" OR "web scraper" OR "monitor bot" OR "automation") ("looking for" OR "need someone" OR "hiring" OR "budget" OR "willing to pay")' },
    { label: 'Facebook Bot/Automation', q: 'site:facebook.com ("telegram bot" OR "web scraper" OR "automate" OR "bot") ("looking for" OR "need someone" OR "hiring" OR "budget")' }
  ];

  for (const itemQuery of queries) {
    if (sentCount >= MAX_ALERTS_PER_RUN) break;
    try {
      const data = await fetchWithTimeout(
        'https://google.serper.dev/search',
        {
          method: 'POST',
          headers: { 'X-API-KEY': SERPER_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ q: itemQuery.q, tbs: 'qdr:w', num: 10 })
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
        const id = `serper_${item.link}`;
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
  console.log('🚀 Starting Custom Bot & Automation Pipeline Lead Radar...');
  const modelsList = await getAvailableGeminiModels();

  await scanViaSerper(modelsList);

  console.log(`🏁 Scan complete. Leads sent: ${sentCount}.`);
  process.exit(0);
}

runRadar();
