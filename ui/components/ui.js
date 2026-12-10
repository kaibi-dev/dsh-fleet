// Small presentational primitives shared by every view.
import { html, useState, useEffect, useRef } from '../lib/html.js'
import { renderMarkdown } from '../lib/markdown.js'
import { parseFileHref } from '../lib/paths.js'
import { highlightCodeIn } from '../lib/highlight.js'
import { cx, copyText, machineColor, platformLabel } from '../lib/util.js'
import { toast } from '../lib/store.js'

// Static, author-controlled SVG bodies (lucide-style, 24x24, stroke=currentColor).
const P = (d) => d.split('|').map((x) => '<path d="' + x + '"/>').join('')
const ICONS = {
	menu: P('M4 6h16|M4 12h16|M4 18h16'),
	search: '<circle cx="11" cy="11" r="7"/>' + P('m20 20-3.5-3.5'),
	plus: P('M12 5v14|M5 12h14'),
	x: P('M18 6 6 18|M6 6l12 12'),
	chevR: P('m9 18 6-6-6-6'),
	chevD: P('m6 9 6 6 6-6'),
	inbox: P('M22 12h-6l-2 3h-4l-2-3H2|M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z'),
	server: '<rect x="2" y="3" width="20" height="8" rx="2"/><rect x="2" y="13" width="20" height="8" rx="2"/>' + P('M6 7h.01|M6 17h.01'),
	laptop: P('M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16'),
	monitor: '<rect x="2" y="3" width="20" height="14" rx="2"/>' + P('M8 21h8|M12 17v4'),
	sliders: P('M4 21v-7|M4 10V3|M12 21v-9|M12 8V3|M20 21v-5|M20 12V3|M1 14h6|M9 8h6|M17 16h6'),
	bot: '<rect x="3" y="11" width="18" height="10" rx="2"/><circle cx="12" cy="5" r="2"/>' + P('M12 7v4|M8 16h.01|M16 16h.01'),
	send: P('m22 2-7 20-4-9-9-4Z|M22 2 11 13'),
	stop: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>',
	fork: '<circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/>' + P('M6 3v12|M18 9a9 9 0 0 1-9 9'),
	archive: '<rect x="2" y="3" width="20" height="5" rx="1"/>' + P('M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8|M10 12h4'),
	sun: '<circle cx="12" cy="12" r="4"/>' + P('M12 2v2|M12 20v2|m4.93 4.93 1.41 1.41|m17.66 17.66 1.41 1.41|M2 12h2|M20 12h2|m6.34 17.66-1.41 1.41|m19.07 4.93-1.41 1.41'),
	moon: P('M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z'),
	copy: '<rect x="8" y="8" width="14" height="14" rx="2"/>' + P('M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'),
	check: P('M20 6 9 17l-5-5'),
	refresh: P('M21 12a9 9 0 1 1-3-6.7L21 8|M21 3v5h-5'),
	folder: P('M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z'),
	terminal: P('m4 17 6-6-6-6|M12 19h8'),
	cloud: P('M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z'),
	pointer: P('M4 4l7.07 16.97 2.51-7.39 7.39-2.51L4 4z'),
	external: P('M15 3h6v6|M10 14 21 3|M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6'),
	trash: P('M3 6h18|M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6|M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'),
	pencil: P('M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z'),
	bell: P('M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9|M10.3 21a1.94 1.94 0 0 0 3.4 0'),
	alert: P('M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z|M12 9v4|M12 17h.01'),
	wrench: P('M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z'),
	sparkle: P('M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z'),
	grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/>',
	message: P('M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'),
	lock: '<rect x="3" y="11" width="18" height="11" rx="2"/>' + P('M7 11V7a5 5 0 0 1 10 0v4'),
	key: '<circle cx="7.5" cy="15.5" r="5.5"/>' + P('m21 2-9.6 9.6|m15.5 7.5 3 3L22 7l-3-3'),
	zap: P('M13 2 3 14h9l-1 8 10-12h-9l1-8z'),
	clock: '<circle cx="12" cy="12" r="10"/>' + P('M12 6v6l4 2'),
	back: P('M19 12H5|m12 19-7-7 7-7'),
	more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
	file: P('M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z|M14 2v6h6'),
	image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/>' + P('m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21'),
	shield: P('M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z'),
	help: '<circle cx="12" cy="12" r="10"/>' + P('M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3|M12 17h.01'),
	arrowUp: P('M12 19V5|m5 12 7-7 7 7'),
	wifiOff: P('M2 2l20 20|M8.5 16.5a5 5 0 0 1 7 0|M5 12.86a10 10 0 0 1 5.17-2.69|M19 12.86a10 10 0 0 0-2.01-1.41|M2 8.82a15 15 0 0 1 4.18-2.65|M22 8.82a15 15 0 0 0-11.29-3.76|M12 20h.01'),
	git: '<circle cx="12" cy="12" r="3"/>' + P('M3 12h6|M15 12h6'),
	activity: P('M22 12h-4l-3 9L9 3l-3 9H2'),
	eye: P('M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z') + '<circle cx="12" cy="12" r="3"/>',
	list: P('M8 6h13|M8 12h13|M8 18h13|M3 6h.01|M3 12h.01|M3 18h.01'),
	grip: '<circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/>',
	checkAll: P('M18 6 7 17l-5-5|m22 10-7.5 7.5L13 16'),
	user: '<circle cx="12" cy="8" r="4"/>' + P('M4 21a8 8 0 0 1 16 0'),
	download: P('M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4|m7 10 5 5 5-5|M12 15V3'),
	gitBranch: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="6" r="3"/>' + P('M6 9v6|M18 9a9 9 0 0 1-9 9'),
	steer: P('M5 12h14|m13 6 6 6-6 6'),
	diff: P('M12 3v14|M5 10h14|M5 21h14'),
	database: '<ellipse cx="12" cy="5" rx="9" ry="3"/>' + P('M3 5v14a9 3 0 0 0 18 0V5|M3 12a9 3 0 0 0 18 0'),
	coins: '<circle cx="8" cy="8" r="6"/>' + P('M18.09 10.37A6 6 0 1 1 10.34 18|M7 6h1v4|m16.71 13.88.7.71-2.82 2.82'),
	gauge: P('m12 14 4-4|M3.34 19a10 10 0 1 1 17.32 0'),
	wrap: P('M3 6h18|M3 12h15a3 3 0 1 1 0 6h-4|m16 16-2 2 2 2|M3 18h7'),
	panel: '<rect x="3" y="3" width="18" height="18" rx="2"/>' + P('M15 3v18'),
	pin: P('M12 17v5|M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z'),
	music: P('M9 18V5l12-2v13') + '<circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
	youtube: '<rect x="2" y="5" width="20" height="14" rx="4"/>' + P('M10 9.5 15 12l-5 2.5z'),
	film: '<rect x="5" y="2" width="14" height="20" rx="3"/>' + P('M10 9.5 15 12l-5 2.5z'),
	thumbsUp: P('M7 10v12|M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z'),
	thumbsDown: P('M17 14V2|M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z'),
	xLogo: P('M4 4l16 16|M20 4 4 20'),
	heart: P('M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z'),
	repost: P('m17 2 4 4-4 4|M3 11v-1a4 4 0 0 1 4-4h14|m7 22-4-4 4-4|M21 13v1a4 4 0 0 1-4 4H3'),
	chevUp: P('m18 15-6-6-6 6'),
	circle: '<circle cx="12" cy="12" r="8"/>',
	dot: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3" fill="currentColor"/>',
	play: P('M7 4.5v15a.5.5 0 0 0 .77.42l11.5-7.5a.5.5 0 0 0 0-.84L7.77 4.08A.5.5 0 0 0 7 4.5z'),
	pause: '<rect x="6" y="4.5" width="4" height="15" rx="1"/><rect x="14" y="4.5" width="4" height="15" rx="1"/>',
	skipFwd: P('M5 4.5v15l10-7.5z|M19 5v14'),
	skipBack: P('M19 19.5v-15L9 12z|M5 19V5'),
	shuffle: P('M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22|m18 2 4 4-4 4|M2 6h1.9c1.5 0 2.9.9 3.6 2.2|M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8|m18 14 4 4-4 4'),
	repeat: P('m17 2 4 4-4 4|M3 11v-1a4 4 0 0 1 4-4h14|m7 22-4-4 4-4|M21 13v1a4 4 0 0 1-4 4H3'),
	repeatOne: P('m17 2 4 4-4 4|M3 11v-1a4 4 0 0 1 4-4h14|m7 22-4-4 4-4|M21 13v1a4 4 0 0 1-4 4H3|M11 10h1v4'),
	volume1: P('M11 5 6 9H2v6h4l5 4z|M15.54 8.46a5 5 0 0 1 0 7.07'),
	volume2: P('M11 5 6 9H2v6h4l5 4z|M15.54 8.46a5 5 0 0 1 0 7.07|M19.07 4.93a10 10 0 0 1 0 14.14'),
	volumeX: P('M11 5 6 9H2v6h4l5 4z|m22 9-6 6|m16 9 6 6'),
	speaker: '<rect x="4" y="2" width="16" height="20" rx="2"/><circle cx="12" cy="14" r="4"/>' + P('M12 6h.01'),
	phone: '<rect x="6" y="2" width="12" height="20" rx="2"/>' + P('M12 18h.01'),
	car: P('M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9L18 10l-2.7-3.6A2 2 0 0 0 13.7 6H6.6a2 2 0 0 0-1.8 1.1L3 11v5c0 .6.4 1 1 1h2') + '<circle cx="7" cy="17" r="2"/><circle cx="17" cy="17" r="2"/>' + P('M9 17h6'),
	globe: '<circle cx="12" cy="12" r="10"/>' + P('M2 12h20|M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z'),
	reply: P('M9 17 4 12l5-5|M20 18v-2a4 4 0 0 0-4-4H4'),
	bookmark: P('m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z'),
	upload: P('M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4|m17 8-5-5-5 5|M12 3v12'),
	gitCommit: '<circle cx="12" cy="12" r="3"/>' + P('M12 3v6|M12 15v6'),
	sidechat: P('M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z'),
	template: P('M4 5h16|M4 12h10|M4 19h14'),
	swap: P('m16 3 4 4-4 4|M20 7H4|m8 21-4-4 4-4|M4 17h16'),
	calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/>' + P('M16 2v4|M8 2v4|M3 10h18'),
	kanban: '<rect x="3" y="3" width="5" height="18" rx="1"/><rect x="10" y="3" width="5" height="11" rx="1"/><rect x="17" y="3" width="4" height="15" rx="1"/>',
	providerDsh: '<circle cx="12" cy="12" r="9"/>' + P('M8 14s1.5 2 4 2 4-2 4-2|M9 9h.01|M15 9h.01'),
	providerAntigravity: P('M12 2 19 21 12 16 5 21 12 2z'),
	providerCodex: '<polygon points="12 2 21 7 21 17 12 22 3 17 3 7 12 2"/>' + P('M12 8v8|M8 12h8'),
	providerClaude: P('M12 2v20|M4.93 4.93l14.14 14.14|M2 12h20|M19.07 4.93 4.93 19.07'),
	providerCursor: P('M4 4l7.07 16.97 2.51-7.39 7.39-2.51L4 4z'),
	providerAcp: '<rect x="3" y="3" width="18" height="18" rx="4"/>' + P('M8 12h8|M12 8v8'),
}

