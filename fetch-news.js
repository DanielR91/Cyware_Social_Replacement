import Parser from 'rss-parser';
import { GoogleGenAI } from '@google/genai';
import fs from 'fs/promises';
import crypto from 'crypto';

// Initialize RSS Parser and Gemini Client
const parser = new Parser({
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  }
});

const ai = process.env.GEMINI_API_KEY
  ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
  : null;

// Ordered fallback chains using rolling aliases + stable GA models (avoiding short-lived previews)
const SUMMARY_MODELS = [
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite'
];

const TOP_TEN_MODELS = [
  'gemini-flash-latest',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite'
];

const VALID_TAGS = [
  'Malware and Vulnerabilities',
  'Breaches and Incidents',
  'Threat Intel & Info Sharing',
  'Laws, Policy, Regulations'
];

const VALID_SEVERITIES = ['Critical', 'High', 'Low'];

const LEGACY_FAILED_SUMMARIES = new Set([
  'Service busy.',
  'Summary failed.',
  'AI Summary Unavailable due to Gemini Rate Limit Hit - this will update upon rate reset'
]);

const SOURCES = [
  { name: 'BleepingComputer', url: 'https://www.bleepingcomputer.com/feed/' },
  { name: 'The Hacker News', url: 'https://feeds.feedburner.com/TheHackersNews' },
  { name: 'CyberScoop', url: 'https://cyberscoop.com/feed/' },
  { name: 'The Register', url: 'https://www.theregister.com/security/headlines.atom' },
  { name: 'HackRead', url: 'https://hackread.com/feed/' },
  { name: 'The Record', url: 'https://therecord.media/feed' },
  { name: 'Dark Reading', url: 'https://www.darkreading.com/rss/all.xml' },
  { name: 'Security Affairs', url: 'https://securityaffairs.com/feed/' },
  { name: 'Unit 42', url: 'https://unit42.paloaltonetworks.com/feed/' },
  { name: 'Help Net Security', url: 'https://www.helpnetsecurity.com/feed/' }
];

const MAX_ARTICLES_PER_SOURCE = 7;
const BATCH_SIZE = 8;
const BATCH_DELAY_MS = 6000; // <= 10 RPM to stay comfortably below free-tier 15 RPM limit
const MAX_BACKFILL_PER_RUN = 40; // Repair up to 40 older broken articles per run

// Track models that are retired (404) or daily-quota exhausted for this run
const unavailableModels = new Set();
let authFailed = false;

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function withTimeout(promise, ms, operationName) {
  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error(`Operation "${operationName}" timed out after ${ms}ms`)), ms)
  );
  return Promise.race([promise, timeout]);
}

function cleanAIResponse(text) {
  try {
    const cleaned = (text || '').replace(/```json/gi, '').replace(/```/g, '').trim();
    return JSON.parse(cleaned);
  } catch (e) {
    console.error('Failed to parse AI response as JSON:', text);
    throw e;
  }
}

function normalizeTag(tag) {
  if (!tag || typeof tag !== 'string') return 'Threat Intel & Info Sharing';
  const exact = VALID_TAGS.find(t => t.toLowerCase() === tag.trim().toLowerCase());
  return exact || 'Threat Intel & Info Sharing';
}

function normalizeSeverity(severity) {
  if (!severity || typeof severity !== 'string') return 'Low';
  const lower = severity.trim().toLowerCase();
  if (lower === 'critical') return 'Critical';
  if (lower === 'high' || lower === 'medium') return 'High';
  if (lower === 'low') return 'Low';
  return 'Low';
}

function needsSummarization(article) {
  if (!article) return true;
  if (article.needsSummary === true) return true;
  const summary = (article.summary || '').trim();
  if (!summary) return true;
  return LEGACY_FAILED_SUMMARIES.has(summary);
}

function buildFallbackSummary(snippet, existingSummary) {
  if (snippet && typeof snippet === 'string') {
    const cleaned = snippet
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&#8217;|&rsquo;/gi, "'")
      .replace(/&#8220;|&#8221;|&ldquo;|&rdquo;/gi, '"')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned.length > 0) {
      if (cleaned.length <= 240) return cleaned;
      const truncated = cleaned.slice(0, 240);
      const lastSpace = truncated.lastIndexOf(' ');
      return `${(lastSpace > 120 ? truncated.slice(0, lastSpace) : truncated).trim()}...`;
    }
  }
  if (existingSummary && !LEGACY_FAILED_SUMMARIES.has(existingSummary.trim())) {
    return existingSummary.trim();
  }
  return 'Summary pending — click the headline to read the full article.';
}

