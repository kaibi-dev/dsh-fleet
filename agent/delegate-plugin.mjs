/**
 * dsh-fleet-delegate — optional DSH Cordis plugin that exposes DSH Fleet's
 * Orchestrator V2 tools directly inside DSH sessions (delegate_task across
 * machines and harnesses like Antigravity, Codex, Claude Code, Cursor, or
 * remote DSH hosts, with automatic parent wake-up and lineage tracking).
 *
 * Config: row config, else $DSH_HOME/fleet-delegate.json (0600):
 *   { "hubUrl": "http://127.0.0.1:8460", "token": "<mcp-operate-or-admin-token>", "machineId": "m_..." }
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'dsh-fleet-delegate'
export const inject = ['tools']

const dshHome = () => process.env.DSH_HOME || join(homedir(), '.dsh')

function readConfig(rowCfg = {}) {
	let fileCfg = {}
	try { fileCfg = JSON.parse(readFileSync(join(dshHome(), 'fleet-delegate.json'), 'utf8')) } catch {}
	let agentCfg = {}
	try { agentCfg = JSON.parse(readFileSync(join(dshHome(), 'fleet-agent.json'), 'utf8')) } catch {}
	const merged = { ...fileCfg, ...Object.fromEntries(Object.entries(rowCfg || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')) }
	let hubUrl = merged.hubUrl || (agentCfg.hubUrl ? String(agentCfg.hubUrl).replace(/^ws(s?):/i, 'http$1:') : 'http://127.0.0.1:8460')
	hubUrl = String(hubUrl).replace(/\/+$/, '')
	let token = merged.token || ''
	if (!token) {
		try { token = readFileSync(join(homedir(), '.dsh-fleet', 'admin.token'), 'utf8').trim() } catch {}
	}
	const machineId = merged.machineId || agentCfg.machineId || ''
	return { hubUrl, token, machineId }
}

async function callMcp(cfg, toolName, args) {
	if (!cfg.token) throw new Error('dsh-fleet-delegate: missing hub token in $DSH_HOME/fleet-delegate.json')
	const res = await fetch(cfg.hubUrl + '/mcp', {
		method: 'POST',
		headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.token },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args || {} } }),
	})
	const j = await res.json()
	if (j.error) throw new Error(j.error.message || 'MCP error')
	const text = j.result?.content?.[0]?.text ?? JSON.stringify(j.result ?? {})
	if (j.result?.isError) throw new Error(text)
	try { return JSON.parse(text) } catch { return { text } }
}

export function apply(ctx, config = {}) {
	const cfg = () => readConfig(config)

	const regs = [
		ctx.tools.register(defineTool({
			name: 'fleet_list_providers',
			description: 'List available multi-harness providers and plans (Antigravity, Codex, Claude Code, Cursor, ACP) across machines with login, models, and quota state.',
			parameters: {
				machineId: { type: 'string', description: 'Optional machineId to filter by.' },
			},
			async execute(args) { return await callMcp(cfg(), 'list_providers', args) },
		})),
		ctx.tools.register(defineTool({
			name: 'fleet_delegate_task',
			description: 'Delegate a task from this DSH session to another harness/plan (antigravity, codex, claude, cursor, acp, or pool like antigravity:any) or to DSH on another machine (e.g. MacBook, workstation). Optionally creates a fresh git worktree and wakes this session automatically when finished.',
			parameters: {
				targetMachine: { type: 'string', required: true, description: 'Target machine id (from fleet_overview / fleet_list_providers).' },
				driver: { type: 'string', description: 'dsh | antigravity | codex | claude | cursor | acp (default dsh).' },
				instanceId: { type: 'string', description: 'Specific provider instance id or plan pool like antigravity:any / codex:any.' },
				cwd: { type: 'string', required: true, description: 'Working directory on the target machine.' },
				prompt: { type: 'string', required: true, description: 'Complete self-contained task prompt for the delegated agent.' },
				model: { type: 'string', description: 'Optional model override for the target harness.' },
				permission: { type: 'string', description: 'Optional permission mode (read-only, auto, workspace-write, full-access).' },
				worktreeBranch: { type: 'string', description: 'Optional new git branch name to create a fresh worktree before running.' },
				worktreeBase: { type: 'string', description: 'Optional base branch for worktreeBranch.' },
				wakeParent: { type: 'boolean', description: 'Automatically wake this parent session with the result when finished (default true).' },
			},
			async execute(args, exec) {
				const c = cfg()
				const parentSession = exec?.agent?.session?.id || ''
				return await callMcp(c, 'delegate_task', { ...args, parentMachine: c.machineId, parentSession })
			},
		})),
		ctx.tools.register(defineTool({
			name: 'fleet_list_delegations',
			description: 'List recent cross-harness and cross-machine delegations with status and result summaries.',
			parameters: { limit: { type: 'number', description: 'Max entries (default 20).' } },
			async execute(args) { return await callMcp(cfg(), 'list_delegations', args) },
		})),
		ctx.tools.register(defineTool({
			name: 'fleet_cancel_delegation',
			description: 'Cancel a running delegated task by delegation id.',
			parameters: { id: { type: 'string', required: true, description: 'Delegation id (del_...).' } },
			async execute(args) { return await callMcp(cfg(), 'cancel_delegation', args) },
		})),
		ctx.tools.register(defineTool({
			name: 'fleet_poll_events',
			description: 'Poll monotonic Fleet milestone events (session finishes, delegation completions, harness limits, approvals) since a sequence number.',
			parameters: {
				since: { type: 'number', description: 'Last seen event sequence number (default 0).' },
				limit: { type: 'number', description: 'Max events to return (default 50).' },
			},
			async execute(args) { return await callMcp(cfg(), 'poll_events', args) },
		})),
	]
	ctx.effect(() => () => { for (const r of regs) try { typeof r === 'function' ? r() : r?.dispose?.() } catch {} })
}
