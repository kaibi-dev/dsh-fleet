// ClickUp: REST actions. The view models live in clickup-model.js and clickup-board.js.
import { get, post, patchReq, del } from './api.js'
import { enc } from './util.js'
export * from './clickup-model.js'
export * from './clickup-board.js'

export const getClickup = () => get('/api/v1/clickup')
export const linkClickup = (token, prefixes) => post('/api/v1/clickup/account', { token, prefixes })
export const saveClickup = (body) => post('/api/v1/clickup/config', body)
export const unlinkClickup = () => del('/api/v1/clickup/account')
export const refreshClickup = () => post('/api/v1/clickup/refresh', {})

export const getClickupHierarchy = (refresh = false) =>
	get('/api/v1/clickup/hierarchy' + (refresh ? '?refresh=1' : ''))

export function getClickupTasks(params = {}) {
	const qs = new URLSearchParams()
	if (params.listId) qs.set('listId', params.listId)
	if (params.folderId) qs.set('folderId', params.folderId)
	if (params.spaceId) qs.set('spaceId', params.spaceId)
	if (params.assignee) qs.set('assignee', String(params.assignee))
	if (params.includeClosed) qs.set('includeClosed', '1')
	if (params.subtasks === false) qs.set('subtasks', '0')
	if (params.page) qs.set('page', String(params.page))
	const s = qs.toString()
	return get('/api/v1/clickup/tasks' + (s ? '?' + s : ''))
}

export const getClickupTask = (taskId) => get('/api/v1/clickup/tasks/' + enc(taskId))
export const updateClickupTaskStatus = (taskId, status) => patchReq('/api/v1/clickup/tasks/' + enc(taskId), { status })
