import { devices, expect, request, test, type Browser, type Page } from '@playwright/test'
import { readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { responseProxy } from './response-proxy'

const baseURL = 'http://127.0.0.1:42182'
const cover = 'public/images/cover.jpg'
const photo = readFileSync(cover)
function session(browser: Browser) {
  return browser.newContext({
    ...devices['Pixel 7'],
    baseURL,
    permissions: ['clipboard-read', 'clipboard-write'],
  })
}

async function createGroup(page: Page, name: string) {
  await page.goto('/')
  await page.getByLabel('모임 이름').fill(name)
  await page.getByRole('button', { name: '모임 만들기' }).click()
  await expect(page.getByRole('heading', { name })).toBeVisible()
  await page.getByRole('button', { name: '초대 링크 복사' }).click()
  await expect(page.getByRole('status')).toHaveText('초대 링크를 복사했어요.')
  const inviteUrl = await page.evaluate(() => navigator.clipboard.readText())
  const groupId = new URL(page.url()).pathname.split('/')[2]
  return { inviteUrl, groupId, feed: '/api/groups/' + groupId }
}

async function joinGroup(page: Page, url: string, name: string) {
  await page.goto(url)
  await expect(page.getByRole('heading', { name })).toBeVisible()
  await page.getByRole('button', { name: '모임 참여하기' }).click()
  await expect(page.getByRole('button', { name: '사진 남기기' })).toBeVisible()
}

async function draft(page: Page, caption: string, bytes?: Buffer) {
  await page.getByRole('button', { name: '사진 남기기' }).click()
  await page.getByLabel('사진 선택').setInputFiles(bytes ? { name: 'synthetic.jpg', mimeType: 'image/jpeg', buffer: bytes } : cover)
  await expect(page.getByRole('img', { name: '선택한 사진 미리 보기' })).toBeVisible()
  await page.getByLabel('짧은 글').fill(caption)
}

async function openOriginal(page: Page, caption: string, expected = photo, buttonName = `사진 열기: ${caption}`) {
  await page.getByRole('button', { name: buttonName, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText(caption, { exact: true })).toBeVisible()
  const image = dialog.getByRole('img', { name: caption })
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0)
  const originalPath = await image.getAttribute('src')
  const original = await page.request.get(originalPath!)
  expect(original.ok()).toBe(true)
  expect(Buffer.compare(await original.body(), expected)).toBe(0)
  await dialog.getByRole('button', { name: '사진 닫기' }).click()
  await expect(dialog).toBeHidden()
  return originalPath!
}

test('two browser sessions share one photo, with invitation and original access isolated', async ({ browser }) => {
  const ownerContext = await session(browser)
  const guestContext = await session(browser)
  const visitorContext = await session(browser)
  try {
    const owner = await ownerContext.newPage()
    const guest = await guestContext.newPage()
    const visitor = await visitorContext.newPage()
    const group = await createGroup(owner, '토요일 산책')
    await expect(owner.getByText('아직 남긴 사진이 없어요.')).toBeVisible()
    await joinGroup(guest, group.inviteUrl, '토요일 산책')
    await draft(guest, '산책하다 만난 카페')
    await guest.getByRole('button', { name: '사진 게시하기' }).click()
    await expect(guest.getByRole('status')).toHaveText('사진을 게시했어요.')

    await owner.reload()
    await expect(owner.getByRole('button', { name: /^사진 열기:/ })).toHaveCount(1)
    const original = await openOriginal(owner, '산책하다 만난 카페')
    await visitor.goto(group.inviteUrl)
    await expect(visitor.getByRole('heading', { name: '토요일 산책' })).toBeVisible()
    expect((await visitor.request.get(group.feed)).status()).toBe(403)
    expect((await visitor.request.get(original)).status()).toBe(403)
    await visitor.getByRole('button', { name: '모임 참여하기' }).click()
    await expect(visitor.getByRole('button', { name: /^사진 열기:/ })).toHaveCount(1)
    expect((await visitor.request.get(original)).ok()).toBe(true)
    await visitor.goto('/invite/invalid')
    await expect(visitor.getByRole('heading', { name: '초대 링크를 찾을 수 없어요.' })).toBeVisible()
    await expect(visitor.getByRole('button', { name: '모임 참여하기' })).toHaveCount(0)
    expect((await visitor.request.post('/api/invites/invalid')).status()).toBe(404)

    const another = await createGroup(guest, '다른 모임')
    await joinGroup(owner, another.inviteUrl, '다른 모임')
    await guest.goto('/')
    await guest.getByRole('link', { name: '토요일 산책' }).click()
    await openOriginal(guest, '산책하다 만난 카페')
    await owner.goto('/')
    await owner.getByRole('link', { name: '토요일 산책' }).click()
    await expect(owner.getByRole('button', { name: /^사진 열기:/ })).toHaveCount(1)
  } finally {
    await Promise.all([ownerContext.close(), guestContext.close(), visitorContext.close()])
  }
})

test('post-commit response loss and temporary recheck failure preserve one saved record', async ({ browser }) => {
  const ownerContext = await session(browser)
  const guestContext = await session(browser)
  const proxy = await responseProxy(new URL(baseURL))
  try {
    const owner = await ownerContext.newPage()
    const guest = await guestContext.newPage()
    const group = await createGroup(owner, '응답 확인 모임')
    await joinGroup(guest, proxy.origin + new URL(group.inviteUrl).pathname, '응답 확인 모임')
    await draft(guest, '같은 요청은 한 건')
    await guest.screenshot({ path: test.info().outputPath('mobile-draft.png') })
    await guest.getByRole('button', { name: '사진 게시하기' }).click()
    await expect(guest.getByRole('status')).toHaveText('게시 결과를 확인하지 못했어요.')
    expect(proxy.errors).toEqual([])
    expect(proxy.committed).toHaveLength(1)
    const first = proxy.committed[0]
    expect(first.status).toBe(201)
    const firstFeed = await (await owner.request.get(group.feed)).json()
    expect(firstFeed.posts.map((post: { id: string }) => post.id)).toEqual([first.id])

    await guest.getByRole('button', { name: '게시 결과 확인' }).click()
    await expect(guest.getByRole('status')).toHaveText('게시 결과를 확인하지 못했어요.')
    expect(proxy.sent).toHaveLength(2)
    await guest.getByRole('button', { name: '게시 결과 확인' }).click()
    await expect(guest.getByRole('status')).toHaveText('사진을 게시했어요.')
    expect(proxy.committed).toEqual([first, { id: first.id, status: 200 }])
    expect(proxy.errors).toEqual([])
    expect(proxy.sent).toHaveLength(3)
    expect(proxy.sent[0].caption).toBe('같은 요청은 한 건')
    expect(Buffer.compare(proxy.sent[0].bytes, photo)).toBe(0)
    expect(proxy.sent[1]).toEqual(proxy.sent[0])
    expect(proxy.sent[2]).toEqual(proxy.sent[0])
    const feeds = []
    for (const page of [owner, guest]) {
      await page.reload()
      await expect(page.getByRole('button', { name: /^사진 열기:/ })).toHaveCount(1)
      const payload = await (await page.request.get(group.feed)).json()
      const ids = payload.posts.map((post: { id: string }) => post.id)
      expect(ids).toEqual([first.id])
      feeds.push(ids)
    }
    writeFileSync(test.info().outputPath('retry-evidence.json'), JSON.stringify({
      requestIds: proxy.sent.map(request => request.id),
      samePhotoAndCaption: true,
      committed: proxy.committed,
      ownerPostIds: feeds[0],
      guestPostIds: feeds[1],
    }, null, 2) + '\n')
  } finally {
    await Promise.all([ownerContext.close(), guestContext.close(), proxy.close()])
  }
})

test('reload confirms the original publication with one read and no additional upload', async ({ browser }) => {
  const ownerContext = await session(browser)
  const guestContext = await session(browser)
  try {
    const owner = await ownerContext.newPage()
    const guest = await guestContext.newPage()
    const name = '새로고침 복구 모임'
    const caption = '새로고침해 다시 확인한 사진'
    const bytes = await sharp({
      create: { width: 12, height: 12, channels: 3, background: '#006d77' },
    }).jpeg().toBuffer()
    const group = await createGroup(owner, name)
    await joinGroup(guest, group.inviteUrl, name)
    let uploads = 0
    let committed: { id: string; status: number } | undefined
    await guest.route('**/api/groups/*/posts', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      uploads += 1
      const upstream = await route.fetch()
      const { post } = await upstream.json()
      committed = { id: post.id, status: upstream.status() }
      await route.abort()
    })
    await draft(guest, caption, bytes)
    const dropped = guest.waitForEvent('requestfailed', request => request.url().endsWith('/posts'))
    await guest.getByRole('button', { name: '사진 게시하기' }).click()
    expect((await dropped).method()).toBe('POST')
    expect(committed?.status).toBe(201)
    await expect(guest.getByRole('status')).toHaveText('게시 결과를 확인하지 못했어요.')
    await expect(guest.getByText('사진을 게시했어요.')).toHaveCount(0)

    async function readIds(page: Page) {
      const { posts } = await (await page.request.get(group.feed)).json()
      return posts.map((post: { id: string }) => post.id)
    }
    expect(await readIds(owner)).toEqual([committed?.id])
    await guest.reload()
    await expect(guest.getByRole('status')).toHaveText('게시 결과를 확인하지 못했어요.')
    await expect(guest.getByText('사진을 게시했어요.')).toHaveCount(0)
    const response = guest.waitForResponse(response => response.url().includes('/publication-attempts/'))
    await guest.getByRole('button', { name: '게시 결과 확인' }).click()
    const confirmed = await response
    expect(confirmed.request().method()).toBe('GET')
    expect(confirmed.status()).toBe(200)
    expect((await confirmed.json()).post.id).toBe(committed?.id)
    await expect(guest.getByRole('status')).toHaveText('사진을 게시했어요.')
    const original = await openOriginal(guest, caption, bytes, '게시한 사진 열기')
    expect(original).toBe(group.feed + '/posts/' + committed?.id + '/original')
    await owner.reload()
    await expect(owner.getByRole('button', { name: /^사진 열기:/ })).toHaveCount(1)
    await expect(guest.getByRole('button', { name: /^사진 열기:/ })).toHaveCount(1)
    const [ownerIds, guestIds] = await Promise.all([readIds(owner), readIds(guest)])
    expect(ownerIds).toEqual([committed?.id])
    expect(guestIds).toEqual([committed?.id])
    expect(uploads).toBe(1)
    writeFileSync(test.info().outputPath('reload-recovery-evidence.json'), JSON.stringify({
      committed, browserResponseDropped: true, successVisibleAfterRead: true, confirmationMethod: 'GET',
      ownerIds, guestIds, original, originalBytesMatched: true, uploads,
    }, null, 2) + '\n')
  } finally {
    await Promise.all([ownerContext.close(), guestContext.close()])
  }
})

