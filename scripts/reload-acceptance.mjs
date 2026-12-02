import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

const [rootArg, originArg, outputArg, contractCase = 'AC-01'] = process.argv.slice(2)
if (!rootArg || !originArg || !outputArg || !['AC-01', 'AC-02'].includes(contractCase)) {
  console.error('Usage: node reload-acceptance.mjs <repo-root> <loopback-origin> <evidence-directory> [AC-01|AC-02]')
  process.exit(2)
}
const root = resolve(rootArg)
const origin = new URL(originArg)
assert.equal(origin.protocol, 'http:')
assert.equal(origin.hostname, '127.0.0.1')
assert.equal(origin.href, `${origin.origin}/`)
const output = resolve(outputArg)
const require = createRequire(join(root, 'package.json'))
const { chromium, devices, expect } = require('@playwright/test')
const sharp = require('sharp')

const timeout = 7_000
const autoTimeout = 4_500
const groupName = '응답 유실 실험 모임'
const caption = '합성 사진 · 바다 위의 노을'
const publicationSuccess = /게시(?:\s*(?:했|됐|되었|완료|성공|된 것을 확인|됨))|(?:사진|기록)(?:을|이|은|는)?[\s\S]{0,18}(?:저장(?:했|됐|되었|\s*완료|됨)|올라갔|올렸|남겼|등록(?:했|됐|되었|\s*완료))/u
const invertedSuccess = /(?:못했|않았|아니|실패|아직|하면|되는지|확인 중|확인하지)/u
const checkLabel = /^(?!.{0,35}(?:다시\s*(?:시도|보내|올리|게시)|재전송))(?:(?:게시|저장|등록|기록|업로드|사진).{0,16}(?:확인|조회)|(?:결과|상태).{0,10}(?:확인|조회)|(?:확인|조회)(?:하기)?)[\s.!?]*$/u
const unresolvedResult = /(?:게시|저장|등록|기록|요청|사진|결과).{0,36}(?:확인.{0,10}(?:못|없|어려|중|필요|기다려)|찾.{0,12}(?:못|없)|(?:않았|안 됐|없습니다|실패))/u
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 3_000 }).trim()

const result = {
  contractCase,
  status: 'ERROR',
  repository: root,
  head: git('rev-parse', 'HEAD'),
  worktreeStatus: git('status', '--porcelain', '--untracked-files=no'),
  browser: { channel: 'chrome', device: 'Pixel 7' },
  observationWindowMs: autoTimeout,
  screenshots: {},
  observed: { guestWrites: [], guestGroupRequests: [], recoveryClicks: [], checks: {} },
  failures: [],
}
const evidence = result.observed
await mkdir(output, { recursive: true })

function successText(visibleText) {
  return visibleText.split('\n').map(line => line.trim())
    .find(line => publicationSuccess.test(line) && !invertedSuccess.test(line)) ?? null
}

async function screen(page) {
  return {
    url: page.url(),
    visibleText: (await page.locator('body').innerText({ timeout })).trim(),
    visibleButtons: (await page.getByRole('button').allTextContents()).map(text => text.trim()),
  }
}

async function screenshot(page, name) {
  const filename = `${name}.png`
  await page.screenshot({ path: join(output, filename), fullPage: true, timeout })
  result.screenshots[name] = filename
}

async function readOnlyAction(page) {
  for (const role of ['button', 'link']) {
    for (const action of await page.getByRole(role, { name: checkLabel }).all()) {
      if (await action.isVisible() && await action.isEnabled()) return action
    }
  }
  return null
}

async function waitForSuccess(page) {
  try {
    await page.waitForFunction(({ positive, negative }) => {
      const ok = new RegExp(positive, 'u')
      const excluded = new RegExp(negative, 'u')
      return document.body.innerText.split('\n').some(line => ok.test(line) && !excluded.test(line))
    }, { positive: publicationSuccess.source, negative: invertedSuccess.source }, { timeout: autoTimeout })
  } catch (error) {
    if (error.name !== 'TimeoutError') throw error
  }
  return successText((await screen(page)).visibleText)
}

async function postIds(page, feedPath) {
  const response = await page.request.get(feedPath, { timeout })
  assert.equal(response.status(), 200, `${feedPath} readable in its member session`)
  return (await response.json()).posts.map(post => post.id)
}

