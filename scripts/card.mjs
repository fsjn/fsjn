#!/usr/bin/env node
/**
 * Flart Studio GitHub profile generator.
 *
 * Collects aggregated statistics from every repository owned by the token
 * owner (private ones included) and renders:
 *   assets/banner-{dark,light}.svg   brand header
 *   assets/card-{dark,light}.svg     developer metrics
 *   assets/products/<slug>.svg       product grid tiles
 *
 * The SVGs are transparent and edge-to-edge: the README box already provides
 * the frame and padding. Nothing that identifies a private repository (name,
 * path, message, id) is written to the output; per-repository caches are
 * keyed by hashes.
 *
 * Usage:
 *   GH_TOKEN=... node scripts/card.mjs     fetch + render
 *   node scripts/card.mjs --render-only    render from data/stats.json
 *
 * Requires Node 20+ (global fetch), no dependencies.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { PRODUCTS } from './products.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STATS_FILE = resolve(ROOT, 'data/stats.json');
const API = 'https://api.github.com';

/** Static profile content. */
const PROFILE = Object.freeze({
	name: 'Flart Studio',
	subtitle: 'Premium elements & extensions for YOOtheme Pro — Joomla and WordPress, since 2008',
	since: 2008,
	products: 22,
	site: 'flart.studio',
	badges: ['PHP', 'JavaScript', 'Joomla', 'WordPress', 'YOOtheme Pro', 'UIkit'],
});

/** Languages that are noise for this profile. */
const IGNORED_LANGUAGES = new Set([
	'HTML', 'Dockerfile', 'Shell', 'Makefile', 'Batchfile', 'Go Template',
	'Ruby', 'Python', 'Smarty', 'PowerShell', 'Hack',
]);

/**
 * @typedef {object} RepoCache
 * @property {number} added    Lines added by the user
 * @property {number} removed  Lines removed by the user
 */

/**
 * @typedef {object} Stats
 * @property {string} updated            ISO date of the last fetch
 * @property {number} commits            Commit contributions, last 12 months
 * @property {number} repositories       Owned, non-fork repositories
 * @property {number} releases           Published releases, all time
 * @property {number} releasesYear       Published releases, last 12 months
 * @property {?string} lastRelease       ISO date of the newest release
 * @property {number} added              Lines added (all time)
 * @property {number} removed            Lines removed (all time)
 * @property {number} activeDays         Days with contributions, last 12 months
 * @property {number} totalDays          Days in the calendar window
 * @property {number} longestStreak      Longest run of active days
 * @property {Array<{month: string, count: number}>} months  Contributions per month
 * @property {number[]} punch            168 commit counts in TIME_ZONE, index = weekday * 24 + hour
 * @property {Array<{name: string, color: string, size: number}>} languages
 * @property {Object<string, RepoCache>} cache  Per-repository cache keyed by hash
 */

// ---------------------------------------------------------------------------
// GitHub API
// ---------------------------------------------------------------------------

const token = process.env.GH_TOKEN ?? '';

/**
 * @param {string} path
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
const gh = (path, init = {}) => fetch(`${API}${path}`, {
	...init,
	headers: {
		Authorization: `Bearer ${token}`,
		Accept: 'application/vnd.github+json',
		'X-GitHub-Api-Version': '2022-11-28',
		'User-Agent': 'flart-profile-card',
		...init.headers,
	},
});

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Opaque cache key, so the public stats file holds no repository identifiers.
 *
 * @param {string} id
 * @returns {string}
 */
const hash = (id) => createHash('sha256').update(id).digest('hex').slice(0, 16);

/**
 * @param {string} query
 * @param {Record<string, unknown>} [variables]
 * @returns {Promise<any>}
 */
async function graphql(query, variables = {}) {
	for (let attempt = 1; ; attempt++) {
		const res = await gh('/graphql', { method: 'POST', body: JSON.stringify({ query, variables }) });
		const json = await res.json().catch(() => null);

		if (res.ok && json?.data && !json.errors?.length) {
			return json.data;
		}

		if (attempt >= 3) {
			throw new Error(`GraphQL failed (${res.status}): ${JSON.stringify(json?.errors ?? json)}`);
		}

		await sleep(3000 * attempt);
	}
}

const CALENDAR_QUERY = `query {
	viewer {
		id
		login
		contributionsCollection {
			totalCommitContributions
			restrictedContributionsCount
			contributionCalendar {
				weeks { contributionDays { date contributionCount } }
			}
		}
	}
}`;