export function Icon({ name, size = 16, class: klass, title }) {
	return html`<svg class=${cx('icon', klass)} width=${size} height=${size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden=${title ? undefined : 'true'} role=${title ? 'img' : undefined} dangerouslySetInnerHTML=${{ __html: (title ? '<title>' + title.replace(/[<>&]/g, '') + '</title>' : '') + (ICONS[name] || '') }}></svg>`
}

const PROV_ICONS = { dsh: ['providerDsh', '#4f8ff7', 'DSH'], antigravity: ['providerAntigravity', '#8b5cf6', 'Antigravity'], codex: ['providerCodex', '#10b981', 'Codex'], claude: ['providerClaude', '#f59e0b', 'Claude Code'], cursor: ['providerCursor', '#06b6d4', 'Cursor'], acp: ['providerAcp', '#ec4899', 'ACP'] }
export function ProviderIcon({ driver = 'dsh', size = 13, class: k }) {
	const [ic, color, title] = PROV_ICONS[driver] || PROV_ICONS.acp
	return html`<span class=${cx('picon', 'picon-' + driver, k)} style=${{ color }} title=${title}><${Icon} name=${ic} size=${size} /></span>`
}

export function PlatformIcon({ platform, size = 16 }) {
	const n = platform === 'darwin' ? 'laptop' : platform === 'win32' ? 'monitor' : 'server'
	return html`<span class="plat" title=${platformLabel(platform)}><${Icon} name=${n} size=${size} /></span>`
}

