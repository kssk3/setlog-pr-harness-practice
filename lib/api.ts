import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { MAX_CAPTION_LENGTH, MAX_GROUP_NAME_LENGTH, MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS } from './model.ts'
import type { SetlogStore } from './store.ts'

const cookieName = 'setlog_c_session'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const imageMimes = new Map([['jpeg', 'image/jpeg'], ['png', 'image/png'], ['webp', 'image/webp']])

async function boundedBody(request: Request, limit: number) {
  const reader = request.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let bytes = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > limit) {
      void reader.cancel().catch(() => {})
      throw new Error('body too large')
    }
    chunks.push(value)
  }
  return Uint8Array.from(Buffer.concat(chunks, bytes))
}

async function readPublication(request: Request) {
  const type = request.headers.get('Content-Type') ?? ''
  if (!type.toLowerCase().startsWith('multipart/form-data;')) return
  const body = await boundedBody(request, MAX_IMAGE_BYTES + 65_536)
  const form = await new Response(body, { headers: { 'Content-Type': type } }).formData()
  const [file] = form.getAll('photo')
  const requestId = form.get('requestId')
  const caption = form.get('caption')
  if (!(file instanceof File) || form.getAll('photo').length !== 1 || file.size === 0 || file.size > MAX_IMAGE_BYTES) return
  if (typeof requestId !== 'string' || !uuid.test(requestId) || typeof caption !== 'string'
    || !caption.trim() || caption.trim().length > MAX_CAPTION_LENGTH) return

  const bytes = Buffer.from(await file.arrayBuffer())
  const image = sharp(bytes, { animated: true, failOn: 'warning', limitInputPixels: MAX_IMAGE_PIXELS })
  const { format, width, height, pageHeight, pages } = await image.metadata()
  const mime = imageMimes.get(format ?? '')
  const totalHeight = pageHeight ? pageHeight * (pages ?? 1) : height
  if (!mime || !width || !totalHeight || width * totalHeight > MAX_IMAGE_PIXELS) return
  // Decode the encoded image as well; metadata alone accepts some truncated files.
  await image.resize({ width: 1, kernel: sharp.kernel.nearest }).toBuffer()
  return { requestId, caption: caption.trim(), photo: { bytes, mime } }
}

export async function handleRequest(request: Request, store: SetlogStore): Promise<Response> {
  const url = new URL(request.url)
  const [, api, area, id, action, postId, asset, extra] = url.pathname.split('/')
  const post = request.method === 'POST'
  const origin = request.headers.get('Origin')
  // Next can supply an internal hostname on the Request URL.
  const httpHost = request.headers.get('Host') ?? url.host
  if (post && origin && origin !== url.protocol + '//' + httpHost) {
    return Response.json({ message: '이 페이지를 다시 열어 주세요.' }, {
      status: 403,
      headers: { 'Cache-Control': 'private, no-store' },
    })
  }
  const cookie = request.headers.get('Cookie')?.match(/(?:^|;\s*)setlog_c_session=([^;]+)/)?.[1] ?? ''
  const sessionId = uuid.test(cookie) ? cookie : undefined
  const headers = new Headers({
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  const json = (value: object, status = 200) => Response.json(value, { status, headers })
  const invalid = (message: string) => json({ code: 'invalid_input', message }, 422)
  const notFound = () => json({ message: '페이지를 찾을 수 없어요.' }, 404)
  const membershipRequired = () => json({ message: '모임에 참여한 뒤 열 수 있어요.' }, 403)

  function saveMembership(change: (member: string) => object, status = 200) {
    const member = sessionId ?? randomUUID()
    const value = change(member)
    // A read issued before the first membership must never replace its session cookie.
    if (!sessionId) {
      const secure = url.protocol === 'https:' ? '; Secure' : ''
      headers.set('Set-Cookie', `${cookieName}=${member}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`)
    }
    return json(value, status)
  }

  if (api !== 'api' || extra !== undefined) return notFound()

  try {
    if (area === 'groups' && !id) {
      if (!post) return json({ groups: sessionId ? store.groups(sessionId) : [] })

      const payload: unknown = await boundedBody(request, 4_096)
        .then(bytes => JSON.parse(new TextDecoder().decode(bytes)))
        .catch(() => null)
      const name = (payload as { name?: unknown } | null)?.name
      if (typeof name !== 'string' || !name.trim() || name.trim().length > MAX_GROUP_NAME_LENGTH) {
        return invalid('모임 이름을 1~60자로 입력해 주세요.')
      }
      return saveMembership(member => ({ group: store.createGroup(member, name.trim()) }), 201)
    }

    if (area === 'invites' && id && !action) {
      const group = store.invite(id)
      if (!group) return json({ message: '유효한 초대 링크를 찾을 수 없어요.' }, 404)
      if (!post) return json({ name: group.name, joined: !!sessionId && Boolean(store.group(sessionId, group.id)) })
      return saveMembership(member => {
        store.joinGroup(member, group.id)
        return { groupId: group.id }
      })
    }

    if (area !== 'groups' || !id) return notFound()
    if (!sessionId) return membershipRequired()
    const group = store.group(sessionId, id)
    if (!group) return membershipRequired()
    if (!action && !post) return json({ group, posts: store.posts(id) })
    if (action === 'publication-attempts' && request.method === 'GET' && postId && !asset && uuid.test(postId)) {
      const saved = store.publicationByRequest(sessionId, id, postId)
      return saved ? json({ post: saved }) : notFound()
    }
    if (action === 'posts' && post && !postId) {
      const input = await readPublication(request).catch(() => undefined)
      if (!input) return invalid('JPG·PNG·WebP 사진 한 장(8 MiB, 6,400만 픽셀 이하)과 140자 이내의 글을 확인해 주세요.')
      const result = store.publish(sessionId, id, input.requestId, input.caption, input.photo)
      if (result.code === 'created' || result.code === 'existing') {
        return json({ post: result.post }, result.code === 'created' ? 201 : 200)
      }
      if (result.code === 'conflict') {
        return json({ code: 'request_conflict', message: '이 요청은 다른 내용으로 이미 저장됐어요. 목록을 확인해 주세요.' }, 409)
      }
      return json({ code: 'write_failed', message: '사진을 저장하지 못했어요. 같은 사진으로 다시 시도해 주세요.' }, 503)
    }
    if (action === 'posts' && postId && asset === 'original' && !post) {
      const original = store.original(id, postId)
      if (!original) return notFound()
      headers.set('Content-Type', original.mime)
      return new Response(Uint8Array.from(original.bytes), { headers })
    }
    return notFound()
  } catch (error) {
    console.error('Setlog request failed', error)
    return json({ message: '지금 요청 결과를 확인할 수 없어요.' }, 503)
  }
}