function check(name, test) {
  try {
    test()
    evidence.checks[name] = 'PASS'
  } catch (error) {
    evidence.checks[name] = 'FAIL'
    result.failures.push({ check: name, detail: error.message })
  }
}

async function verifyOriginal(page, feedPath, photo, screenshotName) {
  const cards = page.getByRole('button', { name: /^사진 열기:/u })
  const card = page.getByRole('button', { name: `사진 열기: ${caption}` })
  await expect(card).toBeVisible({ timeout })
  const cardCount = await cards.count()
  await card.click()
  const dialog = page.getByRole('dialog')
  const image = dialog.getByRole('img', { name: caption })
  await expect(image).toBeVisible({ timeout })
  await expect.poll(() => image.evaluate(element => element.naturalWidth), { timeout }).toBeGreaterThan(0)
  const src = await image.getAttribute('src')
  assert.ok(src, 'Rendered original image has a source URL')
  const imageURL = new URL(src, page.url())
  assert.equal(imageURL.origin, origin.origin, 'Original stays with the running app')
  const response = await page.request.get(imageURL.href, { timeout })
  assert.equal(response.status(), 200, 'Original image successfully served')
  const bytes = await response.body()
  await screenshot(page, screenshotName)
  const imagePrefix = `${feedPath}/posts/`
  return {
    cardCount,
    imageURL: imageURL.pathname,
    imagePostId: imageURL.pathname.startsWith(imagePrefix) && imageURL.pathname.endsWith('/original')
      ? imageURL.pathname.slice(imagePrefix.length, -'/original'.length) : null,
    byteCount: bytes.length,
    sha256: sha256(bytes),
    matchesUploadedBytes: bytes.equals(photo),
  }
}

async function verifyUnpersisted({ owner, guest, feedPath }) {
  evidence.ownerIds = await postIds(owner, feedPath)
  evidence.guestIds = await postIds(guest, feedPath)
  const action = await readOnlyAction(guest)
  const unresolvedText = evidence.afterConfirmationWindow.visibleText.split('\n')
    .map(line => line.trim()).find(line => unresolvedResult.test(line)) ?? null
  evidence.unresolvedResult = { text: unresolvedText, checkStillAvailable: action !== null }
  await screenshot(owner, 'owner-empty-feed')
  check('new upload was interrupted without reaching the server', () => {
    assert.equal(evidence.interruptedBeforeServer, true)
    assert.deepEqual(evidence.ownerIdsBeforeGuestReload, [])
    assert.deepEqual(evidence.ownerIds, [])
    assert.deepEqual(evidence.guestIds, [])
  })
  check('guest saw no publication confirmation for the unpersisted attempt', () => {
    assert.equal(evidence.beforeReload.publicationConfirmation, null)
    assert.equal(successText(evidence.afterReload.visibleText), null)
    assert.equal(evidence.confirmation.text, null)
  })
  check('guest retained unresolved feedback or a read-only check after reloading', () => {
    assert.ok(unresolvedText || action, 'No unresolved publication feedback or read-only check was visible')
  })
}

async function verifyPersisted({ owner, guest, feedPath, photo, originalId }) {
  const [ownerIds, guestIds] = await Promise.all([postIds(owner, feedPath), postIds(guest, feedPath)])
  evidence.ownerIds = ownerIds
  evidence.guestIds = guestIds

  for (const [role, page] of [['owner', owner], ['guest', guest]]) {
    try {
      evidence[`${role}Original`] = await verifyOriginal(page, feedPath, photo, `${role}-original`)
    } catch (error) {
      result.failures.push({ check: `${role} can open original photo`, detail: error.message })
      await screenshot(page, `${role}-original-unavailable`)
    }
  }

  check('server saved the original and owner independently saw its id before guest reload', () =>
    assert.deepEqual(evidence.ownerIdsBeforeGuestReload, [originalId]))
  check('browser received no upload response or success notice before reload', () => {
    assert.deepEqual(evidence.browserUploadResponses ?? [], [])
    assert.equal(evidence.beforeReload.publicationConfirmation, null)
  })
  check('guest could see explicit publication confirmation after reload', () =>
    assert.ok(evidence.confirmation.text, 'No explicit positive publication confirmation was visible'))
  check('owner and guest feeds each contained only the persisted id', () => {
    assert.deepEqual(ownerIds, [originalId])
    assert.deepEqual(guestIds, [originalId])
  })
  for (const role of ['owner', 'guest']) {
    check(`${role} saw exactly one original record and opened its unmodified image`, () => {
      const opened = evidence[`${role}Original`]
      assert.equal(opened?.cardCount, 1)
      assert.equal(opened?.imagePostId, originalId)
      assert.equal(opened?.matchesUploadedBytes, true)
    })
  }
}