export const Spinner = ({ size = 14, class: k }) => html`<span class=${cx('spinner', k)} style=${{ width: size + 'px', height: size + 'px' }} aria-label="running"></span>`

export const Dot = ({ color, online, pulse, title }) => html`<span class=${cx('dot', online === false && 'off', pulse && 'pulse')} style=${color ? { '--dot': color } : null} title=${title}></span>`

export function MachineDot({ machine, size }) {
	return html`<span class=${cx('mdot', machine && !machine.online && 'off')} style=${{ '--dot': machineColor(machine), ...(size ? { width: size + 'px', height: size + 'px' } : {}) }} title=${machine ? (machine.online ? 'Online' : 'Offline') : ''}></span>`
}

/*
 * Status primitives (one job each; all share the tone-* classes: accent ok warn err info muted):
 *   Badge  counts ("3", "2 waiting"). Round, tabular digits; warn/err render solid.
 *   Tag    a static label beside a title ("subagent", "default", "read-only").
 *   Pill   a status with a leading dot ("running", "online", "failed"). Live statuses pulse.
 *   Chip   a metadata token or small control (machine, cwd, model). Pass href or onClick to make it interactive.
 */
export const Badge = ({ children, tone = 'accent', title, class: k }) => html`<span class=${cx('badge', 'tone-' + tone, k)} title=${title}>${children}</span>`