test('failed and missing recovery checks keep the attempted publication unconfirmed', async ({ browser }) => {
  const ownerContext = await session(browser)
  const guestContext = await session(browser)
  try {
    const owner = await ownerContext.newPage()
    const guest = await guestContext.newPage()
    const name = '미확인 게시 모임'
    const group = await createGroup(owner, name)
    await joinGroup(guest, group.inviteUrl, name)
    const bytes = await sharp({
      create: { width: 12, height: 12, channels: 3, background: '#e29578' },
    }).jpeg().toBuffer()

    // An unrelated saved post in the same feed must not be treated as this attempt.
    await draft(owner, '이미 게시된 다른 사진', bytes)
    await owner.getByRole('button', { name: '사진 게시하기' }).click()
    await expect(owner.getByRole('status')).toHaveText('사진을 게시했어요.')
    let uploads = 0
    await guest.route('**/api/groups/*/posts', async route => {
      uploads += 1
      await route.abort()
    })
    await draft(guest, '저장되지 않은 시도', bytes)
    await guest.getByRole('button', { name: '사진 게시하기' }).click()
    await expect(guest.getByRole('status')).toHaveText('게시 결과를 확인하지 못했어요.')
    await guest.reload()
    await expect(guest.getByRole('status')).toHaveText('게시 결과를 확인하지 못했어요.')
    await guest.route('**/publication-attempts/*', route => route.fulfill({
      status: 503,
      json: { message: '일시적인 조회 실패' },
    }), { times: 1 })

    for (const status of [503, 404]) {
      const response = guest.waitForResponse(response => response.url().includes('/publication-attempts/'))
      await guest.getByRole('button', { name: '게시 결과 확인' }).click()
      expect((await response).status()).toBe(status)
      await expect(guest.getByRole('status')).toHaveText('게시 결과를 확인하지 못했어요.')
      await expect(guest.getByRole('button', { name: '게시 결과 확인' })).toBeEnabled()
      await expect(guest.getByText('사진을 게시했어요.')).toHaveCount(0)
    }
    expect(uploads).toBe(1)
    await guest.getByRole('button', { name: '확인 닫기' }).click()
    await expect(guest.getByRole('button', { name: '사진 남기기' })).toBeEnabled()
    const { posts } = await (await owner.request.get(group.feed)).json()
    expect(posts.map((post: { caption: string }) => post.caption)).toEqual(['이미 게시된 다른 사진'])
  } finally {
    await Promise.all([ownerContext.close(), guestContext.close()])
  }
})

