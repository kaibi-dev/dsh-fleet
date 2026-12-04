// ClickUp: REST actions. The view model (and reference extraction) lives in clickup-model.js.
import { get, post, del } from './api.js'
export * from './clickup-model.js'

export const getClickup = () => get('/api/v1/clickup')
export const linkClickup = (token, prefixes) => post('/api/v1/clickup/account', { token, prefixes })
export const saveClickup = (body) => post('/api/v1/clickup/config', body)
export const unlinkClickup = () => del('/api/v1/clickup/account')
export const refreshClickup = () => post('/api/v1/clickup/refresh', {})