const REPOS_QUERY = `query ($after: String) {
	viewer {
		repositories(first: 25, after: $after, ownerAffiliations: OWNER, isFork: false) {
			totalCount
			pageInfo { hasNextPage endCursor }
			nodes {
				id
				nameWithOwner
				releases(first: 100, orderBy: { field: CREATED_AT, direction: DESC }) {
					totalCount
					nodes { publishedAt isDraft }
				}
				languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
					edges { size node { name color } }
				}
			}
		}
	}
}`;

const HISTORY_QUERY = `query ($owner: String!, $name: String!, $author: ID!, $since: GitTimestamp!, $after: String) {
	repository(owner: $owner, name: $name) {
		defaultBranchRef {
			target {
				... on Commit {
					history(first: 100, after: $after, since: $since, author: { id: $author }) {
						pageInfo { hasNextPage endCursor }
						nodes { committedDate }
					}
				}
			}
		}
	}
}`;

/** Time zone the punch card is shown in, whatever offset a commit recorded. */
const TIME_ZONE = 'Europe/Kyiv';

const weekdayHour = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, weekday: 'short', hour: 'numeric', hourCycle: 'h23' });
const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/**
 * Commit timestamps by the viewer on the default branch since a date.
 *
 * @param {string} repo    owner/name
 * @param {string} author  Viewer node id
 * @param {string} since   ISO timestamp
 * @returns {Promise<string[]>}
 */
async function commitDates(repo, author, since) {
	const [owner, name] = repo.split('/');
	const dates = [];
	let after = null;

	do {
		const history = (await graphql(HISTORY_QUERY, { owner, name, author, since, after }))
			.repository?.defaultBranchRef?.target?.history;

		if (!history) {
			break;
		}

		dates.push(...history.nodes.map((n) => n.committedDate));
		after = history.pageInfo.hasNextPage ? history.pageInfo.endCursor : null;
	} while (after);

	return dates;
}

/**
 * 7×24 histogram of commit times in TIME_ZONE.
 *
 * @param {string[]} dates
 * @returns {number[]}
 */
function punchCard(dates) {
	const out = new Array(168).fill(0);

	for (const date of dates) {
		const parts = Object.fromEntries(weekdayHour.formatToParts(new Date(date)).map((x) => [x.type, x.value]));
		out[WEEKDAY_INDEX[parts.weekday] * 24 + Number(parts.hour)]++;
	}

	return out;
}

/**
 * Reads a lazily computed statistics endpoint. GitHub answers 202 until the
 * data is ready, so this returns null and the caller retries later.
 *
 * @template T
 * @param {string} path
 * @param {(json: any) => T} parse
 * @param {T} empty  Value for repositories without history (204)
 * @returns {Promise<T|null>}
 */
async function statsEndpoint(path, parse, empty) {
	const res = await gh(path);

	if (res.status === 204) {
		return empty;
	}

	if (res.status !== 200) {
		return null;
	}

	const json = await res.json().catch(() => null);

	return json === null ? null : parse(json);
}

/**
 * Lines added/removed by `login` in one repository (null while computing).
 *
 * @param {string} repo  owner/name
 * @param {string} login
 * @returns {Promise<?{added: number, removed: number}>}
 */
const repoLines = (repo, login) => statsEndpoint(`/repos/${repo}/stats/contributors`, (authors) => (Array.isArray(authors) ? authors : [])
	.filter((a) => a?.author?.login?.toLowerCase() === login.toLowerCase())
	.flatMap((a) => a.weeks ?? [])
	.reduce((sum, w) => ({ added: sum.added + (w.a ?? 0), removed: sum.removed + (w.d ?? 0) }), { added: 0, removed: 0 }),
{ added: 0, removed: 0 });

/**
 * Runs `fn` over `items` with limited concurrency, preserving order.
 *
 * @template T, R
 * @param {T[]} items
 * @param {number} size
 * @param {(item: T) => Promise<R>} fn
 * @returns {Promise<Array<R|null>>}
 */
async function pool(items, size, fn) {
	const out = new Array(items.length).fill(null);
	let next = 0;

	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await fn(items[i]).catch(() => null);
		}
	};

	await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));

	return out;
}

/**
 * @param {number[]} counts  Daily counts in date order
 * @returns {number}
 */
