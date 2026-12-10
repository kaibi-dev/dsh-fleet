// Hash router: #/..., parsed into { name, params }.
import { useEffect, useState } from './html.js'

export function parseRoute(hash) {
	const path = String(hash || '').replace(/^#/, '').replace(/^\/+/, '')
	const p = path.split('/').filter(Boolean).map((x) => { try { return decodeURIComponent(x) } catch { return x } })
	if (!p.length) return { name: 'overview', params: {} }
	if (p[0] === 'inbox') return { name: 'inbox', params: {} }
	if (p[0] === 'usage') return { name: 'usage', params: {} }
	if (p[0] === 'automations') return { name: 'schedules', params: {} }
	if (p[0] === 'spotify') return { name: 'spotify', params: { sub: p[1] } }
	if (p[0] === 'youtube') {
		if (p[1] === 'shorts') return { name: 'youtube', params: { mode: 'shorts', videoId: p[2] || null } }
		if (p[1] === 'watch' && p[2]) return { name: 'youtube', params: { mode: 'watch', videoId: p[2] } }
		if (p[1] === 'connected') return { name: 'youtube', params: { mode: 'connected' } }
		return { name: 'youtube', params: { mode: 'videos' } }
	}
	if (p[0] === 'x' || p[0] === 'twitter') {
		if (p[1] === 'status' && p[2]) return { name: 'twitter', params: { mode: 'status', target: p[2] } }
		if (p[1] === 'u' && p[2]) return { name: 'twitter', params: { mode: 'user', target: p[2] } }
		return { name: 'twitter', params: { mode: 'feed' } }
	}
	if (p[0] === 'grok') return { name: 'grok', params: p[1] ? { agentId: p[1] } : {} }
	if (p[0] === 'repos') return p[1] ? { name: 'repo', params: { repoKey: p.slice(1).join('/') } } : { name: 'repos', params: {} }
	if (p[0] === 'prs') return { name: 'prs', params: {} }
	if (p[0] === 'clickup') return { name: 'clickup', params: {} }
	if (p[0] === 'settings') return { name: 'settings', params: { tab: p[1] || 'machines' } }
	if (p[0] === 'cursor' && p[1] === 'cloud') return p[2] ? { name: 'cloud-agent', params: { agentId: p[2] } } : { name: 'cloud', params: {} }
	if (p[0] === 'm' && p[1]) {
		const machineId = p[1]
		if (p[2] === 's' && p[3] && p[4] === 'sub' && p[5]) return { name: 'session', params: { machineId, sessionId: p[5], parentSessionId: p[3], mode: p[6] || undefined } }
		if (p[2] === 's' && p[3]) return { name: 'session', params: { machineId, sessionId: p[3] } }
		if (p[2] === 'terminal') return { name: 'terminal', params: { machineId, cwd: p[3] ? p.slice(3).join('/') : undefined } }
		if (p[2] === 'cursor' && p[3] === 'run' && p[4]) return { name: 'cursor-run', params: { machineId, runId: p[4] } }
		if (p[2] === 'h' && p[3] && p[4]) return { name: 'harness-thread', params: { machineId, instanceId: p[3], threadId: p[4] } }
		if (p[2] === 'cursor' && p[3]) return { name: 'cursor-chat', params: { machineId, chatId: p[3] } }
		return { name: 'machine', params: { machineId } }
	}
	return { name: 'notfound', params: { path } }
}

const e = encodeURIComponent
export const href = {
	overview: () => '#/',
	inbox: () => '#/inbox',
	usage: () => '#/usage',
	schedules: () => '#/automations',
	spotify: () => '#/spotify',
	youtube: () => '#/youtube',
	youtubeWatch: (id) => '#/youtube/watch/' + e(id),
	youtubeShorts: (id) => id ? '#/youtube/shorts/' + e(id) : '#/youtube/shorts',
	twitter: () => '#/x',
	twitterStatus: (id) => '#/x/status/' + e(id),
	twitterUser: (handle) => '#/x/u/' + e(handle),
	grok: () => '#/grok',
	grokChat: (id) => '#/grok/' + e(id),
	repos: () => '#/repos',
	repo: (key) => '#/repos/' + String(key).split('/').map(e).join('/'),
	prs: () => '#/prs',
	clickup: () => '#/clickup',
	settings: (tab) => '#/settings' + (tab ? '/' + tab : ''),
	machine: (m) => '#/m/' + e(m),
	session: (m, s) => '#/m/' + e(m) + '/s/' + e(s),
	subagent: (m, parent, child, mode) => '#/m/' + e(m) + '/s/' + e(parent) + '/sub/' + e(child) + (mode ? '/' + e(mode) : ''),
	terminal: (m) => '#/m/' + e(m) + '/terminal',
	harnessThread: (m, inst, tid) => '#/m/' + e(m) + '/h/' + e(inst) + '/' + e(tid),
	cursorChat: (m, c) => '#/m/' + e(m) + '/cursor/' + e(c),
	cursorRun: (m, r) => '#/m/' + e(m) + '/cursor/run/' + e(r),
	cloud: () => '#/cursor/cloud',
	cloudAgent: (id) => '#/cursor/cloud/' + e(id),
}

export const navigate = (h) => { if (location.hash !== h) location.hash = h }

export function useRoute() {
	const [route, setRoute] = useState(() => parseRoute(location.hash))
	useEffect(() => {
		const on = () => setRoute(parseRoute(location.hash))
		addEventListener('hashchange', on)
		return () => removeEventListener('hashchange', on)
	}, [])
	return route
}