// A read that has started may still be closed. Closing cancels the confirmation
// and frees the composer, even if the held lookup was going to confirm a saved post.
test('closing an unfinished recovery read frees the composer and cancels confirmation', async ({ browser }) => {
  const ownerContext = await session(browser)
  const guestContext = await session(browser)
  let releaseLookup!: () => void
  const heldLookup = new Promise<void>(resolve => { releaseLookup = resolve })
  try {
    const owner = await ownerContext.newPage()
    const guest = await guestContext.newPage()
    const name = '느린 게시 확인 모임'
    const group = await createGroup(owner, name)
    await joinGroup(guest, group.inviteUrl, name)
    const bytes = await sharp({
      create: { width: 12, height: 12, channels: 3, background: '#83c5be' },
    }).jpeg().toBuffer()
    await guest.route('**/api/groups/*/posts', async route => {
      expect((await route.fetch()).status()).toBe(201)
      await route.abort()
    })
    await draft(guest, '확인 조회가 늦게 끝난 사진', bytes)
    await guest.getByRole('button', { name: '사진 게시하기' }).click()
    await expect(guest.getByRole('status')).toHaveText('게시 결과를 확인하지 못했어요.')
    await guest.reload()
    await expect(guest.getByRole('status')).toHaveText('게시 결과를 확인하지 못했어요.')

    let recordUpstreamStatus!: (status: number) => void
    const upstreamStatus = new Promise<number>(resolve => { recordUpstreamStatus = resolve })
    let lookupFinished!: () => void
    const finishedLookup = new Promise<void>(resolve => { lookupFinished = resolve })
    await guest.route('**/publication-attempts/*', async route => {
      try {
        const response = await route.fetch()
        recordUpstreamStatus(response.status())
        await heldLookup
        await route.fulfill({ response })
      } finally {
        lookupFinished()
      }
    })

    await guest.getByRole('button', { name: '게시 결과 확인' }).click()
    await expect(guest.getByRole('status')).toHaveText('게시 결과를 확인하는 중이에요.')
    expect(await upstreamStatus).toBe(200)
    const close = guest.getByRole('button', { name: '확인 닫기' })
    await expect(close).toBeEnabled()
    const cancelled = guest.waitForEvent('requestfailed', request => request.url().includes('/publication-attempts/'))
    await close.click()
    expect((await cancelled).method()).toBe('GET')
    await expect(guest.getByRole('button', { name: '사진 남기기' })).toBeEnabled()
    await guest.getByRole('button', { name: '사진 남기기' }).click()

    releaseLookup()
    await finishedLookup
    await expect(guest.getByLabel('짧은 글')).toBeVisible()
    await expect(guest.getByText('사진을 게시했어요.')).toHaveCount(0)
    await expect(guest.getByRole('button', { name: '게시한 사진 열기' })).toHaveCount(0)
  } finally {
    releaseLookup()
    await Promise.all([ownerContext.close(), guestContext.close()])
  }
})

