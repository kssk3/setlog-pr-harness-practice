import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import sharp from 'sharp'
import { handleRequest } from '../../lib/api.ts'
import { SetlogStore } from '../../lib/store.ts'

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'setlog-c-api-'))
  const store = new SetlogStore(directory)

  function browser() {
    let cookie = ''
    return async (path: string, body?: object | FormData) => {
      const headers = new Headers(cookie ? { cookie } : {})
      const json = body && !(body instanceof FormData)
      if (json) headers.set('Content-Type', 'application/json')
      const response = await handleRequest(new Request('http://local.test/api' + path, {
        method: body ? 'POST' : 'GET',
        headers,
        body: json ? JSON.stringify(body) : body as FormData | undefined,
      }), store)
      cookie = response.headers.get('Set-Cookie')?.split(';')[0] ?? cookie
      return response
    }
  }

  return {
    browser,
    directory,
    clean() {
      store.close()
      rmSync(directory, { recursive: true, force: true })
    },
  }
}

const image = readFileSync('public/images/cover.jpg')
const note = '주말에 다녀온 카페'

function upload(id = randomUUID(), bytes: Uint8Array = image, caption = note) {
  const form = new FormData()
  form.set('requestId', id)
  form.set('caption', caption)
  form.set('photo', new File([Uint8Array.from(bytes)], 'pic.jpg', { type: 'image/jpeg' }))
  return form
}

async function arrange() {
  const f = fixture()
  const owner = f.browser()
  const guest = f.browser()
  const created = await owner('/groups', { name: '토요일 모임' })
  assert.equal(created.status, 201)
  const { group } = await created.json()
  return { ...f, owner, guest, group, feed: '/groups/' + group.id, invite: '/invites/' + group.inviteToken }
}

// Contract: invite lookup reveals the name but does not join. Listed posts and originals
// require group membership. Generated identifiers and membership ordering are unspecified.
test('invite preview, private feed and original, and persistent group membership', async () => {
  const f = await arrange()
  try {
    const posted = await f.owner(f.feed + '/posts', upload())
    assert.equal(posted.status, 201)
    const { post } = await posted.json()
    assert.equal((await (await f.guest(f.invite)).json()).name, '토요일 모임')
    assert.equal((await f.guest(f.feed)).status, 403)
    assert.equal((await f.guest(f.feed + '/posts/' + post.id + '/original')).status, 403)
    assert.equal((await f.guest('/invites/missing', {})).status, 404)
    assert.equal((await f.guest(f.invite, {})).status, 200)
    assert.equal((await (await f.guest(f.feed)).json()).posts[0].caption, note)
    const original = await f.guest(f.feed + '/posts/' + post.id + '/original')
    assert.equal(original.headers.get('Content-Type'), 'image/jpeg')
    assert.deepEqual(Buffer.from(await original.arrayBuffer()), image)
    assert.equal((await f.guest('/groups', { name: '다른 모임' })).status, 201)
    assert.ok((await (await f.guest('/groups')).json()).groups.some((result: { id: string }) => result.id === f.group.id))
  } finally {
    f.clean()
  }
})

// Contract: the same member, group, request ID and payload identify one post, even on
// concurrent retries. A conflicting payload cannot overwrite the saved record.
test('matching retries share an id and conflicting payloads preserve the original', async () => {
  const f = await arrange()
  try {
    assert.equal((await f.guest(f.invite, {})).status, 200)
    const requestId = randomUUID()
    const results = await Promise.all([
      f.guest(f.feed + '/posts', upload(requestId)),
      f.guest(f.feed + '/posts', upload(requestId)),
    ])
    assert.deepEqual(results.map(r => r.status).sort(), [200, 201])
    const posts = await Promise.all(results.map(r => r.json()))
    assert.equal(posts[0].post.id, posts[1].post.id)
    assert.equal((await f.guest(f.feed + '/posts', upload(requestId, image, '다른 글'))).status, 409)
    assert.deepEqual((await (await f.owner(f.feed)).json()).posts.map((p: { id: string }) => p.id), [posts[0].post.id])
  } finally {
    f.clean()
  }
})

