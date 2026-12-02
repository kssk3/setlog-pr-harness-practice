'use client'

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  MAX_CAPTION_LENGTH, MAX_GROUP_NAME_LENGTH, MAX_IMAGE_BYTES,
  type Group, type Post,
} from '../lib/model'
import { publicationResult, type PublishOutcome } from '../lib/publication'

type Failure = { code?: string; message?: string }
type HomeData = { groups: Group[] }
type InviteData = { name: string; joined: boolean }
type FeedData = { group: Group; posts: Post[] }

class ResponseError extends Error {
  constructor(message: string, public status: number) {
    super(message)
  }
}

async function exchange<T>(url: string, input?: FormData | object): Promise<T> {
  const response = await fetch(url, input instanceof FormData ? { method: 'POST', body: input } : input ? {
    method: 'POST',
    body: JSON.stringify(input),
    headers: { 'Content-Type': 'application/json' },
  } : undefined)
  const payload = await response.json() as T & Failure
  if (!response.ok) throw new ResponseError(payload.message ?? '요청을 다시 시도해 주세요.', response.status)
  return payload
}

function changeMembership<T>(url: string, input: object) {
  // Wait for the first response to install its session cookie before another tab writes.
  return navigator.locks.request('setlog-c-membership', () => exchange<T>(url, input))
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof ResponseError ? error.message : fallback
}

function useResource<T>(url: string) {
  const [value, setValue] = useState<T>()
  const [error, setError] = useState<unknown>()
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let active = true
    exchange<T>(url).then(
      data => { if (active) setValue(data) },
      failure => { if (active) setError(failure) },
    )
    return () => { active = false }
  }, [url, revision])
  return {
    value, error,
    retry() {
      setError(undefined)
      setRevision(last => last + 1)
    },
  }
}

function Frame({ children }: { children: ReactNode }) {
  return <>
    <header className="site-header">
      <a className="brand" href="/" aria-label="셀로그 홈"><span className="brand-mark" aria-hidden="true" />셀로그</a>
      <a className="top-link" href="/">내 모임</a>
    </header>
    {children}
  </>
}

function Cover({ children }: { children: ReactNode }) {
  return <main className="cover-layout">
    <div className="cover-image"><img src="/images/cover.jpg" alt="" /></div>
    <section className="cover-panel">{children}</section>
  </main>
}

function Home() {
  const resource = useResource<HomeData>('/api/groups')
  const [name, setName] = useState('')
  const [creating, setCreating] = useState(false)
  const [problem, setProblem] = useState('')

  async function create(event: FormEvent) {
    event.preventDefault()
    setCreating(true)
    setProblem('')
    try {
      const { group } = await changeMembership<{ group: Group }>('/api/groups', { name })
      window.location.assign('/groups/' + group.id)
    } catch (error) {
      setProblem(errorMessage(error, '모임을 만들지 못했어요. 다시 시도해 주세요.'))
      setCreating(false)
    }
  }

  return <Cover>
    <h1>오늘을 한 장씩.</h1>
    <p className="lede">모임을 만들고 친구에게 초대 링크를 보내세요. 같이 남긴 사진을 한곳에서 볼 수 있어요.</p>
    <form className="create-form" onSubmit={create}>
      <label htmlFor="group-name">모임 이름</label>
      <input id="group-name" name="group-name" maxLength={MAX_GROUP_NAME_LENGTH}
        value={name} onChange={event => setName(event.target.value)} placeholder="예: 토요일 산책" required />
      {problem && <p className="form-error" role="alert">{problem}</p>}
      <button className="primary" disabled={creating || !name.trim() || !resource.value}>
        {creating ? '만드는 중…' : '모임 만들기'}
      </button>
    </form>
    {resource.error ? <RequestProblem retry={resource.retry} /> : null}
    {!resource.value && !resource.error ? <p className="muted" role="status">내 모임을 불러오는 중…</p> : null}
    {resource.value && resource.value.groups.length > 0 ? <section className="my-groups">
      <h2>내 모임</h2>
      <ul>{resource.value.groups.map(group =>
        <li key={group.id}><a href={'/groups/' + group.id}>{group.name}<span aria-hidden="true">↗</span></a></li>,
      )}</ul>
    </section> : null}
  </Cover>
}

function RequestProblem({ retry }: { retry: () => void }) {
  return <div className="request-problem">
    <p role="alert">지금 정보를 불러올 수 없어요.</p>
    <button className="secondary" onClick={retry}>다시 불러오기</button>
  </div>
}