function longestStreak(counts) {
	let best = 0;
	let run = 0;

	for (const c of counts) {
		run = c > 0 ? run + 1 : 0;
		best = Math.max(best, run);
	}

	return best;
}

/**
 * Contributions per calendar month, last 12 months including the current one.
 *
 * @param {Array<{date: string, contributionCount: number}>} days
 * @returns {Array<{month: string, count: number}>}
 */
function byMonth(days) {
	const map = new Map();

	for (const d of days) {
		const m = d.date.slice(0, 7);
		map.set(m, (map.get(m) ?? 0) + d.contributionCount);
	}

	return [...map.entries()].slice(-12).map(([month, count]) => ({ month, count }));
}

/**
 * @param {?Stats} previous
 * @returns {Promise<Stats>}
 */
async function collect(previous) {
	if (!token) {
		throw new Error('GH_TOKEN is not set');
	}

	const { viewer } = await graphql(CALENDAR_QUERY);
	const cc = viewer.contributionsCollection;
	const days = cc.contributionCalendar.weeks.flatMap((w) => w.contributionDays);

	/** @type {any[]} */
	const repos = [];
	let after = null;
	let repositories = 0;

	do {
		const page = (await graphql(REPOS_QUERY, { after })).viewer.repositories;
		repositories = page.totalCount;
		repos.push(...page.nodes);
		after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
	} while (after);

	// Languages
	const languages = new Map();

	for (const { size, node } of repos.flatMap((r) => r.languages.edges)) {
		if (!IGNORED_LANGUAGES.has(node.name)) {
			const entry = languages.get(node.name) ?? { name: node.name, color: node.color ?? '#8b949e', size: 0 };
			entry.size += size;
			languages.set(node.name, entry);
		}
	}

	// Releases
	const yearAgo = Date.now() - 365 * 864e5;
	const published = repos
		.flatMap((r) => r.releases.nodes)
		.filter((r) => !r.isDraft && r.publishedAt)
		.map((r) => Date.parse(r.publishedAt))
		.sort((x, y) => y - x);

	// Lines: retry repositories whose stats are still computing
	/** @type {Object<string, {added: number, removed: number}>} */
	const cache = {};
	const old = previous?.cache ?? {};
	let pending = repos.map((r) => ({ repo: r.nameWithOwner, key: hash(r.id) }));

	for (let round = 0; round < 6 && pending.length; round++) {
		if (round) {
			await sleep(5000);
		}

		const results = await pool(pending, 8, (p) => repoLines(p.repo, viewer.login));

		pending = pending.filter((p, i) => {
			if (results[i]) {
				cache[p.key] = results[i];
			}

			return !results[i];
		});
	}

	for (const p of pending) {
		cache[p.key] = { added: old[p.key]?.added ?? 0, removed: old[p.key]?.removed ?? 0 };
	}

	if (pending.length) {
		console.warn(`Line stats still computing for ${pending.length} repositories, cached values used`);
	}

	// Punch card from the viewer's own commits of the last 12 months
	const since = new Date(yearAgo).toISOString();
	const dates = (await pool(repos, 6, (r) => commitDates(r.nameWithOwner, viewer.id, since))).flat().filter(Boolean);

	const entries = Object.values(cache);

	return {
		updated: new Date().toISOString(),
		commits: cc.totalCommitContributions + cc.restrictedContributionsCount,
		repositories,
		releases: repos.reduce((s, r) => s + r.releases.totalCount, 0),
		releasesYear: published.filter((t) => t >= yearAgo).length,
		lastRelease: published.length ? new Date(published[0]).toISOString() : null,
		added: entries.reduce((s, e) => s + e.added, 0),
		removed: entries.reduce((s, e) => s + e.removed, 0),
		activeDays: days.filter((d) => d.contributionCount > 0).length,
		totalDays: days.length,
		longestStreak: longestStreak(days.map((d) => d.contributionCount)),
		months: byMonth(days),
		punch: punchCard(dates),
		languages: [...languages.values()].sort((a, b) => b.size - a.size),
		cache,
	};
}

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------

const THEMES = {
	// Brand palette from flart.studio: red #8f0808, greys #e5e5e5 / #f8f8f8
	dark: {
		panel: '#161b22', border: '#30363d', text: '#e6edf3', muted: '#8b949e',
		faint: '#21262d', accent: '#d64545',
	},
	light: {
		panel: '#f8f8f8', border: '#e5e5e5', text: '#222222', muted: '#999999',
		faint: '#eeeeee', accent: '#8f0808',
	},
};