export const Tag = ({ children, tone = 'muted', icon, title, class: k }) => html`<span class=${cx('tag', 'tone-' + tone, k)} title=${title}>${icon && html`<${Icon} name=${icon} size=${10} />`}${children}</span>`

export function Chip({ children, icon, tone, href: h, onClick, title, mono, size, disabled, class: k, ...rest }) {
	const klass = cx('chip', tone && 'tone-' + tone, mono && 'mono', size === 'sm' && 'sm', k)
	const body = html`${icon && html`<${Icon} name=${icon} size=${size === 'sm' ? 11 : 12} />`}${children}`
	if (h) return html`<a class=${klass} href=${h} title=${title} ...${rest}>${body}</a>`
	if (onClick) return html`<button type="button" class=${klass} onClick=${onClick} title=${title} disabled=${disabled} ...${rest}>${body}</button>`
	return html`<span class=${klass} title=${title} ...${rest}>${body}</span>`
}

const PILL_TONES = { running: 'accent', active: 'accent', dispatched: 'accent', creating: 'accent', online: 'ok', pending: 'warn', waiting: 'warn', idle: 'muted', done: 'ok', finished: 'ok', completed: 'ok', merged: 'ok', open: 'ok', failed: 'err', error: 'err', offline: 'muted', cancelled: 'muted', archived: 'muted', expired: 'muted', closed: 'muted', draft: 'muted' }
const LIVE = new Set(['running', 'active', 'dispatched', 'creating'])
export function Pill({ status, children, tone, title }) {
	const s = String(status || '').toLowerCase()
	return html`<span class=${cx('pill', 'tone-' + (tone || PILL_TONES[s] || 'muted'), LIVE.has(s) && 'live')} title=${title}><span class="pill-dot"></span>${children ?? status}</span>`
}

/** Placeholder while content loads: <Skeleton lines=${3} /> or <Skeleton kind="block" />. */
export function Skeleton({ lines = 1, kind = 'line', class: k }) {
	if (kind !== 'line') return html`<span class=${cx('skeleton', kind, k)} aria-hidden="true"></span>`
	return html`<div class=${k} aria-busy="true">${Array.from({ length: lines }, (_, i) => html`<span key=${i} class="skeleton line"></span>`)}</div>`
}

export function Button({ kind = 'default', size, icon, children, class: k, loading, ...rest }) {
	return html`<button type="button" class=${cx('btn', 'btn-' + kind, size && 'btn-' + size, !children && 'btn-icon', k)} disabled=${rest.disabled || loading} ...${rest}>
		${loading ? html`<${Spinner} size=${12} />` : icon && html`<${Icon} name=${icon} size=${size === 'sm' ? 14 : 16} />`}
		${children && html`<span>${children}</span>`}
	</button>`
}

/** Button that runs an async action, showing a spinner while pending. */
export function AsyncButton({ onClick, ...rest }) {
	const [busy, setBusy] = useState(false)
	const alive = useRef(true)
	useEffect(() => () => { alive.current = false }, [])
	return html`<${Button} ...${rest} loading=${busy || rest.loading} onClick=${async (e) => {
		if (busy) return
		setBusy(true)
		try { await onClick(e) } catch (err) { if (err && err.name !== 'ApiError') console.error(err) } finally { if (alive.current) setBusy(false) }
	}} />`
}