function Invitation({ token }: { token: string }) {
  const url = '/api/invites/' + encodeURIComponent(token)
  const resource = useResource<InviteData>(url)
  const [joining, setJoining] = useState(false)
  const [problem, setProblem] = useState('')

  async function join() {
    setJoining(true)
    setProblem('')
    try {
      const { groupId } = await changeMembership<{ groupId: string }>(url, {})
      window.location.assign('/groups/' + groupId)
    } catch (error) {
      setProblem(errorMessage(error, '참여 여부를 확인하지 못했어요. 다시 시도해 주세요.'))
      setJoining(false)
    }
  }

  return <Cover>
    {resource.error instanceof ResponseError && resource.error.status === 404 ? <>
      <h1>초대 링크를 찾을 수 없어요.</h1>
      <p className="lede">친구에게 초대 링크를 다시 받아 열어 주세요.</p>
      <a className="secondary action-link" href="/">내 모임으로</a>
    </> : resource.error ? <RequestProblem retry={resource.retry} /> :
      resource.value ? <>
        <p className="muted invitation-label">{resource.value.joined ? '참여한 모임' : '모임 초대'}</p>
        <h1>{resource.value.name}</h1>
        <p className="lede">{resource.value.joined ? '같이 남긴 사진을 보러 갈까요?' : '참여하면 모임의 사진과 글을 보고, 내 사진도 남길 수 있어요.'}</p>
        {problem && <p className="form-error" role="alert">{problem}</p>}
        <button className="primary" onClick={join} disabled={joining}>
          {joining ? '여는 중…' : resource.value.joined ? '모임 열기' : '모임 참여하기'}
        </button>
      </> : <p role="status">초대 정보를 불러오는 중…</p>}
  </Cover>
}

function inviteLink(group: Group) {
  return new URL('/invite/' + group.inviteToken, window.location.origin).href
}

function postImage(groupId: string, postId: string) {
  return `/api/groups/${groupId}/posts/${postId}/original`
}

function isPost(post: Post | undefined): post is Post {
  return typeof post?.id === 'string'
    && typeof post.caption === 'string' && typeof post.createdAt === 'string'
}

function recoveryKey(groupId: string) {
  return 'setlog-c-unconfirmed:' + groupId
}

function readRecoveryIds(groupId: string): string[] {
  try {
    const ids: unknown = JSON.parse(sessionStorage.getItem(recoveryKey(groupId)) ?? '[]')
    if (Array.isArray(ids)) return ids.filter((id): id is string => typeof id === 'string')
  } catch {
    // Browsers may disable session storage. Posting still works in the current page.
  }
  return []
}

function trackRecovery(groupId: string, requestId: string, pending: boolean) {
  try {
    const ids = new Set(readRecoveryIds(groupId))
    if (pending) ids.add(requestId)
    else ids.delete(requestId)
    if (ids.size) sessionStorage.setItem(recoveryKey(groupId), JSON.stringify([...ids]))
    else sessionStorage.removeItem(recoveryKey(groupId))
  } catch {
    // Storage is only a same-tab recovery aid; the server remains authoritative.
  }
}

type Recovery = { requestId: string; saved?: Post }

function PublicationRecovery({ groupId, requestId, saved, onRecovered, onOpen }: Recovery & {
  groupId: string
  onRecovered: (post: Post) => void
  onOpen: (post: Post) => void
}) {
  const [checking, setChecking] = useState(false)

  async function checkPublication() {
    setChecking(true)
    try {
      const { post } = await exchange<{ post?: Post }>(
        `/api/groups/${groupId}/posts/requests/${encodeURIComponent(requestId)}`,
      )
      if (isPost(post)) {
        trackRecovery(groupId, requestId, false)
        onRecovered(post)
      }
    } catch {
      // The original attempt can still commit if no matching record is readable yet.
    } finally {
      setChecking(false)
    }
  }

  return <div className="feedback">
    <p role="status">{saved ? '사진을 게시했어요.' :
      checking ? '게시 결과를 확인하는 중이에요.' : '게시 결과를 확인하지 못했어요.'}</p>
    {saved ? <button type="button" className="secondary" onClick={() => onOpen(saved)}>게시한 사진 열기</button> : <>
      <p>사진을 다시 보내지 않고 저장 여부를 확인할 수 있어요.</p>
      <button type="button" className="secondary" disabled={checking} onClick={checkPublication}>게시 결과 확인</button>
    </>}
  </div>
}

function PhotoViewer({ post, groupId, close }: { post: Post; groupId: string; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    ref.current?.showModal()
  }, [])
  return <dialog ref={ref} className="viewer" onClose={close} aria-label="사진과 글">
    <div className="viewer-bar">
      <button className="secondary" onClick={() => ref.current?.close()}>사진 닫기</button>
    </div>
    <img src={postImage(groupId, post.id)} alt={post.caption} />
    <p>{post.caption}</p>
  </dialog>
}

