import 'dotenv/config';
import fs from 'fs';

const GEMINI_KEY = (process.env.GEMINI_API_KEY || '').trim();
const TELEGRAM_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TELEGRAM_CHAT = (process.env.TELEGRAM_CHAT_ID || '').trim();
const SERPER_KEY = (process.env.SERPER_API_KEY || '').trim();
const CONSULTATION_LINK = (process.env.BOOKING_LINK || 'https://your-sheets-site.com').trim();

const MEMORY_FILE = './seen.json';
let seenIds = fs.existsSync(MEMORY_FILE)
  ? JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'))
  : [];

function markAsSeen(id) {
  if (!seenIds.includes(id)) {
    seenIds.push(id);
    if (seenIds.length > 3000) seenIds.shift();
    fs.writeFileSync(MEMORY_FILE, JSON.stringify(seenIds));
  }
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

async function fetchWithTimeout(url, options = {}, ms = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// 1. TARGET PLATFORMS (Reddit, Google Support, StackOverflow, Facebook, X)
const ALLOWED_DOMAINS_REGEX =
  /(reddit\.com|support\.google\.com|stackoverflow\.com|facebook\.com|fb\.com|x\.com|twitter\.com)/i;

const JUNK_URL_PATH_REGEX = /(\/search\?|\/tag\/|\/tags\/|\/directory\/)/i;

// 2. GOOGLE SHEETS / APPS SCRIPT / AUTOMATION INTENT LOCK
const SHEETS_ROOT_REGEX =
  /\b(google\s*sheets?|apps\s*script|spreadsheet|importrange|arrayformula|vlookup|xlookup|query\(|google\s*workspace|looker\s*studio)\b/i;

// 3. BLOCKS FREELANCER SELF-PROMOS ("[For Hire]"), GENERIC TUTORIAL BLOGS & SPAM
const HARD_SPAM_REGEX =
  /\[for hire\]|for hire:|i will build|i will automate|my portfolio|dm me for rates|check out my template|free template download|youtube\.com\/watch|udemy\.com|coursera\.org|fiverr\.com|upwork\.com\/freelancers|🚀|🔥|✅|📲/i;

// 4. LIVE FRESHNESS FILTER (Skips Reddit threads older than 36h or with > 5 replies)
async function checkRedditFreshness(url) {
  if (!/reddit\.com\/r\/[^/]+\/comments\//i.test(url)) {
    return { fresh: true, comments: null, ageHours: null, fullText: '' };
  }
  try {
    const cleanUrl = url.split('?')[0].replace(/\/$/, '') + '.json';
    const data = await fetchWithTimeout(
      cleanUrl,
      { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; LeadRadar/1.0)' } },
      8000
    );
    const post = data?.[0]?.data?.children?.[0]?.data;
    if (!post) return { fresh: true, comments: null, ageHours: null, fullText: '' };

    const ageHours = Math.round((Date.now() / 1000 - post.created_utc) / 3600);
    const comments = post.num_comments ?? 0;

    if (ageHours > 36 || comments > 5) {
      return { fresh: false, comments, ageHours, fullText: '' };
    }
    return {
      fresh: true,
      comments,
      ageHours,
      fullText: `${post.title || ''} — ${(post.selftext || '').slice(0, 800)}`
    };
  } catch {
    return { fresh: true, comments: null, ageHours: null, fullText: '' };
  }
}

function detectLanguageFlag(langCode) {
  const map = { EN: 'EN 🇬🇧', FR: 'FR 🇫🇷', ES: 'ES 🇪🇸', DE: 'DE 🇩🇪' };
  return map[langCode] || 'EN 🇬🇧';
}

// High-quota free-tier Lite models from your iptvpass project
async function getAvailableGeminiModels() {
  try {
    const data = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${GEMINI_KEY}`,
      {},
      10000
    );
    if (data.error) return ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];

    const allModels = (data.models || [])
      .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
      .map((m) => m.name.replace('models/', ''))
      .filter(
        (name) =>
          (name.includes('lite') || name.includes('3.8-flash')) &&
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
      10000
    );
    if (!data.ok) {
      console.error('❌ Telegram Error:', data.description);
    } else {
      console.log('✅ Fresh Qualified Google Sheets Lead sent to Telegram!');
    }
  } catch (err) {
    console.error('❌ Telegram Timeout/Error:', err.message);
  }
}

async function evaluateAndAlert(candidate, modelsList) {
  const combinedText = `${candidate.text} ${candidate.url}`;

  if (!ALLOWED_DOMAINS_REGEX.test(candidate.url) || JUNK_URL_PATH_REGEX.test(candidate.url)) {
    return { status: 'PROCESSED', usedAi: false };
  }

  if (HARD_SPAM_REGEX.test(candidate.text)) {
    console.log(`🛑 Blocked Freelancer Ad/Tutorial: ${candidate.text.slice(0, 50)}...`);
    return { status: 'PROCESSED', usedAi: false };
  }

  if (!SHEETS_ROOT_REGEX.test(combinedText)) {
    return { status: 'PROCESSED', usedAi: false };
  }

  // Filter out stale (>36h) or already-answered (>5 replies) Reddit threads before calling Gemini
  const freshness = await checkRedditFreshness(candidate.url);
  if (!freshness.fresh) {
    console.log(
      `⏳ Skipped Stale/Answered Post (${freshness.ageHours}h old, ${freshness.comments} replies): ${candidate.url}`
    );
    return { status: 'PROCESSED', usedAi: false };
  }

  const postBody = freshness.fullText || candidate.text;

  const prompt = `
  You are a B2B Lead Qualifier for a Google Sheets Consultation & Custom Automation Studio (${CONSULTATION_LINK}).
  Analyze this post:
  Source: ${candidate.source}
  URL: ${candidate.url}
  Content: "${postBody}"

  DISQUALIFY (Set "isQualifiedLead": false, "leadScore": 1) IF ANY APPLY:
  1. FREELANCER / SELLER AD: A developer advertising their own services ("[For Hire]") or promoting a template.
  2. TRIVIAL HOMEWORK / BASIC QUESTION: A student or casual user asking a 1-second formula question with zero business context or willingness to pay.
  3. SOLVED / OLD ANNOUNCEMENT: A changelog, solved update, or tutorial post rather than someone actively needing help or hiring.

  QUALIFY (Set "isQualifiedLead": true, "leadScore": 7 to 10) IF ANY APPLY:
  - Score 9-10 (DIRECT HIRING): A business owner, e-commerce seller (eBay/Shopify/Amazon), or manager explicitly looking to hire someone ("[Hiring]"), pay for a custom Google Sheet/dashboard, or fix a broken Apps Script / API sync.
  - Score 7-8 (HIGH-PAIN BUSINESS BOTTLENECK): A business operator struggling with complex inventory tracking, CRM/sales pipelines, automated reporting, or broken IMPORTRANGE/Apps Script workflows where a custom consultation or template solves their bottleneck.

  Respond ONLY in valid JSON:
  {
    "leadType": "DIRECT_HIRING" or "BUSINESS_BOTTLENECK" or "FREELANCER_AD" or "TRIVIAL_OR_IRRELEVANT",
    "isQualifiedLead": true or false,
    "leadScore": number between 1 and 10,
    "language": "EN" or "FR" or "ES" or "DE",
    "useCase": "Inventory & E-Commerce / Custom Apps Script / Dashboard & KPI / CRM & Operations",
    "reason": "1 short sentence explaining why this is a high-value lead or why it was rejected",
    "summaryAr": "ملخص واضح بالعربية لمشكلة العميل أو المشروع الذي يريد توظيف شخص له في جملة واحدة",
    "reply": "Write a sharp, authoritative 2-sentence reply in the EXACT SAME LANGUAGE as the post (EN, FR, ES, or DE) briefly outlining the exact architectural fix for their spreadsheet/script problem and inviting them to book a setup or grab a ready-made system at ${CONSULTATION_LINK}"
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
              temperature: 0.1
            }
          })
        },
        12000
      );

      if (data.candidates?.[0]?.content?.parts?.[0]?.text) {
        const rawText = data.candidates[0].content.parts[0].text
          .replace(/```json|```/g, '')
          .trim();
        const ai = JSON.parse(rawText);

        if (
          ai.isQualifiedLead !== true ||
          (ai.leadType !== 'DIRECT_HIRING' && ai.leadType !== 'BUSINESS_BOTTLENECK') ||
          Number(ai.leadScore) < 7 ||
          !ai.summaryAr
        ) {
          console.log(
            `⏭️ AI Rejected (${modelName}) [${ai.leadType} | ${ai.leadScore}/10]: ${ai.reason || postBody.slice(0, 40)}`
          );
          return { status: 'PROCESSED', usedAi: true };
        }

        const langFlag = getLanguageFlag(ai.language);
        const badge = ai.leadType === 'DIRECT_HIRING' ? '💰 توظيف مباشر' : '📊 مشروع محتمل';
        const statsLine =
          freshness.ageHours !== null
            ? `⏱️ منذ ${freshness.ageHours} ساعة | 💬 ${freshness.comments} ردود فقط\n`
            : '';

        const msg =
          `${badge} — Google Sheets (${langFlag} | ${ai.useCase}) [تقييم: ${ai.leadScore}/10]\n` +
          `🌐 المنصة: ${candidate.source}\n` +
          statsLine +
          `📝 طلب العميل: ${ai.summaryAr}\n\n` +
          `🔗 رابط المنشور:\n${candidate.url}\n\n` +
          `💬 الرد المقترح:\n${ai.reply}`;

        await sendTelegram(msg);
        return { status: 'PROCESSED', usedAi: true };
      } else if (data.error) {
        console.log(`⚠️ Gemini (${modelName}) notice: ${data.error.message.slice(0, 80)}`);
      }
    } catch (e) {
      console.log(`⚠️ Gemini (${modelName}) retry: ${e.message}`);
    }
  }

  console.log(`⏸️ Deferred (AI busy): ${postBody.slice(0, 40)}...`);
  return { status: 'DEFERRED', usedAi: true };
}

