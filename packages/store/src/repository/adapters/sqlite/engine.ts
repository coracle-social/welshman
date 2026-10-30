import {equals, now, pushToMapKey} from "@welshman/lib"
import type {Maybe} from "@welshman/lib"
import {DELETE, compareEventsDesc, getAddress, getExpiration, isReplaceable} from "@welshman/util"
import type {Filter, TrustedEvent} from "@welshman/util"
import type {DeleteRecord, QueryOptions} from "../../core.js"

export type SqlValue = string | number | null | Uint8Array

/** The synchronous slice of a SQLite connection the engine needs, so any binding can back it. */
export interface SqliteDatabase {
  exec(sql: string): void
  run(sql: string, params?: SqlValue[]): void
  all<T>(sql: string, params?: SqlValue[]): T[]
  /** Define a deterministic SQL function of one argument on this connection. */
  define(name: string, f: (value: SqlValue) => SqlValue): void
}

/** One step of a write batch. A publish carries whether its signature was checked. */
export type WriteOp =
  | ["publish", TrustedEvent, boolean]
  | ["remove", string]
  | ["track", string, string]
  | ["untrack", string, string]

/** An event as stored, and whether its signature was checked before it was. */
export type StoredEvent = {
  json: string
  verified: boolean
}

/** A change to the deletes, which a client mirroring `DeleteIndex` applies in order. */
export type DeleteChange = ["add", string, DeleteRecord] | ["withdraw", string]

/** What a batch changed, with `restored` carrying the events the caller didn't pass in. */
export type WriteResult = {
  added: string[]
  restored: StoredEvent[]
  relays: [string, string[]][]
  removed: string[]
  deletes: DeleteChange[]
}

/** Events as stored, with every relay each was seen on. */
export type QueryResult = {
  events: StoredEvent[]
  relays: [string, string[]][]
}