// Contract: a filesystem write failure leaves the feed empty and permits a retry with
// the same ID after the filesystem recovers. The failing system call is not prescribed.
test('a real media write failure leaves no visible post and can be retried', async () => {
  const f = await arrange()
  try {
    const photoDirectory = join(f.directory, 'originals')
    const requestId = randomUUID()
    renameSync(photoDirectory, photoDirectory + '-held')
    writeFileSync(photoDirectory, '')
    const failed = await f.owner(f.feed + '/posts', upload(requestId))
    assert.equal(failed.status, 503)
    assert.equal((await failed.json()).code, 'write_failed')
    assert.deepEqual((await (await f.owner(f.feed)).json()).posts, [])
    unlinkSync(photoDirectory)
    renameSync(photoDirectory + '-held', photoDirectory)
    assert.equal((await f.owner(f.feed + '/posts', upload(requestId))).status, 201)
    assert.equal((await (await f.owner(f.feed)).json()).posts.length, 1)
  } finally {
    f.clean()
  }
})

// Contract: invalid encoded image bytes and images over either declared size limit
// cannot create a record. The allowed image type is determined from image bytes.
test('invalid formats and images beyond 8 MiB or 64 million pixels are rejected', async () => {
  const f = await arrange()
  try {
    const oversized = await sharp({
      create: { width: 8_001, height: 8_000, channels: 3, background: 'white' },
    }).png({ palette: true }).toBuffer()
    for (const bytes of [Buffer.from('pretend jpg'), Buffer.alloc(8 * 1024 * 1024 + 1), oversized]) {
      const response = await f.owner(f.feed + '/posts', upload(randomUUID(), bytes))
      assert.equal(response.status, 422)
      assert.equal((await response.json()).code, 'invalid_input')
    }
    assert.deepEqual((await (await f.owner(f.feed)).json()).posts, [])
  } finally {
    f.clean()
  }
})

// Contract: a browser origin matching its HTTP Host may write even when a route
// adapter supplies an internal request URL. A different origin cannot write.
test('same-origin browser writes use the public HTTP host when a route adapter rewrites the URL', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'setlog-c-host-'))
  const store = new SetlogStore(directory)
  const makeGroup = (origin: string) => handleRequest(new Request('http://internal.test/api/groups', {
    method: 'POST',
    headers: { Host: '127.0.0.1:42182', Origin: origin },
    body: JSON.stringify({ name: '같은 출처 모임' }),
  }), store)
  try {
    assert.equal((await makeGroup('http://other.test')).status, 403)
    assert.equal((await makeGroup('http://127.0.0.1:42182')).status, 201)
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

// Contract: a read-only check identifies the committed post only for its
// original member, group, and request ID. A missing match never implies success.
test('publication recovery returns the original ID only for the matching member and group', async () => {
  const f = await arrange()
  try {
    assert.equal((await f.guest(f.invite, {})).status, 200)
    const requestId = randomUUID()
    const checkPath = f.feed + '/publication-attempts/' + requestId
    assert.equal((await f.guest(checkPath)).status, 404)
    const bytes = await sharp({
      create: { width: 12, height: 12, channels: 3, background: '#006d77' },
    }).jpeg().toBuffer()
    const published = await f.guest(f.feed + '/posts', upload(requestId, bytes))
    assert.equal(published.status, 201)
    const { post } = await published.json()

    const check = await f.guest(checkPath)
    assert.equal(check.status, 200)
    assert.equal((await check.json()).post.id, post.id)
    assert.equal((await f.owner(checkPath)).status, 404)
    assert.equal((await f.browser()(checkPath)).status, 403)

    const another = await f.guest('/groups', { name: '다른 모임' })
    assert.equal(another.status, 201)
    const { group } = await another.json()
    assert.equal((await f.guest('/groups/' + group.id + '/publication-attempts/' + requestId)).status, 404)
    for (const member of [f.owner, f.guest]) {
      const { posts } = await (await member(f.feed)).json()
      assert.deepEqual(posts.map((record: { id: string }) => record.id), [post.id])
    }
  } finally {
    f.clean()
  }
})