const W = 880;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SANS = "'FS Work Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";
const THIN = "'FS Poppins','FS Work Sans',-apple-system,'Segoe UI',Helvetica,Arial,sans-serif";

/** @param {unknown} s */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Thin-space grouped integer: 4227 → "4 227". */
const int = (n) => Math.round(n).toLocaleString('en-US').replace(/,/g, ' ');

/**
 * Compact number: 1 622 308 → "1.6M".
 *
 * @param {number} n
 * @returns {string}
 */
function compact(n) {
	if (n >= 1e6) {
		return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
	}

	return n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(n);
}

/** Approximate advance width for uppercase letter-spaced labels. */
const capsWidth = (s, size, spacing) => [...s].length * (size * 0.68 + spacing);

let fontCss = '';

/** Embeds the subset brand fonts (OFL, see assets/fonts) once per process. */
async function loadFonts() {
	const face = async (family, file, weight) => {
		const data = await readFile(resolve(ROOT, 'assets/fonts', file));

		return `@font-face{font-family:'${family}';font-weight:${weight};src:url(data:font/woff2;base64,${data.toString('base64')}) format('woff2')}`;
	};

	fontCss = (await Promise.all([
		face('FS Work Sans', 'work-sans-latin-400-normal.woff2', 400),
		face('FS Work Sans', 'work-sans-latin-500-normal.woff2', 500),
		face('FS Poppins', 'poppins-latin-200-normal.woff2', 200),
		face('FS Poppins', 'poppins-latin-300-normal.woff2', 300),
	])).join('');
}

/**
 * Shared <style> block.
 *
 * @param {typeof THEMES.dark} t
 * @param {string} [extra]
 * @returns {string}
 */
const style = (t, extra = '') => `<style>${fontCss}
text{font-family:${SANS}}
.t{fill:${t.text}}.m{fill:${t.muted}}.r{fill:${t.accent}}
.caps{font-weight:500;letter-spacing:.14em;text-transform:uppercase}
.thin{font-family:${THIN};font-weight:200}
.a{animation:f .7s ease-out both}
@keyframes f{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.a{animation:none}}
${extra}</style>`;

// ---------------------------------------------------------------------------
// Banner
// ---------------------------------------------------------------------------

/**
 * @param {keyof typeof THEMES} name
 * @returns {string}
 */
function renderBanner(name) {
	const t = THEMES[name];
	const H = 76;
	const o = [];

	o.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(PROFILE.subtitle)}">`);
	o.push(style(t));
	o.push(`<text x="0" y="20" font-size="17" class="t" style="font-family:${THIN};font-weight:300">${esc(PROFILE.subtitle)}</text>`);

	let x = 0;
	o.push('<g class="a" style="animation-delay:.1s">');

	for (const label of PROFILE.badges) {
		const w = Math.round(capsWidth(label, 10.5, 1.5) + 22);
		o.push(`<rect x="${x + 0.5}" y="40.5" width="${w}" height="26" fill="none" stroke="${t.border}"/>`);
		o.push(`<text x="${x + w / 2}" y="57.5" text-anchor="middle" font-size="10.5" class="caps t">${esc(label)}</text>`);
		x += w + 8;
	}

	o.push('</g></svg>');

	return o.join('\n');
}

// ---------------------------------------------------------------------------
// Metrics card
// ---------------------------------------------------------------------------

/**
 * @param {Stats} s
 * @param {keyof typeof THEMES} name
 * @returns {string}
 */