function classifyError(err) {
  const msg = (err?.message || String(err || '')).toLowerCase();
  const status = err?.status || err?.code;

  if (
    status === 401 ||
    status === 403 ||
    msg.includes('api key not valid') ||
    msg.includes('api_key_invalid') ||
    msg.includes('permission denied')
  ) {
    return 'AUTH_ERROR';
  }

  if (
    status === 404 ||
    msg.includes('404') ||
    msg.includes('is not found') ||
    msg.includes('not found for api version') ||
    msg.includes('not supported for generatecontent') ||
    msg.includes('deprecated') ||
    msg.includes('shut down')
  ) {
    return 'MODEL_UNAVAILABLE';
  }

  const isQuotaMsg = msg.includes('quota') || msg.includes('resource_exhausted');
  const isPerMinute = msg.includes('per minute') || msg.includes('per_minute') || msg.includes('rpm');
  const isDailyOrZero =
    msg.includes('daily') ||
    msg.includes('per day') ||
    msg.includes('per_day') ||
    msg.includes('rpd') ||
    msg.includes('limit: 0') ||
    msg.includes('budget');

  if (isQuotaMsg && isDailyOrZero && !isPerMinute) {
    return 'QUOTA_EXCEEDED';
  }

  if (
    status === 429 ||
    status === 503 ||
    msg.includes('429') ||
    msg.includes('503') ||
    msg.includes('resource_exhausted') ||
    msg.includes('overloaded') ||
    msg.includes('unavailable') ||
    msg.includes('timed out')
  ) {
    return 'TRANSIENT';
  }

  return 'OTHER';
}

async function callModelWithRetry(prompt, timeoutMs, operationName, modelName, retries = 2) {
  if (!ai) {
    authFailed = true;
    throw new Error('AUTH_ERROR: GEMINI_API_KEY is not set');
  }
  if (authFailed) throw new Error('AUTH_ERROR');
  if (unavailableModels.has(modelName)) throw new Error('MODEL_UNAVAILABLE');

  let attempt = 0;
  while (attempt <= retries) {
    try {
      const response = await withTimeout(
        ai.models.generateContent({
          model: modelName,
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          config: { responseMimeType: 'application/json' }
        }),
        timeoutMs,
        operationName
      );
      return response;
    } catch (err) {
      const kind = classifyError(err);
      const errMsg = err?.message || String(err);

      if (kind === 'AUTH_ERROR') {
        authFailed = true;
        console.error(`[FATAL] Gemini authentication failed: ${errMsg}`);
        throw new Error('AUTH_ERROR');
      }

      if (kind === 'MODEL_UNAVAILABLE') {
        unavailableModels.add(modelName);
        console.warn(`[Model Unavailable] ${modelName} failed (${errMsg}). Disabling for this run.`);
        throw new Error('MODEL_UNAVAILABLE');
      }

      if (kind === 'QUOTA_EXCEEDED') {
        unavailableModels.add(modelName);
        console.warn(`[Quota Exhausted] ${modelName} hit daily quota (${errMsg}). Switching fallback.`);
        throw new Error('QUOTA_EXCEEDED');
      }

      if (kind === 'TRANSIENT' && attempt < retries) {
        attempt++;
        const waitMs = 15000 * attempt;
        console.warn(`[Retry ${attempt}/${retries}] ${modelName} busy (${operationName}). Waiting ${waitMs / 1000}s...`);
        await sleep(waitMs);
        continue;
      }

      console.error(`[AI Error] ${modelName} (${operationName}): ${errMsg}`);
      throw err;
    }
  }
}

async function callAIWithFallback(models, prompt, timeoutMs, operationName) {
  if (authFailed) throw new Error('AUTH_ERROR');

  let lastError = new Error('No available Gemini models');
  for (const modelName of models) {
    if (unavailableModels.has(modelName)) continue;
    try {
      const response = await callModelWithRetry(prompt, timeoutMs, operationName, modelName);
      return { response, modelName };
    } catch (err) {
      lastError = err;
      if (err.message === 'AUTH_ERROR') throw err;
      console.warn(`[Fallback] Trying next model after ${modelName} failed for ${operationName}...`);
    }
  }
  throw lastError;
}

