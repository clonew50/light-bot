/**
 * webTools.js — keyless internet access for the AI agent
 * ------------------------------------------------------
 * SEARCH: webSearch(query, { limit, freshness }) asks several public, key-free sources
 *         (Bing RSS, DuckDuckGo instant answers, DuckDuckGo HTML, Wikipedia, Mojeek)
 *         and merges whatever answers into { title, url, domain, snippet } results.
 * OPEN:   readWebPage(url, { maxChars }) downloads a page and returns readable text
 *         (article body, JSON or plain text) with title/description/links.
 *
 * No API key, no signup, no external service: plain HTTP + `cheerio` (already installed).
 */
import dns from 'dns';
import axios from 'axios';
import * as cheerio from 'cheerio';

export const SEARCH_RESULT_LIMIT = 8;
export const MAX_PAGE_CHARS = 20000;
const REQUEST_TIMEOUT_MS = 15000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 120;

const READABLE_CONTENT_TYPES = ['text/', 'application/json', 'application/xml', 'application/xhtml', 'application/rss+xml', 'application/atom+xml', 'application/javascript'];

function isReadableContentType(contentType = '') {
	const type = String(contentType || '').toLowerCase().split(';')[0].trim();
	if (!type) return true;
	return READABLE_CONTENT_TYPES.some((prefix) => type.startsWith(prefix));
}

function looksBinary(text = '') {
	const sample = String(text || '').slice(0, 800);
	if (!sample) return false;
	let suspicious = 0;
	for (let i = 0; i < sample.length; i++) {
		const code = sample.charCodeAt(i);
		if (code === 0) return true;
		if (code < 9 || (code > 13 && code < 32)) suspicious++;
	}
	return suspicious / sample.length > 0.05;
}

const USER_AGENT =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const cache = new Map();

function cacheGet(key) {
	const hit = cache.get(key);
	if (!hit) return null;
	if (Date.now() - hit.at > CACHE_TTL_MS) {
		cache.delete(key);
		return null;
	}
	return hit.value;
}

function cacheSet(key, value) {
	cache.set(key, { at: Date.now(), value });
	while (cache.size > CACHE_MAX_ENTRIES) {
		cache.delete(cache.keys().next().value);
	}
}

function isBlockedIpv4(ip = '') {
	const parts = String(ip).split('.').map((part) => Number(part));
	if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
	const [a, b, c] = parts;
	if (a === 0 || a === 10 || a === 127) return true;
	if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
	if (a === 169 && b === 254) return true; // link-local / cloud metadata
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) return true;
	if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return true;
	if (a === 203 && b === 0 && c === 113) return true;
	if (a >= 224) return true; // multicast + broadcast + reserved
	return false;
}

/** Hosts the bot must never be tricked into calling (SSRF / metadata / LAN). */
export function isBlockedHost(hostname = '') {
	const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').trim();
	if (!host) return true;
	if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
	if (host === '0.0.0.0' || host === '0') return true;

	// IPv6 literals (URL keeps the brackets off in .hostname).
	if (host.includes(':')) {
		if (host === '::' || host === '::1') return true;
		if (host.startsWith('::ffff:')) {
			const mapped = host.slice('::ffff:'.length);
			return /^\d+\.\d+\.\d+\.\d+$/.test(mapped) ? isBlockedIpv4(mapped) : true;
		}
		if (host.startsWith('fe80') || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('ff') || host.startsWith('2001:db8')) return true;
		return false;
	}

	if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return isBlockedIpv4(host);
	return false;
}

/** True when a hostname resolves ONLY to private/loopback/link-local addresses. */
export async function resolvesToBlockedAddress(hostname = '') {
	const host = String(hostname || '').replace(/^\[|\]$/g, '').trim();
	if (!host) return true;
	if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) return isBlockedHost(host);
	try {
		const records = await dns.promises.lookup(host, { all: true, verbatim: true });
		if (!Array.isArray(records) || !records.length) return false;
		return records.some((record) => isBlockedHost(record?.address || ''));
	} catch {
		// Unresolvable names simply fail at the fetch layer; nothing to block here.
		return false;
	}
}

/**
 * Validate a URL for outbound use: http(s) only, public host, and (optionally) DNS
 * records that do not point back into the private network.
 */
export async function assertPublicUrl(rawUrl = '', { checkDns = true } = {}) {
	const inspected = inspectPublicUrl(rawUrl);
	if (!inspected.ok) throw new Error(inspected.error);
	if (checkDns) {
		const host = new URL(inspected.url).hostname;
		if (await resolvesToBlockedAddress(host)) {
			throw new Error('الرابط بيشاور على عنوان شبكة داخلية/خاصة (SSRF) واترفض.');
		}
	}
	return inspected.url;
}

