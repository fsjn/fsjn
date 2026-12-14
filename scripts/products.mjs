/**
 * Flart Studio product catalogue for the profile grid.
 *
 * Icons are line drawings on a 48×48 grid, matching the thin outline style
 * used on flart.studio. Each `icon` is SVG markup without the root element;
 * it is stroked with the current theme colour and never filled unless the
 * element sets `fill` itself.
 */

/**
 * @typedef {object} Product
 * @property {string} slug  File name of the rendered tile
 * @property {string} name  Display name
 * @property {string} url   Product page
 * @property {string} icon  Inner SVG markup (48×48)
 */

const SITE = 'https://flart.studio';

/** Small filled dot helper. */
const dot = (x, y, r = 1.1) => `<circle cx="${x}" cy="${y}" r="${r}" fill="currentColor" stroke="none"/>`;

/** @type {readonly Product[]} */
export const PRODUCTS = Object.freeze([
	{
		slug: 'teaser-card',
		name: 'Teaser Card',
		icon: '<path d="M10 16v-6h6M32 10h6v6M38 32v6h-6M16 38h-6v-6"/>',
	},
	{
		slug: 'circle-progress',
		name: 'Circle Progress',
		icon: '<path d="M24 8a16 16 0 1 1-14.8 9.9" /><path d="M11.6 13.7l1.6-1.6M15.6 10.4l1.9-1.1" />'
			+ `<path d="M19.5 28.5l9-9"/>${dot(20, 20.5)}${dot(28, 27.5)}`,
	},
	{
		slug: 'counter-pro',
		name: 'Counter Pro',
		icon: '<circle cx="24" cy="24" r="16"/>'
			+ '<text x="24" y="28.6" text-anchor="middle" font-family="Work Sans,Helvetica,Arial,sans-serif" font-size="13" fill="currentColor" stroke="none">36</text>',
	},
	{
		slug: 'palette',
		name: 'Palette',
		icon: '<path d="M24 8C15 8 8 15 8 24s7 16 15 16c2 0 3-1.4 3-3 0-1.9-1.6-2.6-1.6-4.6 0-1.8 1.4-3.4 3.4-3.4H32c4.4 0 8-3.6 8-8C40 13.8 33 8 24 8z"/>'
			+ dot(15.5, 22) + dot(19.5, 15.5) + dot(27, 13.5) + dot(33, 18.5),
	},
	{
		slug: 'animator',
		name: 'Animator',
		icon: '<circle cx="19" cy="29" r="8.5"/><circle cx="24" cy="24" r="8.5"/><circle cx="29" cy="19" r="8.5"/>',
	},
	{
		slug: 'changelog',
		name: 'Changelog',
		icon: '<rect x="9" y="10" width="30" height="28"/><path d="M14 17h6M14 24h6M14 31h6M25 25l3 3 6-7"/>',
	},
	{
		slug: 'switcher-pro',
		name: 'Switcher Pro',
		icon: '<path d="M8 14h11l3 4h18v21H8z"/><path d="M24 11h4M31 11h9"/>',
	},
	{
		slug: 'table-9-pro',
		name: 'Table 9 Pro',
		icon: '<rect x="8" y="12" width="32" height="24"/><path d="M8 18h32M8 24h32M8 30h32M14.4 12v24M20.8 12v24M27.2 12v24M33.6 12v24"/>',
	},
	{
		slug: 'grid-pro',
		name: 'Grid Pro',
		icon: '<rect x="11" y="11" width="10" height="10"/><rect x="27" y="11" width="10" height="10"/><rect x="11" y="27" width="10" height="10"/><rect x="27" y="27" width="10" height="10"/>',
	},
	{
		slug: 'more-columns',
		name: 'More Columns',
		icon: '<rect x="11" y="10" width="6" height="28"/><rect x="21" y="10" width="6" height="28"/><rect x="31" y="10" width="6" height="28"/>',
	},
	{
		slug: 'load-more',
		name: 'Load More',
		icon: '<path d="M30.5 9.4A16 16 0 1 0 40 24"/>',
	},
	{
		slug: 'row-grid-layouts',
		name: 'Row Grid Layouts',
		icon: '<rect x="9" y="10" width="5" height="28"/><rect x="18" y="10" width="21" height="28"/>',
	},
	{
		slug: 'shape-dividers',
		name: 'Shape Dividers',
		icon: '<path d="M10 18v-6h28v6M8 23h32"/>'
			+ [10, 17, 24, 31, 38].map((x) => dot(x, 30, 0.8) + dot(x, 36, 0.8)).join(''),
	},
	{
		slug: 'toggle',
		name: 'Toggle',
		icon: '<path d="M6 24s7-11 18-11 18 11 18 11-7 11-18 11S6 24 6 24z"/><circle cx="24" cy="24" r="5"/>',
	},
	{
		slug: 'modal',
		name: 'Modal',
		icon: `<rect x="9" y="11" width="30" height="26"/><path d="M9 17h30"/>${dot(35, 14, 0.9)}`,
	},
	{
		slug: 'off-canvas',
		name: 'Off-canvas',
		icon: '<rect x="9" y="11" width="30" height="26"/><path d="M20 11v26M12 15h5M12 18h5M12 21h5"/>',
	},
	{
		slug: 'lazy-video',
		name: 'Lazy Video',
		icon: '<rect x="8" y="12" width="32" height="24"/><path d="M21 19v10l8-5z"/>',
	},
	{
		slug: 'marquee',
		name: 'Marquee',
		icon: '<path d="M17 10H9v28h8M31 10h8v28h-8M36 24H13M18 19l-5 5 5 5"/>',
	},
	{
		slug: 'unfold',
		name: 'Unfold',
		icon: '<path d="M17 15l7-6 7 6M17 33l7 6 7-6"/>',
	},
].map((p) => Object.freeze({ ...p, url: SITE })));