function Feed({ groupId }: { groupId: string }) {
  const resource = useResource<FeedData>('/api/groups/' + encodeURIComponent(groupId))
  const [newPosts, setNewPosts] = useState<Post[]>([])
  const [recoveries, setRecoveries] = useState<Recovery[]>([])
  const [writing, setWriting] = useState(false)
  const [viewing, setViewing] = useState<Post>()
  const [notification, setNotification] = useState('')
  const [manualLink, setManualLink] = useState('')

  useEffect(() => {
    setRecoveries(readRecoveryIds(groupId).map(requestId => ({ requestId })))
  }, [groupId])

  function addPost(post: Post) {
    setNewPosts(last => [post, ...last.filter(item => item.id !== post.id)])
  }

  function completeRecovery(requestId: string, post: Post) {
    setRecoveries(last => last.map(recovery => recovery.requestId === requestId ? { requestId, saved: post } : recovery))
    addPost(post)
  }

  function clearRecoveryConfirmations() {
    setRecoveries(last => last.filter(recovery => !recovery.saved))
  }

  function startWriting() {
    clearRecoveryConfirmations()
    setNotification('')
    setWriting(true)
  }

  async function copyInvite(group: Group) {
    const link = inviteLink(group)
    try {
      await navigator.clipboard.writeText(link)
      setNotification('초대 링크를 복사했어요.')
      setManualLink('')
    } catch {
      setNotification('초대 링크를 직접 복사해 주세요.')
      setManualLink(link)
    }
  }

  if (resource.error) return <main className="feed-layout">
    {resource.error instanceof ResponseError && resource.error.status === 403 ? <>
      <h1>참여한 모임만 열 수 있어요.</h1>
      <p>친구에게 받은 초대 링크를 열고 참여해 주세요.</p>
      <a className="secondary action-link" href="/">내 모임으로</a>
    </> : <RequestProblem retry={resource.retry} />}
  </main>
  if (!resource.value) return <main className="feed-layout"><p role="status">모임을 불러오는 중…</p></main>

  const { group, posts } = resource.value
  const records = Array.from(new Map([...newPosts, ...posts].map(post => [post.id, post])).values())
  return <main className="feed-layout">
    <div className="feed-title">
      <h1>{group.name}</h1>
      <button className="secondary" onClick={() => copyInvite(group)}>초대 링크 복사</button>
    </div>
    {manualLink && <input aria-label="초대 링크" readOnly value={manualLink} onFocus={event => event.target.select()} />}
    {notification && <p className="notice" role="status">{notification}</p>}
    {recoveries.map(recovery => writing && recovery.saved ? null :
      <PublicationRecovery key={recovery.requestId} groupId={group.id} {...recovery}
        onRecovered={post => completeRecovery(recovery.requestId, post)} onOpen={setViewing} />)}
    {writing ? <Composer groupId={group.id} onClose={() => setWriting(false)} onPublished={post => {
      addPost(post)
      clearRecoveryConfirmations()
      setWriting(false)
      setNotification('사진을 게시했어요.')
    }} /> : <>
      <div className="feed-actions">
        <h2>같이 남긴 사진</h2>
        <button className="primary" onClick={startWriting}>사진 남기기</button>
      </div>
      {records.length === 0 ? <div className="empty-feed">
        <span className="empty-frame" aria-hidden="true" />
        <p>아직 남긴 사진이 없어요.</p>
      </div> : <ul className="photo-grid">{records.map(post =>
        <li key={post.id}>
          <button className="photo-card" onClick={() => setViewing(post)} aria-label={'사진 열기: ' + post.caption}>
            <img loading="lazy" src={postImage(group.id, post.id)} alt="" />
            <span>{post.caption}</span>
          </button>
        </li>,
      )}</ul>}
    </>}
    {viewing && <PhotoViewer post={viewing} groupId={group.id} close={() => setViewing(undefined)} />}
  </main>
}

type Attempt = { id: string; file: File; caption: string }
type EditPhase = 'editing' | 'sending' | 'failed' | 'pending'