/**
 * fetch() that re-validates EVERY redirect hop and never silently follows a
 * redirect into a private network. Returns { response, url } with the final URL.
 */
export async function safeFetch(rawUrl, { fetchFn = global.fetch, maxRedirects = 4, checkDns = true, ...init } = {}) {
	if (typeof fetchFn !== 'function') throw new Error('fetch is not available in this runtime.');
	let current = await assertPublicUrl(rawUrl, { checkDns });
	for (let hop = 0; hop <= maxRedirects; hop++) {
		const response = await fetchFn(current, { ...init, redirect: 'manual' });
		const status = Number(response?.status) || 0;
		if (status >= 300 && status < 400) {
			const location = response.headers?.get?.('location');
			if (!location) return { response, url: current };
			let next = '';
			try {
				next = new URL(String(location), current).href;
			} catch {
				throw new Error('إعادة توجيه غير صالحة واترفضت.');
			}
			current = await assertPublicUrl(next, { checkDns });
			continue;
		}
		return { response, url: current };
	}
	throw new Error('عدد إعادات التوجيه أكبر من المسموح.');
}

/** Normalize + validate a URL the agent wants to open. Returns { ok, url } or { ok:false, error }. */
export function inspectPublicUrl(rawUrl = '') {
	const cleaned = String(rawUrl || '').trim();
	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
	let parsed;
	try {
		parsed = new URL(withScheme);
	} catch {
		return { ok: false, error: `"${rawUrl}" is not a valid URL.` };
	}
	if (!/^https?:$/.test(parsed.protocol)) {
		return { ok: false, error: 'Only http:// and https:// URLs can be opened.' };
	}
	if (isBlockedHost(parsed.hostname)) {
		return { ok: false, error: 'Local/private network addresses cannot be opened.' };
	}
	return { ok: true, url: parsed.href };
}

function decodeRedirect(href = '') {
	const raw = String(href || '').trim();
	if (!raw) return '';
	try {
		const url = raw.startsWith('//') ? `https:${raw}` : raw;
		const parsed = new URL(url, 'https://duckduckgo.com');
		const target = parsed.searchParams.get('uddg') || parsed.searchParams.get('u') || parsed.searchParams.get('url');
		if (target) return decodeURIComponent(target);
		return parsed.href;
	} catch {
		return raw.startsWith('http') ? raw : '';
	}
}

function domainOf(url = '') {
	try {
		return new URL(url).hostname.replace(/^www\./, '');
	} catch {
		return '';
	}
}

function cleanText(value = '') {
	return String(value || '')
		.replace(/\s+/g, ' ')
		.replace(/^[\s\-–—|•]+|[\s\-–—|•]+$/g, '')
		.trim();
}

function freshnessParam(freshness = '') {
	const key = String(freshness || '').toLowerCase();
	if (/^(day|1d|24h|today)$/.test(key)) return 'd';
	if (/^(week|7d|this week)$/.test(key)) return 'w';
	if (/^(month|30d)$/.test(key)) return 'm';
	if (/^(year|12m|1y)$/.test(key)) return 'y';
	return '';
}

/** axios hook: refuse a redirect that leaves the public internet. */
function guardRedirect(options = {}) {
	const href = String(options.href || '');
	const fallback = `${options.protocol || 'https:'}//${options.hostname || options.host || ''}${options.path || ''}`;
	const checked = inspectPublicUrl(href || fallback);
	if (!checked.ok) throw new Error(checked.error);
}

async function httpText(url, { params, timeoutMs = REQUEST_TIMEOUT_MS, headers = {} } = {}) {
	const res = await axios.get(url, {
		params,
		timeout: timeoutMs,
		maxRedirects: 5,
		maxContentLength: 8 * 1024 * 1024,
		responseType: 'text',
		validateStatus: (status) => status >= 200 && status < 400,
		beforeRedirect: guardRedirect,
		headers: {
			'User-Agent': USER_AGENT,
			Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5',
			'Accept-Language': 'ar,en-US;q=0.9,en;q=0.8',
			'Cache-Control': 'no-cache',
			...headers,
		},
	});
	const body = typeof res.data === 'string' ? res.data : String(res.data || '');
	return { body, contentType: String(res.headers?.['content-type'] || '').toLowerCase() };
}

