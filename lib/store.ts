import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Group, Post } from './model.ts'

type StoredPhoto = { bytes: Buffer; mime: string }
type PublishResult =
  | { code: 'created' | 'existing'; post: Post }
  | { code: 'conflict' | 'write_failed' }

export class SetlogStore {
  private db: DatabaseSync
  private originals: string

  constructor(directory: string) {
    this.originals = join(directory, 'originals')
    mkdirSync(this.originals, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(directory, 'setlog.sqlite'))
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, invite_token TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS memberships (
        group_id TEXT REFERENCES groups(id), session_id TEXT,
        PRIMARY KEY (group_id, session_id)
      );
      CREATE TABLE IF NOT EXISTS posts (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL, session_id TEXT NOT NULL,
        request_id TEXT NOT NULL, fingerprint TEXT NOT NULL, caption TEXT NOT NULL,
        created_at TEXT NOT NULL, mime TEXT NOT NULL,
        FOREIGN KEY (group_id, session_id) REFERENCES memberships(group_id, session_id),
        UNIQUE(group_id, session_id, request_id)
      );
    `)
  }

  close() {
    this.db.close()
  }

  groups(sessionId: string) {
    return this.db.prepare(`
      SELECT g.id, g.name, g.invite_token AS inviteToken
      FROM groups g JOIN memberships m ON m.group_id = g.id
      WHERE m.session_id = ? ORDER BY g.name, g.id
    `).all(sessionId) as unknown as Group[]
  }

  createGroup(sessionId: string, name: string): Group {
    const group = { id: randomUUID(), name, inviteToken: randomUUID() }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('INSERT INTO groups VALUES (?, ?, ?)').run(group.id, group.name, group.inviteToken)
      this.joinGroup(sessionId, group.id)
      this.db.exec('COMMIT')
      return group
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  invite(token: string) {
    return this.db.prepare('SELECT id, name FROM groups WHERE invite_token = ?')
      .get(token) as Pick<Group, 'id' | 'name'> | undefined
  }

  joinGroup(sessionId: string, groupId: string) {
    this.db.prepare('INSERT OR IGNORE INTO memberships VALUES (?, ?)').run(groupId, sessionId)
  }

  group(sessionId: string, groupId: string) {
    return this.db.prepare(`
      SELECT g.id, g.name, g.invite_token AS inviteToken
      FROM groups g JOIN memberships m ON m.group_id = g.id
      WHERE g.id = ? AND m.session_id = ?
    `).get(groupId, sessionId) as Group | undefined
  }

  posts(groupId: string) {
    return this.db.prepare(`
      SELECT id, caption, created_at AS createdAt FROM posts
      WHERE group_id = ? ORDER BY created_at DESC, id
    `).all(groupId) as unknown as Post[]
  }

  publicationByRequest(sessionId: string, groupId: string, requestId: string) {
    return this.db.prepare(`
      SELECT id, caption, created_at AS createdAt FROM posts
      WHERE group_id = ? AND session_id = ? AND request_id = ?
    `).get(groupId, sessionId, requestId) as Post | undefined
  }

  original(groupId: string, postId: string): StoredPhoto | undefined {
    const record = this.db.prepare('SELECT mime FROM posts WHERE group_id = ? AND id = ?')
      .get(groupId, postId) as { mime: string } | undefined
    if (record) return { bytes: readFileSync(join(this.originals, postId)), mime: record.mime }
  }

  publish(sessionId: string, groupId: string, requestId: string, caption: string, photo: StoredPhoto): PublishResult {
    const fingerprint = createHash('sha256').update(JSON.stringify(caption)).update(photo.bytes).digest('hex')
    const post = { id: randomUUID(), caption, createdAt: new Date().toISOString() }
    const original = join(this.originals, post.id)
    const staging = original + '.part'
    let staged = false
    let renamed = false

    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.db.prepare(`
        SELECT id, caption, created_at AS createdAt, fingerprint
        FROM posts WHERE group_id = ? AND session_id = ? AND request_id = ?
      `).get(groupId, sessionId, requestId) as (Post & { fingerprint: string }) | undefined
      if (existing) {
        this.db.exec('COMMIT')
        if (fingerprint !== existing.fingerprint) return { code: 'conflict' }
        const { id, caption, createdAt } = existing
        return { code: 'existing', post: { id, caption, createdAt } }
      }

      staged = true
      writeFileSync(staging, photo.bytes, { flag: 'wx', mode: 0o600, flush: true })
      renameSync(staging, original)
      staged = false
      renamed = true
      this.db.prepare(`
        INSERT INTO posts (id, group_id, session_id, request_id, fingerprint, caption, created_at, mime)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(post.id, groupId, sessionId, requestId, fingerprint, caption, post.createdAt, photo.mime)
      this.db.exec('COMMIT')
      return { code: 'created', post }
    } catch {
      this.db.exec('ROLLBACK')

      // Cleanup is best effort. Membership-protected reads require a committed row.
      for (const file of [staged ? staging : undefined, renamed ? original : undefined]) {
        if (!file) continue
        try {
          rmSync(file, { force: true })
        } catch {
          // Keep the known rollback outcome even if cleanup also fails.
        }
      }
      return { code: 'write_failed' }
    }
  }
}