test('real file write error exposes no broken post and same draft succeeds after recovery', async ({ browser }) => {
  const ownerContext = await session(browser)
  const guestContext = await session(browser)
  const dir = join(process.env.SETLOG_DATA_DIR!, 'originals')
  try {
    const owner = await ownerContext.newPage()
    const guest = await guestContext.newPage()
    const group = await createGroup(owner, '저장 복구 모임')
    await joinGroup(guest, group.inviteUrl, '저장 복구 모임')
    await draft(guest, '회복 후 보이는 원본')
    renameSync(dir, dir + '-held')
    try {
      writeFileSync(dir, '')
      const result = guest.waitForResponse(r => r.url().endsWith('/posts') && r.request().method() === 'POST')
      await guest.getByRole('button', { name: '사진 게시하기' }).click()
      const failure = await result
      expect(failure.status()).toBe(503)
      expect((await failure.json()).code).toBe('write_failed')
      await expect(guest.getByRole('status')).toHaveText('사진을 저장하지 못했어요.')
      await expect(guest.getByText('사진을 게시했어요.')).toHaveCount(0)
      await owner.reload()
      await expect(owner.getByText('아직 남긴 사진이 없어요.')).toBeVisible()
      expect((await (await owner.request.get(group.feed)).json()).posts).toEqual([])
    } finally {
      unlinkSync(dir)
      renameSync(dir + '-held', dir)
    }
    const result = guest.waitForResponse(r => r.url().endsWith('/posts') && r.request().method() === 'POST')
    await guest.getByRole('button', { name: '같은 사진으로 다시 시도' }).click()
    expect((await result).status()).toBe(201)
    await expect(guest.getByRole('status')).toHaveText('사진을 게시했어요.')
    await owner.reload()
    await expect(owner.getByRole('button', { name: /^사진 열기:/ })).toHaveCount(1)
    await openOriginal(owner, '회복 후 보이는 원본')
  } finally {
    await Promise.all([ownerContext.close(), guestContext.close()])
  }
})

