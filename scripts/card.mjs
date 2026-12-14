#!/usr/bin/env node
/**
 * Flart Studio profile card generator.
 *
 * Collects aggregated statistics from all repositories owned by the token
 * owner (private ones included) and renders dark and light SVG cards.
 * Nothing that identifies a private repository (name, path, message) is
 * written to the output.
 *
 * Usage:
 *   GH_TOKEN=... node scripts/card.mjs          fetch + render
 *   node scripts/card.mjs --render-only         render from data/stats.json
 *
 * Requires Node 20+ (global fetch), no dependencies.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STATS_FILE = resolve(ROOT, 'data/stats.json');
const API = 'https://api.github.com';

/** Static profile content. */
const PROFILE = Object.freeze({
	title: 'Anatoliy · Flart Studio',
	subtitle: 'Premium elements & extensions for YOOtheme Pro — Joomla & WordPress',
	since: 2008,
	site: 'flart.studio',
	badges: [
		['Since 2008', 'gold'],
		['23+ commercial plugins', 'violet'],
		['YOOtheme Pro', 'cyan'],
		['PHP', 'php'],
		['Joomla', 'joomla'],
		['WordPress', 'wp'],
	],
});

/** Languages that are noise for this profile. */
const IGNORED_LANGUAGES = new Set([
	'HTML', 'Dockerfile', 'Shell', 'Makefile', 'Batchfile', 'Go Template',
	'Ruby', 'Python', 'Smarty', 'PowerShell', 'Hack',
]);

/**
 * @typedef {object} Stats
 * @property {string} login
 * @property {string} updated ISO date of the last fetch
 * @property {number} commits Commit contributions in the last 12 months
 * @property {number} repositories Owned, non-fork repositories
 * @property {number} releases Releases across owned repositories
 * @property {number} added Lines added by the user (all time)
 * @property {number} removed Lines removed by the user (all time)
 * @property {number} activeDays Days with at least one contribution
 * @property {number} totalDays Days in the calendar window
 * @property {number} peak Highest daily contribution count
 * @property {Array<{name: string, color: string, size: number}>} languages
 * @property {Array<Array<{date: string, count: number, level: number}>>} weeks
 * @property {Object<string, {added: number, removed: number}>} lines Per-repo cache keyed by opaque id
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
const gh = (path, init = {}) => fetch(path.startsWith('http') ? path : `${API}${path}`, {
	...init,
	headers: {
		Authorization: `Bearer ${token}`,
		Accept: 'application/vnd.github+json',
		'X-GitHub-Api-Version': '2022-11-28',
		'User-Agent': 'flart-profile-card',
		...init.headers,
	},
});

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

/** Opaque cache key, so the public stats file holds no repository identifiers. */
const key = (id) => createHash('sha256').update(id).digest('hex').slice(0, 16);

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CALENDAR_QUERY = `query {
	viewer {
		login
		contributionsCollection {
			totalCommitContributions
			restrictedContributionsCount
			contributionCalendar {
				weeks { contributionDays { date contributionCount contributionLevel } }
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
				releases { totalCount }
				languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
					edges { size node { name color } }
				}
			}
		}
	}
}`;

const LEVELS = { NONE: 0, FIRST_QUARTILE: 1, SECOND_QUARTILE: 2, THIRD_QUARTILE: 3, FOURTH_QUARTILE: 4 };

/**
 * Lines added/removed by `login` in one repository. GitHub computes these
 * stats lazily and answers 202 until ready, so callers retry.
 *
 * @param {string} nameWithOwner
 * @param {string} login
 * @returns {Promise<{added: number, removed: number}|null>} null while not ready
 */
async function repoLines(nameWithOwner, login) {
	const res = await gh(`/repos/${nameWithOwner}/stats/contributors`);

	if (res.status === 204) {
		return { added: 0, removed: 0 };
	}

	if (res.status !== 200) {
		return null;
	}

	const authors = await res.json().catch(() => []);
	const mine = Array.isArray(authors)
		? authors.filter((a) => a?.author?.login?.toLowerCase() === login.toLowerCase())
		: [];

	return mine.flatMap((a) => a.weeks ?? []).reduce(
		(sum, w) => ({ added: sum.added + (w.a ?? 0), removed: sum.removed + (w.d ?? 0) }),
		{ added: 0, removed: 0 },
	);
}

/**
 * @param {Stats|null} previous
 * @returns {Promise<Stats>}
 */