async function summarizeBatch(batchItems) {
  const resultsByIndex = new Map();
  if (batchItems.length === 0 || authFailed) return resultsByIndex;

  const available = SUMMARY_MODELS.some(m => !unavailableModels.has(m));
  if (!available) return resultsByIndex;

  const payload = batchItems.map((item, idx) => ({
    index: idx,
    title: item.title,
    snippet: item.snippet ? item.snippet.slice(0, 500) : 'No snippet available.'
  }));

  const prompt = `Analyze each cybersecurity news item below and return a JSON array with one object per item.
Each object MUST contain:
- "index": the integer index from the input
- "summary": concise 1-2 sentence summary of the cybersecurity news
- "tag": strictly one of ${JSON.stringify(VALID_TAGS)}
- "severity": strictly one of ${JSON.stringify(VALID_SEVERITIES)}

Items:
${JSON.stringify(payload)}`;

  try {
    const { response, modelName } = await callAIWithFallback(
      SUMMARY_MODELS,
      prompt,
      45000,
      `Batch summarize (${batchItems.length} items)`
    );
    const parsed = cleanAIResponse(response.text);
    const list = Array.isArray(parsed)
      ? parsed
      : (parsed?.items || parsed?.articles || parsed?.results || []);

    if (!Array.isArray(list)) {
      console.error(`Unexpected batch response structure from ${modelName}`);
      return resultsByIndex;
    }

    for (const entry of list) {
      const idx = Number(entry?.index);
      if (!Number.isInteger(idx)) continue;
      const summary = typeof entry.summary === 'string' ? entry.summary.trim() : '';
      if (!summary || LEGACY_FAILED_SUMMARIES.has(summary)) continue;

      resultsByIndex.set(idx, {
        summary,
        tag: normalizeTag(entry.tag),
        severity: normalizeSeverity(entry.severity)
      });
    }
    console.log(`   -> Summarized ${resultsByIndex.size}/${batchItems.length} articles using ${modelName}`);
  } catch (err) {
    console.error(`Batch summarization failed: ${err.message}`);
  }

  return resultsByIndex;
}

async function processPendingQueue(queue) {
  if (queue.length === 0) return;

  for (let i = 0; i < queue.length; i += BATCH_SIZE) {
    const batch = queue.slice(i, i + BATCH_SIZE);
    const batchNum = Math.floor(i / BATCH_SIZE) + 1;
    const totalBatches = Math.ceil(queue.length / BATCH_SIZE);

    const hasAvailableModel = !authFailed && SUMMARY_MODELS.some(m => !unavailableModels.has(m));
    if (i > 0 && hasAvailableModel) {
      await sleep(BATCH_DELAY_MS);
    }

    console.log(`Summarizing batch ${batchNum}/${totalBatches} (${batch.length} articles)...`);
    const results = await summarizeBatch(batch);

    batch.forEach((entry, idx) => {
      const aiResult = results.get(idx);
      if (aiResult) {
        entry.article.summary = aiResult.summary;
        entry.article.tag = aiResult.tag;
        entry.article.severity = aiResult.severity;
        delete entry.article.needsSummary;
      } else {
        entry.article.summary = buildFallbackSummary(entry.snippet, entry.article.summary);
        entry.article.tag = normalizeTag(entry.article.tag);
        entry.article.severity = normalizeSeverity(entry.article.severity);
        entry.article.needsSummary = true;
      }
    });
  }
}

async function identifyTopIntel(articles) {
  if (articles.length === 0 || authFailed) return [];

  const listForAI = articles.map((a, idx) => ({
    index: idx,
    title: a.title,
    summary: a.summary
  }));

  const prompt = `Select exactly the 10 most critical/impactful articles from this list.
Return ONLY a JSON array of the "index" integers (0-based).
Articles: ${JSON.stringify(listForAI)}`;

  try {
    const { response, modelName } = await callAIWithFallback(
      TOP_TEN_MODELS,
      prompt,
      60000,
      'Top 10 selection'
    );
    console.log(`Identified top 10 most impactful articles using ${modelName}`);
    const parsed = cleanAIResponse(response.text);
    const topIndices = Array.isArray(parsed)
      ? parsed
      : (parsed?.indices || parsed?.topTen || []);

    if (!Array.isArray(topIndices)) return [];

    return topIndices
      .map(Number)
      .filter(idx => Number.isInteger(idx) && articles[idx])
      .map(idx => articles[idx].id);
  } catch (err) {
    console.error(`Top 10 pass failed across all models: ${err.message}`);
    return [];
  }
}