function Composer({ groupId, onClose, onPublished }: { groupId: string; onClose: () => void; onPublished: (post: Post) => void }) {
  const [file, setFile] = useState<File>()
  const [preview, setPreview] = useState('')
  const [caption, setCaption] = useState('')
  const [problem, setProblem] = useState('')
  const [phase, setPhase] = useState<EditPhase>('editing')
  const attempt = useRef<Attempt | null>(null)
  const running = useRef(false)

  useEffect(() => {
    if (!file) return
    const url = URL.createObjectURL(file)
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  function selectPhoto(candidate?: File) {
    setProblem('')
    if (candidate && (candidate.size === 0 || candidate.size > MAX_IMAGE_BYTES)) {
      setProblem('8 MiB 이하의 사진을 선택해 주세요.')
      setFile(undefined)
      setPreview('')
      return
    }
    if (!candidate) setPreview('')
    setFile(candidate)
  }

  async function publish(event: FormEvent) {
    event.preventDefault()
    if (running.current || !file || !caption.trim()) return
    running.current = true
    const wasPending = phase === 'pending'
    const current = attempt.current ?? { id: crypto.randomUUID(), file, caption }
    attempt.current = current
    trackRecovery(groupId, current.id, true)
    setProblem('')
    setPhase('sending')

    let outcome: PublishOutcome = 'no_response'
    let saved: Post | undefined
    let message: string | undefined
    try {
      const data = new FormData()
      data.set('requestId', current.id)
      data.set('photo', current.file)
      data.set('caption', current.caption)
      const response = await fetch(`/api/groups/${groupId}/posts`, { method: 'POST', body: data })
      const payload = await response.json() as Failure & { post?: Post }
      if (response.ok && isPost(payload.post)) {
        outcome = 'confirmed'
        saved = payload.post
      } else if (response.status === 503 && payload.code === 'write_failed') {
        outcome = 'write_failed'
      } else if ((response.status === 422 && payload.code === 'invalid_input')
        || (response.status === 409 && payload.code === 'request_conflict')) {
        outcome = payload.code
        message = payload.message
      }
    } catch {
      // A dropped or unreadable response does not settle whether the post was stored.
    } finally {
      running.current = false
    }

    const result = publicationResult(wasPending, outcome)
    if (result !== 'pending') trackRecovery(groupId, current.id, false)
    if (result === 'posted' && saved) {
      onPublished(saved)
      return
    }
    if (result === 'editing') {
      attempt.current = null
      setProblem(message ?? '사진과 글을 확인한 뒤 다시 시도해 주세요.')
    }
    setPhase(result === 'posted' ? 'pending' : result)
  }

  const locked = phase !== 'editing'
  return <section className="composer">
    <h2>사진 남기기</h2>
    <form onSubmit={publish}>
      <label className="picker" htmlFor="photo">
        {preview ? <img src={preview} alt="선택한 사진 미리 보기" /> : null}
        <span>{preview ? '사진 바꾸기' : '사진 선택'}</span>
        <input id="photo" type="file" aria-label="사진 선택" accept="image/jpeg,image/png,image/webp"
          disabled={locked} onClick={event => { event.currentTarget.value = '' }}
          onChange={event => selectPhoto(event.currentTarget.files?.[0])} />
      </label>
      <p className="muted hint">JPG, PNG, WebP 한 장 · 최대 8 MiB</p>
      <label htmlFor="caption">짧은 글</label>
      <textarea id="caption" rows={3} maxLength={MAX_CAPTION_LENGTH} placeholder="오늘 기억하고 싶은 순간을 적어 보세요."
        value={caption} onChange={event => setCaption(event.target.value)} readOnly={locked} required />
      {problem && <p className="form-error" role="alert">{problem}</p>}
      {phase === 'sending' && <p className="notice" role="status">사진을 보내는 중이에요.</p>}
      {phase === 'pending' && <div className="feedback">
        <p role="status">게시 결과를 확인하지 못했어요.</p>
        <p>같은 요청으로 저장 여부를 확인할 수 있어요.</p>
      </div>}
      {phase === 'failed' && <div className="feedback failure">
        <p role="status">사진을 저장하지 못했어요.</p>
        <p>선택한 사진과 글을 그대로 다시 보낼 수 있어요.</p>
      </div>}
      <div className="composer-actions">
        {phase === 'editing' && <button type="button" className="secondary" onClick={onClose}>목록으로</button>}
        {phase === 'failed' && <button type="button" className="secondary" onClick={() => {
          attempt.current = null
          setPhase('editing')
        }}>내용 수정</button>}
        <button className="primary" disabled={!file || !caption.trim() || phase === 'sending'}>
          {phase === 'pending' ? '게시 결과 확인' : phase === 'failed' ? '같은 사진으로 다시 시도' :
            phase === 'sending' ? '전송 중…' : '사진 게시하기'}
        </button>
      </div>
    </form>
  </section>
}

export default function Setlog({ path }: { path: string[] }) {
  const [route, id] = path
  let content: ReactNode
  if (path.length === 0) content = <Home />
  else if (path.length === 2 && route === 'invite') content = <Invitation token={id} />
  else if (path.length === 2 && route === 'groups') content = <Feed groupId={id} />
  else content = <Cover><h1>페이지를 찾을 수 없어요.</h1><a className="secondary action-link" href="/">내 모임으로</a></Cover>
  return <Frame>{content}</Frame>
}