// A delayed response from before the first membership change cannot invalidate
// membership that the same browser profile subsequently established.
test('late initial listing cannot displace a membership created in another tab', async ({ browser }) => {
  const profile = await session(browser)
  const upstream = await request.newContext()
  let releaseOldResponse!: () => void
  let markOldResponseReady!: () => void
  const holdOldResponse = new Promise<void>(resolve => { releaseOldResponse = resolve })
  const oldResponseReady = new Promise<void>(resolve => { markOldResponseReady = resolve })
  try {
    const early = await profile.newPage()
    const active = await profile.newPage()
    await early.route('**/api/groups', async route => {
      const response = await upstream.get(route.request().url())
      const cookie = response.headers()['set-cookie']
      const body = await response.text()
      markOldResponseReady()
      await holdOldResponse
      await route.fulfill({
        status: response.status(),
        headers: cookie ? { 'set-cookie': cookie } : {},
        contentType: 'application/json',
        body,
      })
    }, { times: 1 })
    await early.goto('/')
    await oldResponseReady
    const group = await createGroup(active, '늦은 응답이 도착한 모임')

    const delivered = early.waitForResponse(response => response.url().endsWith('/api/groups'))
    releaseOldResponse()
    await delivered
    await expect(early.getByText('내 모임을 불러오는 중…')).toHaveCount(0)

    await active.reload()
    await expect(active.getByRole('heading', { name: '늦은 응답이 도착한 모임' })).toBeVisible()
    expect((await early.request.get(group.feed)).status()).toBe(200)
    await early.reload()
    await expect(early.getByRole('link', { name: '늦은 응답이 도착한 모임' })).toBeVisible()
  } finally {
    releaseOldResponse()
    await Promise.all([profile.close(), upstream.dispose()])
  }
})

// A fresh shared profile can create in one tab and join in another while the
// first mutation is still in flight. Both memberships must remain accessible.
test('concurrent first create and join in one profile retain both memberships', async ({ browser }) => {
  const profile = await session(browser)
  const inviter = await session(browser)
  let allowCreate!: () => void
  let markCreateSent!: () => void
  const holdCreate = new Promise<void>(resolve => { allowCreate = resolve })
  const createSent = new Promise<void>(resolve => { markCreateSent = resolve })
  try {
    const owner = await inviter.newPage()
    const { inviteUrl, feed } = await createGroup(owner, '초대한 친구의 모임')
    const creating = await profile.newPage()
    const joining = await profile.newPage()
    await Promise.all([creating.goto('/'), joining.goto(inviteUrl)])
    await creating.getByLabel('모임 이름').fill('동시에 만든 모임')
    await creating.route('**/api/groups', async route => {
      if (route.request().method() === 'POST') {
        markCreateSent()
        await holdCreate
      }
      await route.continue()
    })
    await creating.getByRole('button', { name: '모임 만들기' }).click()
    await createSent
    await joining.getByRole('button', { name: '모임 참여하기' }).click()
    allowCreate()

    await expect(creating.getByRole('heading', { name: '동시에 만든 모임' })).toBeVisible()
    await expect(joining.getByRole('button', { name: '사진 남기기' })).toBeVisible()
    expect((await creating.request.get(feed)).status()).toBe(200)
    for (const page of [creating, joining]) {
      await page.goto('/')
      await expect(page.getByRole('link', { name: '동시에 만든 모임' })).toBeVisible()
      await expect(page.getByRole('link', { name: '초대한 친구의 모임' })).toBeVisible()
    }
  } finally {
    allowCreate()
    await Promise.all([profile.close(), inviter.close()])
  }
})
