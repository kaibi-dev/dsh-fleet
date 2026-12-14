// Run: node ui/lib/images.test.mjs
import assert from 'node:assert/strict'
import { imageTypeOf, filesFromTransfer, transferHasFiles, admitImages, imageRefsOf, attachmentRefOf, thumbBox, MAX_IMAGES } from './images.js'
import { contentParts, buildItems, emptyTranscript, addEvents } from './transcript.js'

let passed = 0
function test(name, fn) { try { fn(); passed++; console.log('ok  -', name) } catch (e) { console.error('FAIL -', name); throw e } }
const file = (name, type, size = 10, lastModified = 1) => ({ name, type, size, lastModified })

test('imageTypeOf: declared types, jpg alias, extension fallback for empty types (Safari/Firefox)', () => {
	assert.equal(imageTypeOf(file('a.png', 'image/png')), 'image/png')
	assert.equal(imageTypeOf(file('a', 'image/jpg')), 'image/jpeg')
	assert.equal(imageTypeOf(file('shot.PNG', '')), 'image/png')
	assert.equal(imageTypeOf(file('x.jpeg', 'application/octet-stream')), 'image/jpeg')
	assert.equal(imageTypeOf(file('x.heic', 'image/heic')), null)
	assert.equal(imageTypeOf(file('x.txt', 'text/plain')), null)
	assert.equal(imageTypeOf(file('noext', '')), null)
})

test('filesFromTransfer: items first, files as fallback, de-duplicated', () => {
	const a = file('a.png', 'image/png')
	const both = { items: [{ kind: 'file', getAsFile: () => a }, { kind: 'string', getAsFile: () => null }], files: [a] }
	assert.deepEqual(filesFromTransfer(both), [a])
	assert.deepEqual(filesFromTransfer({ items: [], files: [a] }), [a], 'Safari: only .files')
	assert.deepEqual(filesFromTransfer({ items: [{ kind: 'file', getAsFile: () => a }] }), [a], 'only .items')
	assert.deepEqual(filesFromTransfer(null), [])
	assert.equal(transferHasFiles({ types: ['text/plain', 'Files'] }), true)
	assert.equal(transferHasFiles({ types: ['text/plain'], items: [{ kind: 'string' }] }), false)
})

test('admitImages: type, per-image size, count and total limits', () => {
	const ok = file('a.png', 'image/png', 100)
	const r1 = admitImages([ok, file('b.txt', 'text/plain'), file('big.png', 'image/png', 50)], [], { maxImageBytes: 40 })
	assert.deepEqual(r1.accept.map((f) => f.name), [])
	assert.equal(r1.errors.length, 3)
	const r2 = admitImages([ok, ok, ok], [{ size: 1 }], { maxImages: 2 })
	assert.equal(r2.accept.length, 1)
	assert.match(r2.errors[0], /At most 2 images/)
	const r3 = admitImages([ok, ok], [], { maxTotalBytes: 150 })
	assert.equal(r3.accept.length, 1)
	assert.match(r3.errors[0], /in total/)
	assert.equal(admitImages(Array.from({ length: 25 }, () => file('p.png', 'image/png')), []).accept.length, MAX_IMAGES)
})

test('imageRefsOf / contentParts: durable references become images, not placeholders', () => {
	const content = [
		{ type: 'image', attachment: { attachmentId: 'sha256:abc', mediaType: 'image/webp', width: 1589, height: 491, bytes: 56072, name: 'image.png' } },
		{ type: 'text', text: 'look at this' },
		{ type: 'file', file: { name: 'notes.pdf', mediaType: 'application/pdf' } },
	]
	const refs = imageRefsOf(content)
	assert.equal(refs.length, 1)
	assert.equal(refs[0].attachmentId, 'sha256:abc')
	assert.equal(refs[0].width, 1589)
	const parts = contentParts(content)
	assert.equal(parts.text, 'look at this')
	assert.equal(parts.images.length, 1)
	assert.deepEqual(parts.attachments.map((a) => a.name), ['notes.pdf'])
	const inline = imageRefsOf([{ type: 'image', mediaType: 'image/png', data: 'AAAA' }])
	assert.equal(inline[0].inline, 'data:image/png;base64,AAAA')
	assert.deepEqual(contentParts('plain').images, [])
})

test('buildItems: an image-only user message is shown, with its images', () => {
	const tr = { ...emptyTranscript() }
	tr.events = addEvents([], [
		{ type: 'user/message', seq: 3, time: 1, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: { attachmentId: 'sha256:x', mediaType: 'image/png', width: 10, height: 10 } }] } },
		{ type: 'user/message', seq: 4, time: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: { attachmentId: 'sha256:y', mediaType: 'image/png' } }, { type: 'text', text: 'and this?' }] } },
	])
	const users = buildItems(tr).filter((i) => i.kind === 'user')
	assert.equal(users.length, 2)
	assert.equal(users[0].text, '')
	assert.equal(users[0].images[0].attachmentId, 'sha256:x')
	assert.equal(users[1].images[0].attachmentId, 'sha256:y')
	assert.equal(users[1].text, 'and this?')
	assert.deepEqual(users[1].attachments, [])
})

test('thumbBox: keeps aspect ratio, never upscales, keeps thin strips clickable', () => {
	assert.deepEqual(thumbBox(1589, 491, 240), { width: 240, height: 74 })
	assert.deepEqual(thumbBox(100, 50, 240), { width: 100, height: 50 })
	assert.deepEqual(thumbBox(491, 1589, 240), { width: 74, height: 240 })
	assert.deepEqual(thumbBox(3636, 20, 240), { width: 240, height: 48 }, 'a thin strip gets a clickable floor')
	assert.deepEqual(thumbBox(null, null, 240), { width: 240, height: 149 })
})

test('attachmentRefOf builds DSH 0.2 ImageAttachmentRef with optional name and originalDimensions', () => {
	const [ref] = imageRefsOf([{ type: 'image', attachment: { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 76032, width: 540, height: 480, name: 'steam_install.png', originalDimensions: { width: 1080, height: 960 } } }])
	assert.deepEqual(attachmentRefOf(ref), {
		attachmentId: 'sha256:abc',
		mediaType: 'image/png',
		bytes: 76032,
		width: 540,
		height: 480,
		name: 'steam_install.png',
		originalDimensions: { width: 1080, height: 960 },
	})
	assert.equal(attachmentRefOf({ attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: null, width: 10, height: 10 }), null)
})

console.log(passed + ' passed')