async function fetchAllNews() {
  console.log('--- Cyber Intel Aggregator: Batched Multi-Model Architecture ---');

  let existingArticles = [];
  try {
    const data = await fs.readFile('articles.json', 'utf8');
    const parsed = JSON.parse(data);
    existingArticles = Array.isArray(parsed) ? parsed : (parsed.articles || []);
  } catch (err) {
    console.log('No existing articles.json found, starting fresh.');
  }

  const existingMap = new Map((existingArticles || []).map(a => [a.link, a]));
  const fetchedArticles = [];
  const pendingFromFeeds = [];
  const seenFeedLinks = new Set();
  const queuedLinks = new Set();

  for (const source of SOURCES) {
    console.log(`Pulling ${source.name}...`);
    try {
      const feed = await parser.parseURL(source.url);
      const items = (feed.items || []).slice(0, MAX_ARTICLES_PER_SOURCE);

      for (const item of items) {
        if (!item.link || !item.title || seenFeedLinks.has(item.link)) continue;
        seenFeedLinks.add(item.link);
        const existing = existingMap.get(item.link);

        if (!existing || needsSummarization(existing)) {
          const snippet = item.contentSnippet || item.summary || item.content || '';
          const article = existing
            ? { ...existing }
            : {
                id: crypto.randomUUID(),
                source: source.name,
                tag: 'Threat Intel & Info Sharing',
                severity: 'Low',
                title: item.title,
                summary: buildFallbackSummary(snippet, null),
                date: item.isoDate || item.pubDate || new Date().toISOString(),
                link: item.link,
                needsSummary: true
              };

          fetchedArticles.push(article);
          queuedLinks.add(article.link);
          pendingFromFeeds.push({ article, title: article.title, snippet });
        } else {
          fetchedArticles.push(existing);
        }
      }
    } catch (err) {
      console.error(`Source ${source.name} failed:`, err.message);
    }
  }

  // Summarize new and failed articles from live RSS feeds first
  if (pendingFromFeeds.length > 0) {
    console.log(`Queued ${pendingFromFeeds.length} live feed articles for AI summarization.`);
    await processPendingQueue(pendingFromFeeds);
  } else {
    console.log('All live feed articles already have valid summaries.');
  }

  // Deduplicate and merge history
  const uniqueMap = new Map();
  fetchedArticles.forEach(a => uniqueMap.set(a.link, a));
  existingArticles.forEach(old => {
    if (old?.link && !uniqueMap.has(old.link)) {
      uniqueMap.set(old.link, old);
    }
  });

  const finalCollection = Array.from(uniqueMap.values());
  finalCollection.sort((a, b) => new Date(b.date) - new Date(a.date));
  const limitedCollection = finalCollection.slice(0, 500);

  // Backfill older broken articles (e.g., stuck with "Service busy.") up to MAX_BACKFILL_PER_RUN
  const backfillQueue = limitedCollection
    .filter(a => !queuedLinks.has(a.link) && needsSummarization(a))
    .slice(0, MAX_BACKFILL_PER_RUN)
    .map(article => ({ article, title: article.title, snippet: '' }));

  if (backfillQueue.length > 0 && !authFailed && SUMMARY_MODELS.some(m => !unavailableModels.has(m))) {
    console.log(`Backfilling ${backfillQueue.length} older articles with missing/failed summaries...`);
    if (pendingFromFeeds.length > 0) {
      await sleep(BATCH_DELAY_MS);
    }
    await processPendingQueue(backfillQueue);
  }

  // Identify Top 10 (preserve existing Top 10 flags if AI pass fails)
  try {
    const topTenCandidates = limitedCollection.slice(0, 70);
    if (pendingFromFeeds.length > 0 || backfillQueue.length > 0) {
      console.log('Cooldown (15s) before Top 10 pass...');
      await sleep(15000);
    }

    const topTenIds = await identifyTopIntel(topTenCandidates);
    if (topTenIds.length > 0) {
      limitedCollection.forEach(article => {
        article.isTopTen = topTenIds.includes(article.id);
      });
    } else {
      console.warn('Top 10 pass returned no results; keeping previous Top 10 flags.');
    }
  } catch (err) {
    console.error('Top 10 update error:', err.message);
  }

  const outputData = {
    lastUpdated: new Date().toISOString(),
    articles: limitedCollection
  };

  await fs.writeFile('articles.json', JSON.stringify(outputData, null, 2));

  const remainingPending = limitedCollection.filter(a => needsSummarization(a)).length;
  console.log(`Successfully saved ${limitedCollection.length} articles (${remainingPending} still pending AI summary).`);
}

fetchAllNews().then(async () => {
  await sleep(2000);
  process.exit(0);
}).catch(err => {
  console.error('FATAL ERROR:', err);
  process.exit(1);
});