async function collect(previous) {
	if (!token) {
		throw new Error('GH_TOKEN is not set');
	}

	const { viewer } = await graphql(CALENDAR_QUERY);
	const cc = viewer.contributionsCollection;
	const weeks = cc.contributionCalendar.weeks.map((w) => w.contributionDays.map((d) => ({
		date: d.date,
		count: d.contributionCount,
		level: LEVELS[d.contributionLevel] ?? 0,
	})));
	const days = weeks.flat();

	/** @type {Array<any>} */
	const repos = [];
	let after = null;
	let totalCount = 0;

	do {
		const page = (await graphql(REPOS_QUERY, { after })).viewer.repositories;
		totalCount = page.totalCount;
		repos.push(...page.nodes);
		after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
	} while (after);

	const languages = new Map();

	for (const repo of repos) {
		for (const { size, node } of repo.languages.edges) {
			if (IGNORED_LANGUAGES.has(node.name)) {
				continue;
			}

			const entry = languages.get(node.name) ?? { name: node.name, color: node.color ?? '#8b949e', size: 0 };
			entry.size += size;
			languages.set(node.name, entry);
		}
	}

	// Lines: warm all stats endpoints, then retry the pending ones.
	const lines = { ...(previous?.lines ?? {}) };
	let pending = repos;

	for (let round = 0; round < 6 && pending.length; round++) {
		if (round) {
			await sleep(5000);
		}

		const results = await pool(pending, 8, (r) => repoLines(r.nameWithOwner, viewer.login));
		pending = pending.filter((r, i) => {
			const value = results[i];

			if (value) {
				lines[key(r.id)] = value;
			}

			return !value;
		});
	}

	if (pending.length) {
		console.warn(`Line stats still computing for ${pending.length} repositories, cached values used`);
	}

	const known = new Set(repos.map((r) => key(r.id)));

	for (const id of Object.keys(lines)) {
		if (!known.has(id)) {
			delete lines[id];
		}
	}

	const totals = Object.values(lines).reduce(
		(s, v) => ({ added: s.added + v.added, removed: s.removed + v.removed }),
		{ added: 0, removed: 0 },
	);

	return {
		login: viewer.login,
		updated: new Date().toISOString(),
		commits: cc.totalCommitContributions + cc.restrictedContributionsCount,
		repositories: totalCount,
		releases: repos.reduce((s, r) => s + r.releases.totalCount, 0),
		added: totals.added,
		removed: totals.removed,
		activeDays: days.filter((d) => d.count > 0).length,
		totalDays: days.length,
		peak: Math.max(0, ...days.map((d) => d.count)),
		languages: [...languages.values()].sort((a, b) => b.size - a.size),
		weeks,
		lines,
	};
}

/**
 * Runs `fn` over `items` with limited concurrency, preserving order.
 *
 * @template T, R
 * @param {T[]} items
 * @param {number} size
 * @param {(item: T) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
async function pool(items, size, fn) {
	const out = new Array(items.length);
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

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const THEMES = {
	dark: {
		bgTop: '#1a2030', bgBottom: '#161b22', border: '#2a3242', tile: '#1c2230',
		text: '#e6edf3', muted: '#8b949e', badgeFill: 0.14,
		heat: ['#222a38', '#0e4429', '#006d32', '#26a641', '#39d353'],
	},
	light: {
		bgTop: '#ffffff', bgBottom: '#f6f8fa', border: '#d0d7de', tile: '#ffffff',
		text: '#1f2328', muted: '#656d76', badgeFill: 0.1,
		heat: ['#ebedf0', '#9be9a8', '#40c463', '#30a14e', '#216e39'],
	},
};

const ACCENTS = {
	violet: '#7c5cff', cyan: '#06b6d4', gold: '#e0a526', green: '#2ea043',
	pink: '#e85aa3', orange: '#f0883e', php: '#777bb4', joomla: '#5091cd', wp: '#3b8fc4',
};

const W = 880;
const PAD = 24;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** @param {unknown} s */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Thin-space grouped integer: 6118 → "6 118". */
const int = (n) => Math.round(n).toLocaleString('en-US').replace(/,/g, ' ');

/** Compact number: 1 604 211 → "1.6M". */
function compact(n) {
	if (n >= 1e6) {
		return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
	}

	if (n >= 1e3) {
		return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
	}

	return String(n);
}

/**
 * Builds a count → 0..4 mapper from quartiles of non-empty days, so a few
 * huge days do not flatten the rest of the calendar into the darkest shade.
 *
 * @param {number[]} counts
 * @returns {(count: number) => number}
 */
function heatLevels(counts) {
	const sorted = counts.filter((c) => c > 0).sort((x, y) => x - y);
	const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
	const [q1, q2, q3] = [q(0.25), q(0.5), q(0.75)];

	return (count) => (count <= 0 ? 0 : count <= q1 ? 1 : count <= q2 ? 2 : count <= q3 ? 3 : 4);
}