async function scanGoogleSheetsLeads(modelsList) {
  console.log('🌐 Scanning Fresh (Last 24h) Google Sheets / Apps Script Leads...');

  const queries = [
    'reddit "google sheets" OR "apps script" hiring OR "looking for someone" OR freelancer',
    'reddit "google sheets" automate OR inventory OR dashboard OR eBay OR Shopify help',
    'reddit "apps script" broken OR error OR help OR automate business',
    'reddit "smallbusiness" OR "ecommerce" "google sheets" template OR tracker OR automate',
    'reddit OR facebook "google sheets" automation OR consultation OR custom'
  ];

  for (const q of queries) {
    try {
      const data = await fetchWithTimeout(
        'https://google.serper.dev/search',
        {
          method: 'POST',
          headers: {
            'X-API-KEY': SERPER_KEY,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            q: q,
            tbs: 'qdr:d',
            num: 10
          })
        },
        12000
      );

      if (data.message || data.error) {
        console.error(`❌ Serper API Error (${q}):`, data.message || JSON.stringify(data.error));
        continue;
      }

      const results = data.organic || [];
      let newCount = 0;
      let seenCount = 0;

      for (const item of results) {
        const uniqueId = `sheets_${item.link}`;
        if (seenIds.includes(uniqueId)) {
          seenCount++;
          continue;
        }
        newCount++;
        const res = await evaluateAndAlert(
          {
            source: new URL(item.link).hostname.replace('www.', ''),
            text: `${item.title} — ${item.snippet}`,
            url: item.link
          },
          modelsList
        );
        if (res.status === 'PROCESSED') markAsSeen(uniqueId);
        if (res.usedAi) await sleep(2000);
      }
      console.log(`📡 Serper [${q.slice(0, 32)}...]: ${results.length} found (${newCount} new, ${seenCount} seen).`);
    } catch (err) {
      console.error('❌ Scanner error:', err.message);
    }
  }
}

async function runRadar() {
  console.log('🚀 Starting Google Sheets B2B Lead Acquisition Radar...');
  const modelsList = await getAvailableGeminiModels();

  await scanGoogleSheetsLeads(modelsList);

  console.log('🏁 Scan cycle complete. Exiting cleanly.');
  process.exit(0);
}

runRadar();