const SEARCH_ENGINES = [
	{
		// Bing's RSS endpoint answers plain HTTP without JavaScript, so it works from
		// servers and datacenter IPs where the HTML search pages are blocked.
		name: 'bing',
		async run(query) {
			const { body } = await httpText('https://www.bing.com/search', {
				params: { q: query, format: 'rss', count: 10 },
				headers: { Accept: 'application/rss+xml,application/xml,text/xml,*/*' },
			});
			const $ = cheerio.load(body, { xmlMode: true });
			const out = [];
			$('item').each((_, el) => {
				const node = $(el);
				out.push({
					title: cleanText(node.find('title').first().text()),
					url: decodeRedirect(node.find('link').first().text()),
					snippet: cleanText(node.find('description').first().text()),
					publishedAt: cleanText(node.find('pubDate').first().text()),
				});
			});
			return out;
		},
	},
	{
		// Bing News RSS is keyless, answers every query and — unlike Google News — its links
		// resolve to the publisher's own article URL, so web_open can actually read them.
		name: 'bing-news',
		async run(query) {
			const { body } = await httpText('https://www.bing.com/news/search', {
				params: { q: query, format: 'rss', count: 15 },
				headers: { Accept: 'application/rss+xml,application/xml,text/xml,*/*' },
			});
			const $ = cheerio.load(body, { xmlMode: true });
			const out = [];
			$('item').each((_, el) => {
				const node = $(el);
				const title = cleanText(node.find('title').first().text());
				let url = node.find('link').first().text().trim();
				try {
					const inner = new URL(url).searchParams.get('url');
					if (inner) url = inner;
				} catch {}
				if (!title || !url) return;
				out.push({
					title,
					url,
					snippet: cleanText(String(node.find('description').first().text() || '').replace(/<[^>]+>/g, ' ')),
					publishedAt: cleanText(node.find('pubDate').first().text()),
				});
			});
			return out;
		},
	},
	{
		name: 'duckduckgo-answers',
		async run(query) {
			const { body } = await httpText('https://api.duckduckgo.com/', {
				params: { q: query, format: 'json', no_html: 1, no_redirect: 1, skip_disambig: 1 },
				headers: { Accept: 'application/json' },
			});
			let data;
			try {
				data = JSON.parse(body);
			} catch {
				return [];
			}
			const out = [];
			if (data?.AbstractText && data?.AbstractURL) {
				out.push({
					title: cleanText(data.Heading || data.AbstractSource || 'DuckDuckGo'),
					url: data.AbstractURL,
					snippet: cleanText(data.AbstractText),
				});
			}
			const walk = (topics) => {
				for (const topic of Array.isArray(topics) ? topics : []) {
					if (Array.isArray(topic?.Topics)) {
						walk(topic.Topics);
						continue;
					}
					if (topic?.FirstURL && topic?.Text) {
						out.push({ title: cleanText(topic.Text).slice(0, 120), url: topic.FirstURL, snippet: cleanText(topic.Text) });
					}
				}
			};
			walk(data?.RelatedTopics);
			return out;
		},
	},
	{
		name: 'duckduckgo',
		async run(query, df) {
			const { body } = await httpText('https://html.duckduckgo.com/html/', {
				params: df ? { q: query, df, kl: 'wt-wt' } : { q: query, kl: 'wt-wt' },
			});
			const $ = cheerio.load(body);
			const out = [];
			$('div.result, div.web-result').each((_, el) => {
				const node = $(el);
				const link = node.find('a.result__a').first();
				const title = cleanText(link.text());
				const url = decodeRedirect(link.attr('href'));
				if (title && url) out.push({ title, url, snippet: cleanText(node.find('.result__snippet').first().text()) });
			});
			return out;
		},
	},
	{
		name: 'wikipedia',
		async run(query) {
			const lang = /[\u0600-\u06FF]/.test(query) ? 'ar' : 'en';
			const request = () =>
				httpText(`https://${lang}.wikipedia.org/w/api.php`, {
					params: { action: 'query', list: 'search', srsearch: query, srlimit: 5, format: 'json', utf8: 1 },
					headers: { Accept: 'application/json' },
				});
			let body;
			try {
				({ body } = await request());
			} catch {
				// Wikipedia rate-limits shared IPs briefly; one short retry is enough.
				await new Promise((resolve) => setTimeout(resolve, 700));
				({ body } = await request());
			}
			let data;
			try {
				data = JSON.parse(body);
			} catch {
				return [];
			}
			const hits = Array.isArray(data?.query?.search) ? data.query.search : [];
			return hits.map((hit) => ({
				title: cleanText(hit.title),
				url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(hit.title || '').replace(/ /g, '_'))}`,
				snippet: cleanText(String(hit.snippet || '').replace(/<[^>]+>/g, '')),
			}));
		},
	},
	{
		name: 'mojeek',
		async run(query) {
			const { body } = await httpText('https://www.mojeek.com/search', { params: { q: query } });
			const $ = cheerio.load(body);
			const out = [];
			$('ul.results-standard li').each((_, el) => {
				const node = $(el);
				const link = node.find('a.title, h2 a').first();
				const title = cleanText(link.text());
				const url = link.attr('href');
				if (title && url && /^https?:/i.test(url)) {
					out.push({ title, url, snippet: cleanText(node.find('p.s, .s').first().text()) });
				}
			});
			return out;
		},
	},
];

function dedupeResults(results, limit, query = '') {
	const seen = new Set();
	const out = [];
	const tokens = String(query || '')
		.toLowerCase()
		.split(/\s+/)
		.filter((token) => token.length >= 3);
	for (const item of results) {
		const url = String(item.url || '');
		if (!/^https?:/i.test(url)) continue;
		const host = domainOf(url);
		if (!host || isBlockedHost(host)) continue;
		const key = url.replace(/[?#].*$/, '').replace(/\/$/, '').toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		const haystack = `${item.title || ''} ${item.snippet || ''} ${url}`.toLowerCase();
		if (tokens.length && !tokens.some((token) => haystack.includes(token))) continue;
		out.push({
			title: cleanText(item.title).slice(0, 200) || host,
			url,
			domain: host,
			snippet: cleanText(item.snippet).slice(0, 400),
			publishedAt: cleanText(item.publishedAt || '') || undefined,
		});
		if (out.length >= limit) break;
	}
	return out;
}

/**
 * Keyless web search across several public sources with merging + a short cache.
 * Returns { ok, query, engines, results: [{ title, url, domain, snippet }], errors }.
 */
export async function webSearch(query, { limit = 6, freshness = '' } = {}) {
	const q = cleanText(query);
	if (!q) return { ok: false, error: 'Search query must not be empty.' };

	const cap = Math.max(1, Math.min(Number(limit) || 6, SEARCH_RESULT_LIMIT));
	const df = freshnessParam(freshness);
	const cacheKey = `search:${q.toLowerCase()}:${cap}:${df}`;
	const cached = cacheGet(cacheKey);
	if (cached) return { ...cached, cached: true };

	const errors = [];
	const used = [];
	const gathered = [];
	const settled = await Promise.allSettled(SEARCH_ENGINES.map((engine) => engine.run(q, df)));
	settled.forEach((result, index) => {
		const engine = SEARCH_ENGINES[index];
		if (result.status === 'rejected') {
			errors.push(`${engine.name}: ${result.reason?.message || String(result.reason)}`);
			return;
		}
		if (!Array.isArray(result.value) || !result.value.length) {
			errors.push(`${engine.name}: no results`);
			return;
		}
		used.push(engine.name);
		gathered.push(...result.value);
	});

	let results = dedupeResults(gathered, cap, q);
	// Never let the relevance filter empty a page of otherwise valid results.
	if (results.length < 2) {
		const unfiltered = dedupeResults(gathered, cap);
		if (unfiltered.length > results.length) results = unfiltered;
	}
	if (!results.length) {
		return { ok: false, error: 'No search source returned usable results.', query: q, errors: errors.slice(0, 5) };
	}

	const payload = {
		ok: true,
		query: q,
		engines: used,
		results,
		errors: errors.slice(0, 4),
		hint: 'Call web_open({ url }) on the best 1-2 results to read the full content before answering, then cite the source domains in the reply.',
	};
	cacheSet(cacheKey, payload);
	return payload;
}

function htmlToReadableText($) {
	$('script, style, noscript, svg, iframe, form, button, nav, footer, header, aside, [aria-hidden="true"]').remove();
	const root = $('article').length ? $('article').first() : $('main').length ? $('main').first() : $('body');
	const lines = [];
	root.find('h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, figcaption, dd, dt, td').each((_, el) => {
		const text = cleanText($(el).text());
		if (text.length < 2) return;
		if (lines.length && lines[lines.length - 1] === text) return;
		lines.push(text);
	});
	if (lines.length < 4) {
		return cleanText(root.text());
	}
	return lines.join('\n');
}

/**
 * Download a page and return readable content. Handles HTML, JSON and plain text.
 * Returns { ok, url, status, title, description, siteName, publishedAt, text, truncated, links }.
 */
export async function readWebPage(url, { maxChars = 6000 } = {}) {
	const inspected = inspectPublicUrl(url);
	if (!inspected.ok) return { ok: false, url: String(url || ''), error: inspected.error };
	// A public hostname may still resolve to a LAN/loopback address (DNS rebinding).
	if (await resolvesToBlockedAddress(new URL(inspected.url).hostname)) {
		return { ok: false, url: inspected.url, error: 'الرابط بيشاور على عنوان شبكة داخلية/خاصة (SSRF) واترفض.' };
	}

	const cacheKey = `page:${inspected.url}`;
	const cap = Math.max(1000, Math.min(Number(maxChars) || 6000, MAX_PAGE_CHARS));
	const cached = cacheGet(cacheKey);
	if (cached) {
		const text = cached.text.slice(0, cap);
		return { ...cached, text, truncated: cached.text.length > cap, cached: true };
	}

	let res;
	try {
		res = await axios.get(inspected.url, {
			timeout: REQUEST_TIMEOUT_MS,
			maxRedirects: 5,
			maxContentLength: 10 * 1024 * 1024,
			responseType: 'text',
			validateStatus: (status) => status >= 200 && status < 400,
			beforeRedirect: guardRedirect,
			headers: {
				'User-Agent': USER_AGENT,
				Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5',
				'Accept-Language': 'ar,en-US;q=0.9,en;q=0.8',
			},
		});
	} catch (err) {
		return { ok: false, url: inspected.url, error: `Failed to open page: ${err?.message || String(err)}` };
	}

	const contentType = String(res.headers?.['content-type'] || '').toLowerCase();
	const body = typeof res.data === 'string' ? res.data : String(res.data || '');

	if (!isReadableContentType(contentType) || (looksBinary(body) && !contentType.includes('html'))) {
		return {
			ok: false,
			url: inspected.url,
			contentType: contentType.split(';')[0] || 'unknown',
			error: `This URL points to a file, not a readable web page (${contentType.split(';')[0] || 'binary'}). Open an HTML/JSON page instead.`,
		};
	}

	let title = '';
	let description = '';
	let siteName = '';
	let publishedAt = '';
	let text = '';
	let links = [];

	if (contentType.includes('json')) {
		let pretty = body;
		try {
			pretty = JSON.stringify(JSON.parse(body), null, 2);
		} catch {}
		text = String(pretty || '').slice(0, MAX_PAGE_CHARS);
		title = inspected.url;
	} else if (contentType.includes('html') || /^\s*<(?:!doctype|html|head|body)/i.test(body)) {
		const $ = cheerio.load(body);
		title = cleanText($('meta[property="og:title"]').attr('content') || $('title').first().text());
		description = cleanText($('meta[property="og:description"]').attr('content') || $('meta[name="description"]').attr('content'));
		siteName = cleanText($('meta[property="og:site_name"]').attr('content'));
		publishedAt = cleanText(
			$('meta[property="article:published_time"]').attr('content') ||
				$('meta[name="publish-date"]').attr('content') ||
				$('time[datetime]').first().attr('datetime')
		);
		text = htmlToReadableText($).slice(0, MAX_PAGE_CHARS);
		links = [];
		$('a[href]').each((_, el) => {
			if (links.length >= 12) return;
			const href = $(el).attr('href');
			const label = cleanText($(el).text());
			if (!href || !label || label.length < 3) return;
			const resolved = decodeRedirect(href);
			if (!/^https?:/i.test(resolved)) return;
			if (links.some((l) => l.url === resolved)) return;
			links.push({ title: label.slice(0, 120), url: resolved });
		});
	} else {
		text = body.slice(0, MAX_PAGE_CHARS);
		title = inspected.url;
	}

	text = String(text || '').replace(/\n{3,}/g, '\n\n').trim();
	if (!text) {
		return { ok: false, url: inspected.url, error: 'The page returned no readable text (it may need JavaScript or a login).' };
	}

	const payload = {
		ok: true,
		url: res.request?.res?.responseUrl || inspected.url,
		status: res.status,
		contentType: contentType.split(';')[0] || 'unknown',
		title,
		description,
		siteName,
		publishedAt,
		text,
		chars: text.length,
		links,
	};
	cacheSet(cacheKey, payload);
	const capped = text.slice(0, cap);
	return { ...payload, text: capped, truncated: text.length > cap, chars: text.length };
}

export function clearWebCache() {
	cache.clear();
}