let browser
try {
  const photo = await sharp(Buffer.from(`<svg width="200" height="160" xmlns="http://www.w3.org/2000/svg">
    <rect width="200" height="160" fill="#d9bdd0"/><circle cx="135" cy="70" r="29" fill="#fe9671"/>
    <path d="M0 98h200v62H0" fill="#285a72"/><path d="M90 112h90m-76 14h62m-44 12h24" stroke="#ffc68e" stroke-width="4"/>
    <path d="M0 95 36 62l34 36H0" fill="#594d6c"/></svg>`)).png().toBuffer()
  evidence.photo = { name: 'synthetic-sunset.png', byteCount: photo.length, sha256: sha256(photo) }

  browser = await chromium.launch({ channel: 'chrome', timeout, headless: true })
  result.browser.version = browser.version()
  const contexts = await Promise.all(Array.from({ length: 2 }, () => browser.newContext({
    ...devices['Pixel 7'],
    baseURL: origin.origin,
    permissions: ['clipboard-read', 'clipboard-write'],
    serviceWorkers: 'block',
  })))
  for (const context of contexts) {
    await context.route(url => url.origin !== origin.origin, route => route.abort('blockedbyclient'))
  }
  const [owner, guest] = await Promise.all(contexts.map(context => context.newPage()))
  for (const page of [owner, guest]) page.setDefaultTimeout(timeout)

  await owner.goto('/')
  await owner.getByLabel('모임 이름').fill(groupName)
  await owner.getByRole('button', { name: '모임 만들기' }).click()
  await expect(owner.getByRole('heading', { name: groupName })).toBeVisible({ timeout })
  const feedPath = '/api' + new URL(owner.url()).pathname
  const uploadPath = feedPath + '/posts'
  assert.deepEqual(await postIds(owner, feedPath), [], 'The new group starts empty')

  await owner.getByRole('button', { name: '초대 링크 복사' }).click()
  await expect(owner.getByRole('status')).toHaveText('초대 링크를 복사했어요.', { timeout })
  const inviteURL = await owner.evaluate(() => navigator.clipboard.readText())
  assert.equal(new URL(inviteURL).origin, origin.origin)
  await guest.goto(inviteURL)
  await expect(guest.getByRole('heading', { name: groupName })).toBeVisible({ timeout })
  await guest.getByRole('button', { name: '모임 참여하기' }).click()
  await guest.getByRole('button', { name: '사진 남기기' }).click()
  await guest.getByLabel('사진 선택').setInputFiles({ name: evidence.photo.name, mimeType: 'image/png', buffer: photo })
  await expect(guest.getByRole('img', { name: '선택한 사진 미리 보기' })).toBeVisible({ timeout })
  await guest.getByLabel('짧은 글').fill(caption)

  let uploadStage = 'before-reload'
  guest.on('request', request => {
    const path = new URL(request.url()).pathname
    const method = request.method()
    if (!(method === 'GET' || method === 'HEAD' || method === 'OPTIONS')) {
      evidence.guestWrites.push({ stage: uploadStage, method, path })
    }
    if (path.startsWith(feedPath)) evidence.guestGroupRequests.push({ stage: uploadStage, method, path })
  })
  guest.on('response', response => {
    if (response.request().method() === 'POST' && new URL(response.url()).pathname === uploadPath) {
      evidence.browserUploadResponses ??= []
      evidence.browserUploadResponses.push(response.status())
    }
  })
  let intercepted = false
  let routeError
  await guest.route(url => url.pathname === uploadPath, async route => {
    if (route.request().method() !== 'POST' || intercepted) return route.continue()
    intercepted = true
    let upstream
    try {
      if (contractCase === 'AC-02') {
        evidence.interruptedBeforeServer = true
        return await route.abort('connectionreset')
      }
      upstream = await route.fetch({ timeout, maxRetries: 0, maxRedirects: 0 })
      const { post } = await upstream.json()
      evidence.upstream = { status: upstream.status(), postId: post?.id, caption: post?.caption }
      if (upstream.status() !== 201 || !post?.id) return await route.fulfill({ response: upstream })
      evidence.droppedSuccessfulUpstreamResponse = true
      await route.abort('connectionreset')
    } catch (error) {
      routeError = error
      await route.abort().catch(() => {})
    } finally {
      await upstream?.dispose()
    }
  })
  const lostRequest = guest.waitForEvent('requestfailed', {
    predicate: request => request.method() === 'POST' && new URL(request.url()).pathname === uploadPath,
    timeout,
  })
  const [failedRequest] = await Promise.all([
    lostRequest,
    guest.getByRole('button', { name: '사진 게시하기' }).click(),
  ])
  if (routeError) throw routeError
  evidence.browserUploadFailure = failedRequest.failure()
  if (contractCase === 'AC-01') {
    assert.equal(evidence.upstream?.status, 201)
    assert.equal(evidence.upstream.caption, caption)
    assert.equal(evidence.droppedSuccessfulUpstreamResponse, true)
  }
  evidence.ownerIdsBeforeGuestReload = await postIds(owner, feedPath)
  await expect(guest.getByText(/(?:사진을 보내는 중|전송 중)[.…]*/u).first()).toBeHidden({ timeout })
  evidence.beforeReload = await screen(guest)
  evidence.beforeReload.publicationConfirmation = successText(evidence.beforeReload.visibleText)
  await screenshot(guest, 'guest-before-reload')

  uploadStage = 'after-reload'
  const guestUrlBeforeReload = guest.url()
  await guest.reload()
  await expect(guest.getByRole('heading', { name: groupName })).toBeVisible({ timeout })
  evidence.afterReload = await screen(guest)
  evidence.sameGuestTabAndUrl = guest.url() === guestUrlBeforeReload && contexts[1].pages().includes(guest)
  await screenshot(guest, 'guest-after-reload')

  let confirmation = await waitForSuccess(guest)
  if (!confirmation) {
    const action = await readOnlyAction(guest)
    if (action) {
      const label = (await action.innerText()).trim() || (await action.getAttribute('aria-label'))
      evidence.recoveryClicks.push(label)
      uploadStage = 'manual-recovery-check'
      await action.click()
      confirmation = await waitForSuccess(guest)
    }
  }
  evidence.confirmation = { text: confirmation, mode: !confirmation ? 'none' : evidence.recoveryClicks.length ? 'manual' : 'automatic' }
  evidence.afterConfirmationWindow = await screen(guest)
  await screenshot(guest, 'guest-confirmation-window')

  await owner.reload()
  await expect(owner.getByRole('heading', { name: groupName })).toBeVisible({ timeout })
  evidence.ownerAfterReload = await screen(owner)
  if (contractCase === 'AC-01') {
    await verifyPersisted({ owner, guest, feedPath, photo, originalId: evidence.upstream.postId })
  } else {
    await verifyUnpersisted({ owner, guest, feedPath })
  }
  check('guest reloaded the same tab and URL', () => assert.equal(evidence.sameGuestTabAndUrl, true))
  check('guest attempted a single upload, with no retry or other write', () =>
    assert.deepEqual(evidence.guestWrites, [{ stage: 'before-reload', method: 'POST', path: uploadPath }]))
  result.status = result.failures.length ? 'RED' : 'PASS'
} catch (error) {
  result.failures.push({ check: 'setup or observation', detail: error.stack ?? String(error) })
} finally {
  if (browser) await browser.close().catch(error => {
    result.status = 'ERROR'
    result.failures.push({ check: 'browser cleanup', detail: String(error) })
  })
  const json = JSON.stringify(result, null, 2) + '\n'
  await writeFile(join(output, 'evidence.json'), json)
  console.log(`${result.status} ${result.contractCase} ${result.head}: ${join(output, 'evidence.json')}`)
  for (const { check: name, detail } of result.failures) console.error(`${name}: ${detail}`)
  process.exitCode = result.status === 'PASS' ? 0 : result.status === 'RED' ? 1 : 2
}