type EventRow = {
  id: string
  pubkey: string
  kind: number
  created_at: number
  address: Maybe<string>
  current: number
  replaced: Maybe<string>
  verified: number
  json: string
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  pubkey TEXT NOT NULL,
  kind INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  address TEXT,
  current INTEGER NOT NULL,
  replaced TEXT,
  expires_at INTEGER,
  verified INTEGER NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_created_at ON events (created_at, id);
CREATE INDEX IF NOT EXISTS events_kind ON events (kind, created_at);
CREATE INDEX IF NOT EXISTS events_pubkey ON events (pubkey, kind, created_at);
CREATE INDEX IF NOT EXISTS events_address ON events (address, current);
CREATE INDEX IF NOT EXISTS events_expires_at ON events (expires_at) WHERE expires_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS tags (
  event_id TEXT NOT NULL,
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tags_value ON tags (name, value, created_at);
CREATE INDEX IF NOT EXISTS tags_event_id ON tags (event_id);
CREATE TABLE IF NOT EXISTS deletes (
  key TEXT NOT NULL,
  id TEXT NOT NULL,
  pubkey TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS deletes_key ON deletes (key);
CREATE INDEX IF NOT EXISTS deletes_id ON deletes (id);
CREATE TABLE IF NOT EXISTS relays (
  event_id TEXT NOT NULL,
  url TEXT NOT NULL,
  PRIMARY KEY (event_id, url)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS relays_url ON relays (url, event_id);
`

// Lists bind as one json parameter, so a statement's text depends only on the filter's shape
const json = (values: unknown[]) => JSON.stringify(values)

const IN = "(SELECT value FROM json_each(?))"

const NOT_DELETED = `
  NOT EXISTS (SELECT 1 FROM deletes d WHERE d.key = e.id AND d.pubkey = e.pubkey)
  AND NOT EXISTS (
    SELECT 1 FROM deletes d WHERE d.key = e.address AND d.pubkey = e.pubkey AND d.created_at > e.created_at
  )`

const NOT_EXPIRED = "(e.expires_at IS NULL OR e.expires_at >= ?)"

const VISIBLE = `e.current = 1 AND ${NOT_DELETED} AND ${NOT_EXPIRED}`

// The same event can come back serialized with its keys in another order
const isSameJson = (a: string, b: string) => a === b || equals(JSON.parse(a), JSON.parse(b))

const toStored = (row: {json: string; verified: number}): StoredEvent => ({
  json: row.json,
  verified: row.verified === 1,
})

/** What a batch has changed so far, with a later change to an event overriding an earlier one. */
class BatchChanges {
  // Each event added, with what's stored for it when the caller didn't hand it in
  added = new Map<string, Maybe<StoredEvent>>()
  removed = new Set<string>()
  deletes: DeleteChange[] = []

  add = (id: string, restored?: StoredEvent) => {
    this.added.set(id, restored)
    this.removed.delete(id)
  }

  remove = (id: string) => {
    this.removed.add(id)
    this.added.delete(id)
  }
}

/** The repository's semantics in SQL, answering every query as `MemoryRepository` does. */
export class SqliteEngine {
  constructor(readonly db: SqliteDatabase) {
    // SQLite's lower() folds only ASCII, so search lowers content the way matchFilter does
    db.define("unicode_lower", value => (typeof value === "string" ? value.toLowerCase() : value))
  }

  migrate = () => this.db.exec(SCHEMA)

  // Reads

  query = (filters: Filter[], options: QueryOptions = {}): QueryResult => {
    const rows = new Map<string, {id: string; created_at: number; verified: number; json: string}>()

    for (const filter of filters) {
      for (const row of this.selectFilter<{
        id: string
        created_at: number
        verified: number
        json: string
      }>(filter, options, "e.id, e.created_at, e.verified, e.json")) {
        rows.set(row.id, row)
      }
    }

    const sorted = Array.from(rows.values()).sort(compareEventsDesc)

    return {
      events: sorted.map(toStored),
      relays: this.getRelays(sorted.map(row => row.id)),
    }
  }

  count = (filters: Filter[], options: QueryOptions = {}) => {
    const ids = new Set<string>()

    for (const filter of filters) {
      for (const row of this.selectFilter<{id: string}>(filter, options, "e.id")) {
        ids.add(row.id)
      }
    }

    return ids.size
  }

  countTags = (name: string): [string, number][] =>
    this.db
      .all<{value: string; count: number}>(
        `SELECT t.value, COUNT(DISTINCT t.event_id) AS count FROM tags t
         JOIN events e ON e.id = t.event_id
         WHERE t.name = ? AND ${VISIBLE}
         GROUP BY t.value`,
        [name, now()],
      )
      .map(({value, count}) => [value, count])

  getEvent = (idOrAddress: string): QueryResult => {
    const row = this.getRow(idOrAddress)

    return row
      ? {events: [toStored(row)], relays: this.getRelays([row.id])}
      : {events: [], relays: []}
  }

  getDeletes = () =>
    this.db
      .all<DeleteRecord & {key: string}>("SELECT key, id, pubkey, created_at FROM deletes")
      .map(({key, ...record}): [string, DeleteRecord] => [key, record])

  // Writes

  write = (ops: WriteOp[]): WriteResult =>
    this.batch(changes => {
      for (const op of ops) {
        switch (op[0]) {
          case "publish":
            this.publish(op[1], op[2], changes)
            break
          case "remove":
            this.remove(op[1], changes)
            break
          case "track":
            this.db.run("INSERT OR IGNORE INTO relays (event_id, url) VALUES (?, ?)", [
              op[1],
              op[2],
            ])
            break
          case "untrack":
            this.db.run("DELETE FROM relays WHERE event_id = ? AND url = ?", [op[1], op[2]])
            break
        }
      }
    })

  /** Drop every event matching `filters` outright, with nothing restored in its place. */
  evict = (filters: Filter[]): WriteResult =>
    this.batch(changes => {
      const options = {includeDeleted: true, includeExpired: true}

      for (const filter of filters) {
        for (const {id} of this.selectFilter<{id: string}>(filter, options, "e.id", true)) {
          this.evictEvent(id, changes)
        }
      }
    })

  /** Drop what has expired and provenance left without an event, which only grow otherwise. */
  prune = (): WriteResult =>
    this.batch(changes => {
      const expired = this.db.all<{id: string}>(
        "SELECT id FROM events WHERE expires_at IS NOT NULL AND expires_at < ?",
        [now()],
      )

      for (const {id} of expired) {
        this.evictEvent(id, changes)
      }

      this.db.run("DELETE FROM relays WHERE event_id NOT IN (SELECT id FROM events)")
    })

  clear = () =>
    this.transaction(() => {
      for (const table of ["events", "tags", "deletes", "relays"]) {
        this.db.run(`DELETE FROM ${table}`)
      }
    })

  // Utilities

  private transaction = (f: () => void) => {
    this.db.exec("BEGIN")

    try {
      f()
      this.db.exec("COMMIT")
    } catch (e) {
      this.db.exec("ROLLBACK")
      throw e
    }
  }

  // Run `f` in a transaction, reporting anything added but hidden by the end of it as removed
  private batch = (f: (changes: BatchChanges) => void): WriteResult => {
    const changes = new BatchChanges()

    this.transaction(() => {
      f(changes)

      for (const id of Array.from(changes.added.keys())) {
        if (!this.isVisible(id)) {
          changes.remove(id)
        }
      }
    })

    const result: WriteResult = {
      added: [],
      restored: [],
      relays: this.getRelays(Array.from(changes.added.keys())),
      removed: Array.from(changes.removed),
      deletes: changes.deletes,
    }

    for (const [id, restored] of changes.added) {
      if (restored) {
        result.restored.push(restored)
      } else {
        result.added.push(id)
      }
    }

    return result
  }

  private selectFilter = <T>(
    filter: Filter,
    {includeDeleted, includeExpired, relay}: QueryOptions,
    columns: string,
    // Evicting reaches superseded versions too, and isn't paged
    evicting = false,
  ) => {
    const where: string[] = []
    const params: SqlValue[] = []

    // A superseded version is only reachable by id, as in MemoryRepository's indexes
    if (filter.ids) {
      where.push(`e.id IN ${IN}`)
      params.push(json(filter.ids))
    } else if (!evicting) {
      where.push("e.current = 1")
    }

    if (filter.authors) {
      where.push(`e.pubkey IN ${IN}`)
      params.push(json(filter.authors))
    }

    if (filter.kinds) {
      where.push(`e.kind IN ${IN}`)
      params.push(json(filter.kinds))
    }

    if (filter.since !== undefined) {
      where.push("e.created_at >= ?")
      params.push(filter.since)
    }

    if (filter.until !== undefined) {
      where.push("e.created_at <= ?")
      params.push(filter.until)
    }

    for (const [key, values] of Object.entries(filter)) {
      if (key.startsWith("#") && key.length === 2 && Array.isArray(values)) {
        where.push(`e.id IN (SELECT event_id FROM tags WHERE name = ? AND value IN ${IN})`)
        params.push(key[1], json(values))
      }
    }

    // As in matchFilter, only the first term counts
    if (filter.search) {
      where.push("instr(unicode_lower(json_extract(e.json, '$.content')), ?) > 0")
      params.push(filter.search.toLowerCase().split(/\s+/g)[0])
    }

    if (!includeDeleted) {
      where.push(NOT_DELETED)
    }

    if (!includeExpired) {
      where.push(NOT_EXPIRED)
      params.push(now())
    }

    if (relay) {
      where.push("EXISTS (SELECT 1 FROM relays r WHERE r.event_id = e.id AND r.url = ?)")
      params.push(relay)
    }

    let sql = `SELECT ${columns} FROM events e WHERE ${where.join(" AND ") || "1"}`

    sql += " ORDER BY e.created_at DESC, e.id DESC"

    if (!evicting && filter.limit !== undefined) {
      sql += " LIMIT ?"
      params.push(filter.limit)
    }

    return this.db.all<T>(sql, params)
  }

  private getRelays = (ids: string[]): [string, string[]][] => {
    const relaysById = new Map<string, string[]>()

    if (ids.length > 0) {
      const rows = this.db.all<{event_id: string; url: string}>(
        `SELECT event_id, url FROM relays WHERE event_id IN ${IN}`,
        [json(ids)],
      )

      for (const {event_id, url} of rows) {
        pushToMapKey(relaysById, event_id, url)
      }
    }

    return Array.from(relaysById.entries())
  }

  private getRow = (idOrAddress: string): Maybe<EventRow> => {
    const [row] = idOrAddress.includes(":")
      ? this.db.all<EventRow>("SELECT * FROM events WHERE address = ? AND current = 1", [
          idOrAddress,
        ])
      : this.db.all<EventRow>("SELECT * FROM events WHERE id = ?", [idOrAddress])

    return row
  }

  private isVisible = (id: string) =>
    this.db.all(`SELECT 1 FROM events e WHERE e.id = ? AND ${VISIBLE}`, [id, now()]).length > 0

  private isDeleted = (id: string) =>
    this.db.all(`SELECT 1 FROM events e WHERE e.id = ? AND NOT (${NOT_DELETED})`, [id]).length > 0

  private addDelete = (event: TrustedEvent, key: string, changes: BatchChanges) => {
    const record = {id: event.id, pubkey: event.pubkey, created_at: event.created_at}

    this.db.run("INSERT INTO deletes (key, id, pubkey, created_at) VALUES (?, ?, ?, ?)", [
      key,
      record.id,
      record.pubkey,
      record.created_at,
    ])

    changes.deletes.push(["add", key, record])
  }

  private drop = (id: string, changes: BatchChanges) => {
    this.db.run("DELETE FROM events WHERE id = ?", [id])
    this.db.run("DELETE FROM tags WHERE event_id = ?", [id])
    this.db.run("DELETE FROM relays WHERE event_id = ?", [id])
    this.db.run("DELETE FROM deletes WHERE id = ?", [id])
    changes.deletes.push(["withdraw", id])
  }

  // Drop an event with nothing restored, taking a current version's kept-back one with it
  private evictEvent = (id: string, changes: BatchChanges) => {
    const row = this.getRow(id)

    if (row) {
      const hidden = this.hiddenBy(row.id)

      this.drop(row.id, changes)

      // A superseded version was already hidden from readers
      if (row.current) {
        changes.remove(row.id)

        if (row.replaced) {
          this.drop(row.replaced, changes)
        }
      }

      this.uncover(hidden, changes)
    }
  }

  // The events hidden by deletes that `id` asserted, each once even if named twice
  private hiddenBy = (id: string) => {
    const hidden = new Map<string, EventRow>()

    for (const {key} of this.db.all<{key: string}>("SELECT key FROM deletes WHERE id = ?", [id])) {
      const target = this.getRow(key)

      if (target && !this.isVisible(target.id)) {
        hidden.set(target.id, target)
      }
    }

    return hidden
  }

  private uncover = (hidden: Map<string, EventRow>, changes: BatchChanges) => {
    for (const target of hidden.values()) {
      if (this.isVisible(target.id)) {
        changes.add(target.id, toStored(target))
      }
    }
  }

  private publish = (event: TrustedEvent, verified: boolean, changes: BatchChanges) => {
    // One malformed event mustn't take the rest of its batch down with it
    if (!event?.id) {
      console.warn("Attempted to publish invalid event to repository", event)

      return
    }

    const eventJson = JSON.stringify(event)
    const [existing] = this.db.all<{json: string; verified: number}>(
      "SELECT json, verified FROM events WHERE id = ?",
      [event.id],
    )

    // An event we hold can come back changed, most often an unsigned one carrying its signature
    if (existing) {
      if (!isSameJson(existing.json, eventJson)) {
        this.db.run("UPDATE events SET json = ?, verified = ? WHERE id = ?", [
          eventJson,
          verified ? 1 : 0,
          event.id,
        ])
        changes.add(event.id)
      } else if (verified && !existing.verified) {
        this.db.run("UPDATE events SET verified = 1 WHERE id = ?", [event.id])
      }

      return
    }

    const address = isReplaceable(event) ? getAddress(event) : undefined
    const [duplicate] = address
      ? this.db.all<EventRow>("SELECT * FROM events WHERE address = ? AND current = 1", [address])
      : []

    if (duplicate) {
      if (event.created_at < duplicate.created_at) {
        return
      }

      // Keep one version back, so removing this one can restore it; anything older goes
      if (duplicate.replaced) {
        this.drop(duplicate.replaced, changes)
      }

      this.addDelete(event, duplicate.id, changes)
      this.db.run("UPDATE events SET current = 0 WHERE id = ?", [duplicate.id])
      changes.remove(duplicate.id)
    }

    this.db.run(
      `INSERT INTO events (id, pubkey, kind, created_at, address, current, replaced, expires_at, verified, json)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      [
        event.id,
        event.pubkey,
        event.kind,
        event.created_at,
        address ?? null,
        duplicate?.id ?? null,
        getExpiration(event) ?? null,
        verified ? 1 : 0,
        eventJson,
      ],
    )

    // As in MemoryRepository and matchFilter, a tag without a value has nothing to match
    for (const [name, value] of event.tags) {
      if (name?.length === 1 && value !== undefined) {
        this.db.run("INSERT INTO tags (event_id, name, value, created_at) VALUES (?, ?, ?, ?)", [
          event.id,
          name,
          value,
          event.created_at,
        ])

        if (event.kind === DELETE && ["a", "e"].includes(name) && value) {
          this.addDelete(event, value, changes)

          const target = this.getRow(value)

          if (target && this.isDeleted(target.id)) {
            changes.remove(target.id)
          }
        }
      }
    }

    changes.add(event.id)
  }

  private remove = (idOrAddress: string, changes: BatchChanges) => {
    const row = this.getRow(idOrAddress)

    if (row) {
      const hidden = this.hiddenBy(row.id)

      this.drop(row.id, changes)
      changes.remove(row.id)

      if (row.current && row.replaced) {
        this.db.run("UPDATE events SET current = 1 WHERE id = ?", [row.replaced])
      }

      this.uncover(hidden, changes)
    }
  }
}