function renderCard(s, name) {
	const t = THEMES[name];
	const years = new Date().getUTCFullYear() - PROFILE.since;
	const cadence = s.releasesYear ? 365 / s.releasesYear : 0;
	const sinceRelease = s.lastRelease ? Math.floor((Date.now() - Date.parse(s.lastRelease)) / 864e5) : null;
	const o = [];
	const a = (x) => o.push(x);

	// Layout (edge to edge, transparent)
	const gap = 12;
	const tileW = (W - 3 * gap) / 4;
	const tileH = 96;
	const tilesY = 26;
	const punchY = tilesY + tileH * 2 + gap + 58;
	const labelW = 40;
	const cellW = (W - labelW) / 24;
	const cellH = 22;
	const insightsY = punchY + 18 + 7 * cellH + 50;
	const lowerY = insightsY + 66;
	const leftW = 480;
	const rightX = leftW + 48;
	const rightW = W - rightX;
	const chartH = 120;
	const footY = lowerY + 30 + chartH + 40;
	const H = footY + 30;

	a(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Developer metrics for ${esc(PROFILE.name)}">`);
	a(style(t));

	/**
	 * Section heading with an optional right-aligned note.
	 *
	 * @param {number} x
	 * @param {number} y
	 * @param {string} label
	 * @param {string} [note]
	 * @param {number} [right]
	 */
	const heading = (x, y, label, note = '', right = W) => {
		a(`<text x="${x}" y="${y}" font-size="11" class="caps m">${esc(label)}</text>`);

		if (note) {
			a(`<text x="${right}" y="${y}" font-size="12" text-anchor="end" class="m">${esc(note)}</text>`);
		}
	};

	// KPI tiles
	heading(0, 11, 'Developer metrics', `updated ${s.updated.slice(0, 10)}`);

	const tiles = [
		[String(PROFILE.products), 'Products', 'free & pro editions'],
		[int(s.releases), 'Releases', `${int(s.releasesYear)} in the last 12 months`],
		[cadence ? `${cadence < 2 ? cadence.toFixed(1) : Math.round(cadence)}d` : '—', 'Release cadence', 'average between releases'],
		[sinceRelease === null ? '—' : sinceRelease === 0 ? 'today' : `${sinceRelease}d ago`, 'Last release', 'most recent build'],
		[int(s.commits), 'Commits', `${s.activeDays} active days, last 12 months`],
		[compact(s.added), 'Lines added', `${compact(s.removed)} removed`],
		[`${s.longestStreak}d`, 'Longest streak', 'consecutive active days'],
		[`${years} yrs`, 'Experience', `shipping since ${PROFILE.since}`],
	];

	tiles.forEach(([value, label, sub], i) => {
		const x = (i % 4) * (tileW + gap);
		const y = tilesY + Math.floor(i / 4) * (tileH + gap);
		a(`<g class="a" style="animation-delay:${(0.05 + i * 0.06).toFixed(2)}s">`);
		a(`<rect x="${x + 0.5}" y="${y + 0.5}" width="${tileW - 1}" height="${tileH - 1}" fill="${t.panel}" stroke="${t.border}"/>`);
		a(`<rect x="${x}" y="${y}" width="32" height="2" fill="${t.accent}"/>`);
		a(`<text x="${x + 18}" y="${y + 50}" font-size="34" class="thin t">${esc(value)}</text>`);
		a(`<text x="${x + 18}" y="${y + 70}" font-size="10" class="caps t">${esc(label)}</text>`);
		a(`<text x="${x + 18}" y="${y + 85}" font-size="11" class="m">${esc(sub)}</text>`);
		a('</g>');
	});

	// Punch card: weekdays Mon..Sun × 24 hours
	const order = [1, 2, 3, 4, 5, 6, 0];
	const maxPunch = Math.max(1, ...s.punch);
	const totalPunch = s.punch.reduce((x, y) => x + y, 0) || 1;
	heading(0, punchY, 'When I code', 'commits of the last 12 months, Kyiv time');
	a('<g class="a" style="animation-delay:.55s">');

	order.forEach((day, row) => {
		const y = punchY + 18 + row * cellH;
		a(`<text x="0" y="${y + cellH / 2 + 4}" font-size="11" class="m">${WEEKDAYS[day]}</text>`);

		for (let h = 0; h < 24; h++) {
			const v = s.punch[day * 24 + h];
			const k = Math.sqrt(v / maxPunch);
			const cx = (labelW + h * cellW + cellW / 2).toFixed(1);
			const cy = y + cellH / 2;

			a(v
				? `<circle cx="${cx}" cy="${cy}" r="${(1.8 + k * (cellH / 2 - 5)).toFixed(2)}" fill="${t.accent}" fill-opacity="${(0.35 + 0.65 * k).toFixed(2)}"/>`
				: `<circle cx="${cx}" cy="${cy}" r="1.2" fill="${t.border}"/>`);
		}
	});

	for (const h of [0, 3, 6, 9, 12, 15, 18, 21]) {
		a(`<text x="${(labelW + h * cellW + cellW / 2).toFixed(1)}" y="${punchY + 18 + 7 * cellH + 16}" font-size="10" text-anchor="middle" class="m">${String(h).padStart(2, '0')}:00</text>`);
	}

	a('</g>');

	// Insights under the punch card
	const dayTotal = (d) => s.punch.slice(d * 24, d * 24 + 24).reduce((x, y) => x + y, 0);
	const byHour = Array.from({ length: 24 }, (_, h) => order.reduce((sum, d) => sum + s.punch[d * 24 + h], 0));
	const topDay = order.reduce((x, y) => (dayTotal(y) > dayTotal(x) ? y : x));
	const topHour = byHour.indexOf(Math.max(...byHour));
	const pct = (n) => `${Math.round((n / totalPunch) * 100)}%`;
	const insights = [
		['Busiest day', DAY_NAMES[topDay]],
		['Peak hour', `${String(topHour).padStart(2, '0')}:00`],
		['Evenings 18–02', pct([...byHour.slice(18), ...byHour.slice(0, 2)].reduce((x, y) => x + y, 0))],
		['Weekends', pct(dayTotal(6) + dayTotal(0))],
	];

	a('<g class="a" style="animation-delay:.65s">');

	insights.forEach(([label, value], i) => {
		const x = i * (tileW + gap);
		a(`<text x="${x}" y="${insightsY}" font-size="10" class="caps m">${esc(label)}</text>`);
		a(`<text x="${x}" y="${insightsY + 28}" font-size="24" class="thin t" style="font-weight:300">${esc(value)}</text>`);
	});

	a('</g>');

	// Monthly contributions
	const maxMonth = Math.max(1, ...s.months.map((m) => m.count));
	const barGap = 8;
	const barW = (leftW - barGap * (s.months.length - 1)) / Math.max(1, s.months.length);
	const base = lowerY + 30 + chartH;
	heading(0, lowerY, 'Monthly contributions', '', leftW);
	a('<g class="a" style="animation-delay:.75s">');
	a(`<line x1="0" x2="${leftW}" y1="${base + 0.5}" y2="${base + 0.5}" stroke="${t.border}"/>`);

	s.months.forEach((m, i) => {
		const h = Math.max(2, (m.count / maxMonth) * (chartH - 18));
		const x = i * (barW + barGap);
		const current = i === s.months.length - 1;
		a(`<rect x="${x.toFixed(1)}" y="${(base - h).toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" fill="${t.accent}" fill-opacity="${current ? 0.3 : 0.7}"/>`);

		if (m.count === maxMonth) {
			a(`<text x="${(x + barW / 2).toFixed(1)}" y="${(base - h - 6).toFixed(1)}" font-size="10.5" text-anchor="middle" class="t">${int(m.count)}</text>`);
		}

		a(`<text x="${(x + barW / 2).toFixed(1)}" y="${base + 17}" font-size="10" text-anchor="middle" class="m">${MONTHS[Number(m.month.slice(5)) - 1]}</text>`);
	});

	a('</g>');

	// Languages: top 4, the rest folded into "Other"
	const total = s.languages.reduce((sum, l) => sum + l.size, 0) || 1;
	const langs = s.languages.slice(0, 4).map((l) => ({ name: l.name, color: l.color, p: (l.size / total) * 100 }));
	const rest = 100 - langs.reduce((sum, l) => sum + l.p, 0);

	if (rest >= 0.05) {
		langs.push({ name: 'Other', color: t.muted, p: rest });
	}

	heading(rightX, lowerY, 'Languages');
	a('<g class="a" style="animation-delay:.85s">');

	langs.forEach((l, i) => {
		const y = lowerY + 36 + i * 26;
		a(`<text x="${rightX}" y="${y}" font-size="12.5" class="t">${esc(l.name)}</text>`);
		a(`<text x="${W}" y="${y}" font-size="12" text-anchor="end" class="m">${l.p.toFixed(1)}%</text>`);
		a(`<rect x="${rightX}" y="${y + 6}" width="${rightW}" height="3" fill="${t.faint}"/>`);
		a(`<rect x="${rightX}" y="${y + 6}" width="${Math.max(2, (rightW * l.p) / 100).toFixed(1)}" height="3" fill="${l.color}"/>`);
	});

	a('</g>');

	// Footer
	a(`<line x1="0" x2="${W}" y1="${footY + 0.5}" y2="${footY + 0.5}" stroke="${t.border}"/>`);
	a(`<text x="0" y="${footY + 24}" font-size="12" class="m">${int(s.repositories)} private repositories · aggregated statistics only, no source exposed</text>`);
	a(`<text x="${W}" y="${footY + 24}" font-size="10.5" text-anchor="end" class="caps r">${esc(PROFILE.site)} →</text>`);
	a('</svg>');

	return o.join('\n');
}

/**
 * Section heading matching the card's caps labels, with a hairline rule.
 *
 * @param {string} label
 * @param {string} note
 * @param {keyof typeof THEMES} name
 * @returns {string}
 */
function renderHeading(label, note, name) {
	const t = THEMES[name];

	return [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="40" viewBox="0 0 ${W} 40" role="img" aria-label="${esc(label)}">`,
		style(t),
		`<text x="0" y="30" font-size="11" class="caps m">${esc(label)}</text>`,
		`<text x="${W}" y="30" font-size="12" text-anchor="end" class="m">${esc(note)}</text>`,
		'</svg>',
	].join('\n');
}

// ---------------------------------------------------------------------------
// Product tiles
// ---------------------------------------------------------------------------

/**
 * One grid tile; mid-grey so it reads on both GitHub themes.
 *
 * @param {import('./products.mjs').Product} p
 * @returns {string}
 */
function renderProduct(p) {
	const w = 160;
	const h = 124;
	const color = '#8b949e';

	return [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(p.name)}">`,
		style(THEMES.dark, `.l{fill:${color}}`),
		`<svg x="${w / 2 - 30}" y="12" width="60" height="60" viewBox="${p.viewBox}" fill="${color}">${p.icon}</svg>`,
		`<text x="${w / 2}" y="104" font-size="11.5" text-anchor="middle" class="caps l">${esc(p.name)}</text>`,
		'</svg>',
	].join('\n');
}

// ---------------------------------------------------------------------------
// README
// ---------------------------------------------------------------------------

/**
 * Theme-aware image for the README.
 *
 * @param {string} base  Asset path without the "-dark.svg" suffix
 * @param {string} alt
 * @returns {string}
 */
const picture = (base, alt) => `<picture>
  <source media="(prefers-color-scheme: dark)" srcset="${base}-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="${base}-light.svg">
  <img alt="${esc(alt)}" src="${base}-dark.svg" width="100%">
</picture>`;

/** @returns {string} */
function renderReadme() {
	const tiles = PRODUCTS
		.map((p) => `<a href="${p.url}" title="${esc(p.name)}"><img src="assets/products/${p.slug}.svg" alt="${esc(p.name)}" width="132"></a>`)
		.join('\n');

	return `<!-- Generated by scripts/card.mjs, edit the script instead. -->
<a href="https://${PROFILE.site}">
${picture('assets/banner', `${PROFILE.name} — ${PROFILE.subtitle}`)}
</a>

<br>

${picture('assets/card', 'Developer metrics aggregated from private repositories')}

${picture('assets/elements', 'YOOtheme Pro elements')}

<p align="center">
${tiles}
</p>
`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const previous = await readFile(STATS_FILE, 'utf8').then(JSON.parse).catch(() => null);
const stats = process.argv.includes('--render-only') ? previous : await collect(previous);

if (!stats?.punch) {
	throw new Error('No compatible stats available to render, run with GH_TOKEN first');
}

await loadFonts();
await mkdir(resolve(ROOT, 'assets/products'), { recursive: true });
await mkdir(dirname(STATS_FILE), { recursive: true });
await writeFile(STATS_FILE, `${JSON.stringify(stats, null, '\t')}\n`);

for (const theme of /** @type {const} */ (['dark', 'light'])) {
	await writeFile(resolve(ROOT, `assets/banner-${theme}.svg`), renderBanner(theme));
	await writeFile(resolve(ROOT, `assets/card-${theme}.svg`), renderCard(stats, theme));
	await writeFile(resolve(ROOT, `assets/elements-${theme}.svg`), renderHeading('YOOtheme Pro elements', 'free & pro · Joomla and WordPress', theme));
}

for (const p of PRODUCTS) {
	await writeFile(resolve(ROOT, `assets/products/${p.slug}.svg`), renderProduct(p));
}

await writeFile(resolve(ROOT, 'README.md'), renderReadme());

console.log(`Rendered: ${stats.commits} commits, ${stats.releases} releases (${stats.releasesYear} in 12 months), ${stats.repositories} repositories`);
