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
  /\b(telegram\s*bot|discord\s*bot|web\s*scrap(e|er|ing)|scraper|monitor(ing)?\s*(bot|script|tool)|alert\s*bot|auto(mate|mation)\s*(script|bot|pipeline)|cron|webhook)\b/i;

const BUYER_INTENT_REGEX =
  /(looking\s*for|need\s*(a|someone)|\[hiring\]|\bhiring\b|willing\s*to\s*pay|pay\s*someone|budget|(\$|€|£)\s?\d+|anyone\s*built|how\s*can\s*i\s*(scrape|monitor|automate))/i;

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

  if (!TOPIC_REGEX.test(candidate.text) || !BUYER_INTENT_REGEX.test(candidate.text)) {
    markAsSeen(candidate.id);
    return;
  }

  const ai = await draftAiReply(candidate, modelsList);

  const statsLine =
    candidate.ageHours !== null
      ? `⏱️ منذ ${candidate.ageHours} ساعة | 💬 ${candidate.comments} ردود\n`
      : '';

  let msg =
    `🤖 فرصة بوت / أتمتة — متابعة فورية\n` +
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
  if (ok) markAsSeen(candidate.id);
  await sleep(PACE_MS);
}

async function scanRedditDirect(modelsList) {
  console.log('🔴 Scanning Reddit directly for custom bot/scraper/automation leads...');

  const feeds = [
    {
      name: 'r/webscraping',
      url: 'https://www.reddit.com/r/webscraping/new.json?limit=15'
    },
    {
      name: 'r/TelegramBots',
      url: 'https://www.reddit.com/r/TelegramBots/new.json?limit=15'
    },
    {
      name: 'r/forhire',
      url: 'https://www.reddit.com/r/forhire/search.json?q=hiring+(bot+OR+scraper+OR+scrape+OR+automation+OR+telegram)&restrict_sr=1&sort=new&t=week&limit=15'
    },
    {
      name: 'Global Reddit Bots & Scrapers',
      url: 'https://www.reddit.com/search.json?q=(%22telegram+bot%22+OR+%22web+scraper%22+OR+%22scrape+data%22+OR+%22alert+bot%22)+(%22looking+for%22+OR+%22need+someone%22+OR+%22willing+to+pay%22+OR+%22hiring%22)&sort=new&t=week&limit=20'
    }
  ];

  for (const feed of feeds) {
    if (sentCount >= MAX_ALERTS_PER_RUN) break;
    try {
      const data = await fetchWithTimeout(
        feed.url,
        { headers: { 'User-Agent': 'script:bot-pipeline-radar:v1.0 (by /u/bot_radar)' } },
        12000
      );

      const posts = data?.data?.children || [];
      let matched = 0;

      for (const item of posts) {
        if (sentCount >= MAX_ALERTS_PER_RUN) break;
        const p = item.data;
        if (!p || !p.permalink) continue;

        const id = `bot_reddit_${p.id}`;
        if (seenIds.includes(id)) continue;

        const ageHours = Math.max(0, Math.round((Date.now() / 1000 - p.created_utc) / 3600));
        const before = sentCount;

        await processCandidate(
          {
            id,
            source: `Reddit (${feed.name})`,
            title: p.title || 'Untitled',
            text: `${p.title || ''} — ${(p.selftext || '').slice(0, 800)}`,
            url: `https://www.reddit.com${p.permalink}`,
            ageHours,
            comments: p.num_comments ?? 0
          },
          modelsList
        );
        if (sentCount > before) matched++;
      }
      console.log(`📡 ${feed.name}: ${posts.length} scanned, ${matched} leads sent.`);
    } catch (err) {
      console.error(`⚠️ Reddit fetch failed (${feed.name}): ${err.message}`);
    }
  }
}

async function scanFacebookViaSerper(modelsList) {
  if (!SERPER_KEY || sentCount >= MAX_ALERTS_PER_RUN) return;
  console.log('🔵 Scanning Facebook via Serper for bot/automation requests...');

  const fbQueries = [
    'site:facebook.com ("telegram bot" OR "web scraper" OR "automate" OR "bot") ("looking for" OR "need someone" OR "hiring" OR "budget")'
  ];

  for (const q of fbQueries) {
    try {
      const data = await fetchWithTimeout(
        'https://google.serper.dev/search',
        {
          method: 'POST',
          headers: { 'X-API-KEY': SERPER_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ q, tbs: 'qdr:w', num: 10 })
        },
        15000
      );

      const results = data.organic || [];
      for (const item of results) {
        if (sentCount >= MAX_ALERTS_PER_RUN) break;
        const id = `bot_fb_${item.link}`;
        if (seenIds.includes(id)) continue;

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
    } catch (err) {
      console.error('❌ Facebook Serper error:', err.message);
    }
  }
}

async function runRadar() {
  console.log('🚀 Starting Custom Bot & Automation Pipeline Lead Radar...');
  const modelsList = await getAvailableGeminiModels();

  await scanRedditDirect(modelsList);
  await scanFacebookViaSerper(modelsList);

  console.log(`🏁 Scan complete. Leads sent: ${sentCount}.`);
  process.exit(0);
}

runRadar();