/** Rough text width for the system sans stack. */
const textWidth = (s, size) => [...s].length * size * 0.56;

/**
 * @param {Stats} s
 * @param {keyof typeof THEMES} name
 * @returns {string}
 */
function render(s, name) {
	const t = THEMES[name];
	const years = new Date().getUTCFullYear() - PROFILE.since;
	const o = [];
	const a = (x) => o.push(x);

	// Layout
	const tileH = 96;
	const tileGap = 16;
	const tileW = (W - PAD * 2 - tileGap * 2) / 3;
	const tilesY = 166;
	const langY = tilesY + tileH * 2 + 14 + 44;
	const heatY = langY + 82;
	const weeks = s.weeks.slice(-53);
	const level = heatLevels(weeks.flat().map((d) => d.count));
	const gap = 3;
	const cell = (W - PAD * 2 - (weeks.length - 1) * gap) / weeks.length;
	const gridY = heatY + 16;
	const monthsY = gridY + 7 * (cell + gap) + 18;
	const footY = monthsY + 30;
	const H = footY + 52;

	a(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Helvetica,Arial,sans-serif" role="img" aria-label="${esc(PROFILE.title)} — GitHub statistics">`);
	a(`<defs>
<linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${ACCENTS.violet}"/><stop offset="1" stop-color="${ACCENTS.cyan}"/></linearGradient>
<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${t.bgTop}"/><stop offset="1" stop-color="${t.bgBottom}"/></linearGradient>
<clipPath id="lc"><rect x="${PAD}" y="${langY + 14}" width="${W - PAD * 2}" height="12" rx="6"/></clipPath>
<style>
.t{fill:${t.text}}.m{fill:${t.muted}}.n{fill:${t.text};font-weight:700}
.a{animation:f .6s ease-out both}
@keyframes f{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.a{animation:none}}
</style></defs>`);
	a(`<rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="18" fill="url(#bg)" stroke="${t.border}"/>`);

	// Header
	a('<g class="a">');
	a(`<circle cx="80" cy="82" r="44" fill="none" stroke="url(#g)" stroke-width="3"/><circle cx="80" cy="82" r="38" fill="${t.tile}" stroke="${t.border}"/>`);
	a('<text x="80" y="93" text-anchor="middle" font-size="30" font-weight="800" fill="url(#g)">FS</text>');
	a(`<text x="144" y="72" font-size="30" font-weight="800" class="t">${esc(PROFILE.title)}</text>`);
	a(`<text x="144" y="100" font-size="15" class="m">${esc(PROFILE.subtitle)}</text>`);

	let bx = 144;

	for (const [label, color] of PROFILE.badges) {
		const c = ACCENTS[color];
		const w = Math.round(textWidth(label, 12.5) + 26);
		a(`<rect x="${bx}" y="116" width="${w}" height="26" rx="13" fill="${c}" fill-opacity="${t.badgeFill}" stroke="${c}" stroke-opacity=".55"/>`);
		a(`<text x="${bx + w / 2}" y="133.5" text-anchor="middle" font-size="12.5" font-weight="600" fill="${c}">${esc(label)}</text>`);
		bx += w + 8;
	}

	a('</g>');

	// Tiles
	const pct = s.totalDays ? Math.round((s.activeDays / s.totalDays) * 100) : 0;
	const tiles = [
		[int(s.commits), 'Commits', 'last 12 months', ACCENTS.gold],
		[int(s.repositories), 'Repositories', 'all private', ACCENTS.violet],
		[int(s.releases), 'Releases', 'shipped builds', ACCENTS.cyan],
		[compact(s.added), 'Lines added', `${compact(s.removed)} removed`, ACCENTS.green],
		[`${years} yrs`, 'In business', `since ${PROFILE.since}`, ACCENTS.pink],
		[`${s.activeDays}`, 'Active days', `${pct}% of the year`, ACCENTS.orange],
	];

	tiles.forEach(([value, label, sub, color], i) => {
		const x = PAD + (i % 3) * (tileW + tileGap);
		const y = tilesY + Math.floor(i / 3) * (tileH + 14);
		a(`<g class="a" style="animation-delay:${(0.15 + i * 0.08).toFixed(2)}s">`);
		a(`<rect x="${x}" y="${y}" width="${tileW}" height="${tileH}" rx="12" fill="${t.tile}" stroke="${t.border}"/>`);
		a(`<rect x="${x + 18}" y="${y + 22}" width="4" height="52" rx="2" fill="${color}"/>`);
		a(`<text x="${x + 36}" y="${y + 50}" font-size="30" class="n">${esc(value)}</text>`);
		a(`<text x="${x + 36}" y="${y + 72}" font-size="13" font-weight="600" class="t">${esc(label)}</text>`);
		a(`<text x="${x + tileW - 16}" y="${y + 72}" font-size="11.5" text-anchor="end" class="m">${esc(sub)}</text>`);
		a('</g>');
	});

	// Languages: top 4, the rest folded into "Other"
	const total = s.languages.reduce((sum, l) => sum + l.size, 0) || 1;
	const top = s.languages.slice(0, 4).map((l) => ({ ...l, p: (l.size / total) * 100 }));
	const rest = 100 - top.reduce((sum, l) => sum + l.p, 0);

	if (rest >= 0.05) {
		top.push({ name: 'Other', color: t.muted, p: rest, size: 0 });
	}

	a('<g class="a" style="animation-delay:.7s">');
	a(`<text x="${PAD}" y="${langY}" font-size="15" font-weight="700" class="t">Languages</text>`);
	a('<g clip-path="url(#lc)">');

	let lx = PAD;

	for (const l of top) {
		const w = Math.max(((W - PAD * 2) * l.p) / 100, 2);
		a(`<rect x="${lx.toFixed(1)}" y="${langY + 14}" width="${(w + 0.5).toFixed(1)}" height="12" fill="${l.color}"/>`);
		lx += w;
	}

	a('</g>');
	lx = PAD;

	for (const l of top) {
		const value = `${l.p.toFixed(1)}%`;
		a(`<circle cx="${lx + 5}" cy="${langY + 46}" r="5" fill="${l.color}"/>`);
		a(`<text x="${lx + 16}" y="${langY + 50.5}" font-size="13" class="t">${esc(l.name)} <tspan class="m">${value}</tspan></text>`);
		lx += textWidth(`${l.name} ${value}`, 13) + 44;
	}

	a('</g>');

	// Contribution heatmap
	const avg = s.totalDays ? s.commits / s.totalDays : 0;
	a('<g class="a" style="animation-delay:.85s">');
	a(`<text x="${PAD}" y="${heatY}" font-size="15" font-weight="700" class="t">Contributions</text>`);
	a(`<text x="${W - PAD}" y="${heatY}" font-size="12.5" text-anchor="end" class="m">avg ${avg.toFixed(1)} commits/day · peak ${int(s.peak)} contributions</text>`);

	const monthOf = (week) => new Date(`${week.at(-1).date}T00:00:00Z`).getUTCMonth();
	let lastLabelX = -Infinity;

	weeks.forEach((week, wi) => {
		const x = PAD + wi * (cell + gap);

		for (const day of week) {
			const dow = new Date(`${day.date}T00:00:00Z`).getUTCDay();
			a(`<rect x="${x.toFixed(1)}" y="${(gridY + dow * (cell + gap)).toFixed(1)}" width="${cell.toFixed(2)}" height="${cell.toFixed(2)}" rx="3" fill="${t.heat[level(day.count)]}"/>`);
		}

		const month = monthOf(week);

		// Label the first week of each month, skipping labels that would collide.
		if (wi > 0 && month !== monthOf(weeks[wi - 1]) && x - lastLabelX > 36 && x < W - PAD - 24) {
			a(`<text x="${x.toFixed(1)}" y="${monthsY}" font-size="11" class="m">${MONTHS[month]}</text>`);
			lastLabelX = x;
		}
	});

	a('</g>');

	// Footer
	a(`<line x1="${PAD}" x2="${W - PAD}" y1="${footY}" y2="${footY}" stroke="${t.border}"/>`);
	a(`<text x="${PAD}" y="${footY + 30}" font-size="13" class="m">All source is private · aggregated stats only · updated ${esc(s.updated.slice(0, 10))}</text>`);
	a(`<text x="${W - PAD}" y="${footY + 30}" font-size="13" font-weight="700" text-anchor="end" fill="url(#g)">${esc(PROFILE.site)} →</text>`);
	a('</svg>');

	return o.join('\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const previous = await readFile(STATS_FILE, 'utf8').then(JSON.parse).catch(() => null);
const stats = process.argv.includes('--render-only') ? previous : await collect(previous);

if (!stats) {
	throw new Error('No stats available to render');
}

await mkdir(resolve(ROOT, 'assets'), { recursive: true });
await mkdir(dirname(STATS_FILE), { recursive: true });
await writeFile(STATS_FILE, `${JSON.stringify(stats, null, '\t')}\n`);

for (const theme of /** @type {const} */ (['dark', 'light'])) {
	await writeFile(resolve(ROOT, `assets/card-${theme}.svg`), render(stats, theme));
}

console.log(`Rendered: ${stats.commits} commits, ${stats.repositories} repos, ${stats.releases} releases, ${stats.languages.length} languages`);