export function Markdown({ text, class: k, streaming, onOpenFile }) {
	const ref = useRef(null)
	const out = renderMarkdown(text)
	// highlight fenced code once the text settles (not on every streamed token)
	useEffect(() => { if (streaming || !ref.current) return; const t = setTimeout(() => highlightCodeIn(ref.current), 60); return () => clearTimeout(t) }, [out, streaming])
	const activate = (el, e) => {
		const a = el && el.closest && el.closest('a[data-fleet-file]')
		if (!a || !onOpenFile) return
		e.preventDefault()
		const raw = a.getAttribute('data-fleet-file')
		const parsed = parseFileHref(raw)
		if (!parsed) return
		if (parsed.line == null && !parsed.anchor && !parsed.isDir) {
			const m = /[^\s:]+:(\d+)(?:[-–](\d+))?$/.exec((a.textContent || '').trim())
			if (m) { parsed.line = +m[1]; if (m[2] && +m[2] > parsed.line) parsed.endLine = +m[2] }
		}
		onOpenFile(parsed)
	}
	const onClick = (e) => activate(e.target, e)
	const onKeyDown = (e) => { if (e.key === 'Enter' || e.key === ' ') activate(e.target, e) }
	return html`<div ref=${ref} class=${cx('md', k)} onClick=${onOpenFile ? onClick : undefined} onKeyDown=${onOpenFile ? onKeyDown : undefined} dangerouslySetInnerHTML=${{ __html: out }}></div>`
}

export function CopyButton({ text, label, size = 'sm', kind = 'ghost' }) {
	const [ok, setOk] = useState(false)
	return html`<${Button} kind=${kind} size=${size} icon=${ok ? 'check' : 'copy'} title="Copy" onClick=${async (e) => {
		e.stopPropagation()
		if (await copyText(typeof text === 'function' ? text() : text)) { setOk(true); setTimeout(() => setOk(false), 1400) } else toast('Copy failed', 'error')
	}}>${label}</${Button}>`
}

export function CodeBlock({ code, label, wrap }) {
	return html`<div class="codeblock">
		${label && html`<div class="codeblock-h"><span>${label}</span><${CopyButton} text=${code} /></div>`}
		<pre class=${cx(wrap && 'wrap')}><code>${code}</code></pre>
		${!label && html`<div class="codeblock-copy"><${CopyButton} text=${code} /></div>`}
	</div>`
}

export function Empty({ icon = 'sparkle', title, children, action }) {
	return html`<div class="empty">
		<div class="empty-icon"><${Icon} name=${icon} size=${22} /></div>
		<div class="empty-title">${title}</div>
		${children && html`<div class="empty-body">${children}</div>`}
		${action && html`<div class="empty-action">${action}</div>`}
	</div>`
}

export const Loading = ({ label = 'Loading…' }) => html`<div class="loading"><${Spinner} /> <span>${label}</span></div>`

export function ErrorBox({ error, onRetry }) {
	if (!error) return null
	return html`<div class="errorbox"><${Icon} name="alert" /><span>${typeof error === 'string' ? error : error.message || String(error)}</span>${onRetry && html`<${Button} size="sm" kind="ghost" icon="refresh" onClick=${onRetry}>Retry</${Button}>`}</div>`
}

export function Field({ label, hint, children, class: k }) {
	return html`<label class=${cx('field', k)}><span class="field-label">${label}</span>${children}${hint && html`<span class="field-hint">${hint}</span>`}</label>`
}

export function Toggle({ checked, onChange, label, disabled, title }) {
	return html`<label class=${cx('toggle', disabled && 'disabled')} title=${title}>
		<input type="checkbox" checked=${!!checked} disabled=${disabled} onChange=${(e) => onChange(e.currentTarget.checked)} />
		<span class="toggle-track"><span class="toggle-thumb"></span></span>
		${label && html`<span class="toggle-label">${label}</span>`}
	</label>`
}

export function Collapsible({ summary, children, open: initial = false, class: k }) {
	const [open, setOpen] = useState(initial)
	return html`<div class=${cx('collapsible', open && 'open', k)}>
		<button type="button" class="collapsible-h" onClick=${() => setOpen(!open)} aria-expanded=${open}>
			<${Icon} name="chevR" size=${14} class="chev" />${summary}
		</button>
		${open && html`<div class="collapsible-b">${typeof children === 'function' ? children() : children}</div>`}
	</div>`
}

export function Section({ title, actions, children, class: k, count }) {
	return html`<section class=${cx('section', k)}>
		<div class="section-h"><h2>${title}${count != null && html`<${Badge} tone="muted">${count}</${Badge}>`}</h2>${actions && html`<div class="section-actions">${actions}</div>`}</div>
		${children}
	</section>`
}

/** Re-render periodically so relative times stay fresh. */
export function useNow(ms = 30000) {
	const [now, setNow] = useState(Date.now())
	useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t) }, [ms])
	return now
}

export function Kbd({ children }) { return html`<kbd>${children}</kbd>` }