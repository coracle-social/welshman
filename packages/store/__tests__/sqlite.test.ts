// @vitest-environment node
import {describe, it, expect, vi} from "vitest"
import {now, choice, range} from "@welshman/lib"
import {getAddress, makeEvent, verifiedSymbol, DELETE, MUTES} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {SqliteRepository} from "../src"
import type {SqliteEngine} from "../src"
import type {ExtendSqlite, RepositoryUpdate, SqliteConnection, SqliteRpc} from "../src"
import {engineConnection, makeEngine, makeSqliteRepository, spyConnection} from "./helpers/sqlite"

const randomHex = () =>
  Array.from(range(0, 64))
    .map(() => choice(Array.from("0123456789abcdef")))
    .join("")

const createEvent = (kind: number, extra = {}): TrustedEvent => ({
  ...makeEvent(kind),
  pubkey: randomHex(),
  id: randomHex(),
  sig: "fake",
  ...extra,
})

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value))

const URL = "wss://relay.example/"

describe("SqliteEngine", () => {
  it("keeps only one superseded version per address", async () => {
    const engine = makeEngine()
    const store = await makeSqliteRepository(engine)
    const pubkey = randomHex()
    const [v1, v2, v3] = [300, 200, 100].map(ago =>
      createEvent(MUTES, {pubkey, created_at: now() - ago}),
    )

    for (const event of [v1, v2, v3]) {
      await store.publish(event)
    }

    const ids = engine.db.all<{id: string}>("SELECT id FROM events").map(row => row.id)

    expect(ids.sort()).toEqual([v2.id, v3.id].sort())

    // What v1 asserted goes with it, and v2's delete of v1 stays, in the table and the mirror alike
    const reopened = await makeSqliteRepository(engine)

    expect(engine.db.all("SELECT 1 FROM deletes WHERE id = ?", [v1.id])).toEqual([])
    expect(store.isDeleted(v1)).toBe(true)
    expect(reopened.isDeleted(v1)).toBe(true)

    // The version kept back still comes back when the newest goes
    await store.removeEvent(v3.id)

    expect(plain(await store.getEvent(getAddress(v3)))).toEqual(v2)
  })

  it("prunes expired events and provenance left without an event", () => {
    const engine = makeEngine()
    const expired = createEvent(1, {tags: [["expiration", String(now() - 10)]]})
    const pending = createEvent(1, {tags: [["expiration", String(now() + 100)]]})

    engine.write([
      ["publish", expired],
      ["publish", pending],
      ["track", pending.id, URL],
      ["track", randomHex(), URL],
    ])
    engine.prune()

    const ids = engine.db.all<{id: string}>("SELECT id FROM events").map(row => row.id)
    const relays = engine.db.all<{event_id: string}>("SELECT event_id FROM relays")

    expect(ids).toEqual([pending.id])
    expect(relays.map(row => row.event_id)).toEqual([pending.id])
  })

  it("prunes the version an expired one kept back, so it can be stored again", async () => {
    const engine = makeEngine()
    const store = await makeSqliteRepository(engine)
    const pubkey = randomHex()
    const v1 = createEvent(MUTES, {pubkey, created_at: now() - 100})
    const v2 = createEvent(MUTES, {
      pubkey,
      created_at: now() - 50,
      tags: [["expiration", String(now() - 10)]],
    })

    await store.publish(v1)
    await store.publish(v2)

    // Another tab starting prunes, and this one hears what that dropped
    await makeSqliteRepository(engine)

    expect(engine.db.all("SELECT id FROM events")).toEqual([])
    await vi.waitFor(() => expect(store.isDeleted(v1)).toBe(false))
    expect(await store.publish(v1)).toBe(true)
    expect(plain(await store.getEvent(getAddress(v1)))).toEqual(v1)
  })

  it("prunes when a client starts", async () => {
    const engine = makeEngine()
    const expired = createEvent(1, {tags: [["expiration", String(now() - 10)]]})

    engine.write([["publish", expired]])

    const store = await makeSqliteRepository(engine)

    expect(await store.query([{ids: [expired.id]}], {includeExpired: true})).toEqual([])
  })
})

describe("SqliteRepository", () => {
  it("evicts matching events outright and reports them removed", async () => {
    const store = await makeSqliteRepository()
    const pubkey = randomHex()
    const older = createEvent(MUTES, {pubkey, created_at: now() - 100})
    const newer = createEvent(MUTES, {pubkey, created_at: now()})
    const note = createEvent(1)
    const updates: RepositoryUpdate[] = []

    await store.publish(older)
    await store.publish(newer)
    await store.publish(note)

    store.on("update", (update: RepositoryUpdate) => updates.push(update))

    await store.evict([{kinds: [MUTES]}])

    // Nothing comes back in place of an evicted version
    expect(await store.query([{kinds: [MUTES]}], {includeDeleted: true})).toEqual([])
    expect(await store.getEvent(older.id)).toBeUndefined()
    expect(plain(await store.query([{kinds: [1]}]))).toEqual([note])
    expect(updates).toEqual([{added: [], removed: new Set([newer.id])}])
  })

  it("evicts the version a current one kept back along with it", async () => {
    const engine = makeEngine()
    const store = await makeSqliteRepository(engine)
    const pubkey = randomHex()
    const v1 = createEvent(MUTES, {pubkey, created_at: now() - 100})
    const v2 = createEvent(MUTES, {pubkey, created_at: now()})

    await store.publish(v1)
    await store.publish(v2)
    await store.evict([{ids: [v2.id]}])

    expect(engine.db.all("SELECT id FROM events")).toEqual([])
    expect(await store.publish(v1)).toBe(true)
    expect(plain(await store.getEvent(getAddress(v1)))).toEqual(v1)
  })

  it("reports what an evicted delete was hiding", async () => {
    const store = await makeSqliteRepository()
    const note = createEvent(1)
    const deletion = createEvent(DELETE, {pubkey: note.pubkey, tags: [["e", note.id]]})
    const updates: RepositoryUpdate[] = []

    await store.publish(note)
    await store.publish(deletion)

    store.on("update", (update: RepositoryUpdate) => updates.push(update))

    await store.evict([{kinds: [DELETE]}])

    expect(store.isDeleted(note)).toBe(false)
    expect(plain(await store.query([{kinds: [1]}]))).toEqual([note])
    expect(plain(updates)).toEqual(plain([{added: [note], removed: new Set([deletion.id])}]))
  })

  it("reports an event removed and published again in one batch as added", async () => {
    const store = await SqliteRepository.open({connection: engineConnection()})
    const event = createEvent(1)
    const updates: RepositoryUpdate[] = []

    store.publish(event)
    await store.pendingWrites()
    store.on("update", (update: RepositoryUpdate) => updates.push(update))

    const removed = store.removeEvent(event.id)
    const published = store.publish(event)

    await store.pendingWrites()
    await removed

    expect(await published).toBe(true)
    expect(updates).toEqual([{added: [event], removed: new Set()}])
    expect(plain(await store.query([{ids: [event.id]}]))).toEqual([event])
  })

  it("doesn't report a version one batch restores and supersedes again", async () => {
    const store = await SqliteRepository.open({connection: engineConnection()})
    const pubkey = randomHex()
    const [a, b, c] = [300, 200, 100].map(ago =>
      createEvent(MUTES, {pubkey, created_at: now() - ago}),
    )
    const updates: RepositoryUpdate[] = []

    store.publish(a)
    store.publish(b)
    await store.pendingWrites()
    store.on("update", (update: RepositoryUpdate) => updates.push(update))

    store.removeEvent(b.id)
    store.publish(c)
    await store.pendingWrites()

    expect(updates).toEqual([{added: [c], removed: new Set([b.id, a.id])}])
    expect(plain(await store.getEvent(getAddress(c)))).toEqual(c)
  })

  it("searches content however its letters are cased, as matchFilter does", async () => {
    const store = await makeSqliteRepository()
    const cyrillic = createEvent(1, {content: "Привет мир"})
    const accented = createEvent(1, {content: "École ouverte"})

    await store.publish(cyrillic)
    await store.publish(accented)

    expect(plain(await store.query([{search: "привет"}]))).toEqual([cyrillic])
    expect(plain(await store.query([{search: "école"}]))).toEqual([accented])
  })

  it("sends its waiting writes before letting go of the connection", async () => {
    const engine = makeEngine()
    const connection = engineConnection(engine)
    const close = vi.spyOn(connection, "close")
    const store = await SqliteRepository.open({connection, batchDelay: 10_000})
    const event = createEvent(1)

    const published = store.publish(event)

    await store.close()

    expect(await published).toBe(true)
    expect(close).toHaveBeenCalled()
    expect(plain(await (await makeSqliteRepository(engine)).query([{ids: [event.id]}]))).toEqual([
      event,
    ])
  })

  it("answers isDeleted synchronously once a write lands", async () => {
    const store = await makeSqliteRepository()
    const event = createEvent(1)
    const deletion = createEvent(DELETE, {pubkey: event.pubkey, tags: [["e", event.id]]})

    await store.publish(event)

    expect(store.isDeleted(event)).toBe(false)

    await store.publish(deletion)

    expect(store.isDeleted(event)).toBe(true)

    await store.removeEvent(deletion.id)

    expect(store.isDeleted(event)).toBe(false)
  })

  it("loads the database's deletes when it starts", async () => {
    const engine = makeEngine()
    const event = createEvent(1)
    const deletion = createEvent(DELETE, {pubkey: event.pubkey, tags: [["e", event.id]]})

    await (await makeSqliteRepository(engine)).publish(event)
    await (await makeSqliteRepository(engine)).publish(deletion)

    const store = await makeSqliteRepository(engine)

    expect(store.isDeleted(event)).toBe(true)
  })

  it("leaves a write batch to go out when it's due, though asked what's pending", async () => {
    const methods: string[] = []
    const connection = spyConnection(engineConnection(), method => methods.push(method))
    const store = await SqliteRepository.open({connection, batchDelay: 20})
    const published = store.publish(createEvent(1))
    const writes = store.pendingWrites()

    expect(methods).not.toContain("write")

    await writes

    expect(methods.filter(method => method === "write")).toHaveLength(1)
    expect(await published).toBe(true)
  })

  it("hydrates the tracker from what it reads, quietly and without writing it back", async () => {
    const engine = makeEngine()
    const event = {...createEvent(1), [verifiedSymbol]: true}
    const writer = await makeSqliteRepository(engine)

    writer.tracker.track(event.id, URL)
    await writer.publish(event)

    const methods: string[] = []
    const connection = spyConnection(engineConnection(engine), method => methods.push(method))
    const reader = await SqliteRepository.open({connection, batchDelay: 0})
    const added = vi.fn()

    reader.tracker.on("add", added)

    const [found] = await reader.query([{ids: [event.id]}])

    // Give a stray write the chance to go out
    await new Promise(resolve => setTimeout(resolve, 10))

    // Nothing new was seen, so a view on the relay has nothing to look up
    expect(reader.tracker.hasRelay(event.id, URL)).toBe(true)
    expect(added).not.toHaveBeenCalled()
    expect(methods).not.toContain("write")
    expect(found[verifiedSymbol]).toBe(true)
  })

  it("reports a restored version with every relay it was seen on", async () => {
    const engine = makeEngine()
    const writer = await makeSqliteRepository(engine)
    const pubkey = randomHex()
    const v1 = createEvent(MUTES, {pubkey, created_at: now() - 100})
    const v2 = createEvent(MUTES, {pubkey, created_at: now()})

    writer.tracker.track(v1.id, URL)
    await writer.publish(v1)
    await writer.publish(v2)

    const reader = await makeSqliteRepository(engine)
    const relays: string[][] = []

    reader.on("update", ({added}: RepositoryUpdate) => {
      for (const event of added) {
        relays.push(Array.from(reader.tracker.getRelays(event.id)))
      }
    })

    await reader.removeEvent(v2.id)

    expect(relays).toEqual([[URL]])
  })

  it("keeps provenance for writes made while it clears", async () => {
    const store = await makeSqliteRepository()
    const event = createEvent(1)
    const clearing = store.clear()

    store.tracker.track(event.id, URL)

    const publishing = store.publish(event)

    await clearing
    await publishing

    expect(store.tracker.hasRelay(event.id, URL)).toBe(true)
    expect(plain(await store.query([{kinds: [1]}], {relay: URL}))).toEqual([event])
  })

  it("refuses to open a database that fails to start, and lets go of its connection", async () => {
    const call = (() => Promise.reject(new Error("no storage"))) as SqliteRpc
    const close = vi.fn()

    await expect(
      SqliteRepository.open({connection: {...engineConnection(), call, close}}),
    ).rejects.toThrow("no storage")
    expect(close).toHaveBeenCalled()
  })

  it("marks an event verified only once a copy checked before it was stored arrives", async () => {
    const store = await makeSqliteRepository()
    const event = createEvent(1)

    await store.publish(event)

    const [unchecked] = await store.query([{ids: [event.id]}])

    await store.publish({...event, [verifiedSymbol]: true})

    const [checked] = await store.query([{ids: [event.id]}])

    expect(unchecked[verifiedSymbol]).toBeUndefined()
    expect(checked[verifiedSymbol]).toBe(true)
  })

  it("does not mark an unsigned event verified", async () => {
    const store = await makeSqliteRepository()
    const rumor = {...createEvent(1), sig: undefined}

    await store.publish(rumor)

    const [found] = await store.query([{ids: [rumor.id]}])

    expect(found[verifiedSymbol]).toBeUndefined()
  })

  it("persists provenance the tracker gains and loses", async () => {
    const engine = makeEngine()
    const store = await makeSqliteRepository(engine)
    const event = createEvent(1)
    const other = "wss://other.example/"

    store.tracker.track(event.id, URL)
    store.tracker.track(event.id, other)
    await store.publish(event)

    store.tracker.removeRelay(event.id, other)
    await store.query([])

    const relays = engine.db.all<{url: string}>("SELECT url FROM relays WHERE event_id = ?", [
      event.id,
    ])

    expect(relays.map(row => row.url)).toEqual([URL])
    expect(plain(await store.query([{kinds: [1]}], {relay: URL}))).toEqual([event])
    expect(await store.query([{kinds: [1]}], {relay: other})).toEqual([])
  })

  it("lets a read see writes still waiting to be sent", async () => {
    const engine = makeEngine()
    const store = await SqliteRepository.open({
      connection: engineConnection(engine),
      batchDelay: 10_000,
    })
    const event = createEvent(1)
    const published = store.publish(event)

    expect(plain(await store.query([{ids: [event.id]}]))).toEqual([event])
    expect(await published).toBe(true)
  })

  it("sends writes made together as one batch", async () => {
    const engine = makeEngine()
    const methods: string[] = []
    const store = await SqliteRepository.open({
      connection: spyConnection(engineConnection(engine), method => methods.push(method)),
      batchDelay: 5,
    })
    const updates: RepositoryUpdate[] = []

    store.on("update", (update: RepositoryUpdate) => updates.push(update))

    const events = [createEvent(1), createEvent(1), createEvent(1)]

    await Promise.all(events.map(store.publish))

    expect(methods.filter(method => method === "write")).toHaveLength(1)
    expect(updates).toHaveLength(1)

    // The update carries the objects that were published, not copies read back
    expect(updates[0].added).toEqual(events)
    expect(updates[0].added[0]).toBe(events[0])
  })

  it("rejects a batch the database refuses, and keeps going after it", async () => {
    const connection = engineConnection(makeEngine())
    let fail = true
    const store = await SqliteRepository.open({
      connection: {
        ...connection,
        call: ((method, ...args) => {
          if (method === "write" && fail) {
            fail = false

            return Promise.reject(new Error("disk full"))
          }

          return connection.call(method, ...args)
        }) as SqliteConnection["call"],
      },
      batchDelay: 0,
    })
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const event = createEvent(1)

    await expect(store.publish(createEvent(1))).rejects.toThrow("disk full")
    expect(await store.publish(event)).toBe(true)
    expect(error).toHaveBeenCalled()

    error.mockRestore()
  })
})

describe("extending the sqlite worker", () => {
  const SUMMARIES = `
    CREATE TABLE IF NOT EXISTS summaries (event_id TEXT PRIMARY KEY, text TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS summaries_events AFTER DELETE ON events
      BEGIN DELETE FROM summaries WHERE event_id = old.id; END;
  `

  const extend: ExtendSqlite<{
    putSummary: (id: string, text: string) => void
    getSummaries: () => {event_id: string; text: string}[]
    countEvents: () => number
    query: () => string
  }> = db => {
    db.exec(SUMMARIES)

    return {
      putSummary: (id, text) =>
        db.run("INSERT OR REPLACE INTO summaries (event_id, text) VALUES (?, ?)", [id, text]),
      getSummaries: () => db.all("SELECT event_id, text FROM summaries"),
      countEvents: () => db.all<{n: number}>("SELECT count(*) AS n FROM events")[0].n,
      query: () => "shadowed",
    }
  }

  const makeStore = () =>
    SqliteRepository.open({connection: engineConnection(makeEngine(), extend), batchDelay: 10_000})

  it("serves an app's methods over the same database, after waiting writes", async () => {
    const store = await makeStore()
    const event = createEvent(1)

    store.publish(event)

    expect(await store.call("countEvents")).toBe(1)

    await store.call("putSummary", event.id, "a note")

    expect(await store.call("getSummaries")).toEqual([{event_id: event.id, text: "a note"}])
  })

  it("lets an app's rows follow the events they describe", async () => {
    const store = await makeStore()
    const event = createEvent(1)

    store.publish(event)
    await store.call("putSummary", event.id, "a note")
    store.removeEvent(event.id)

    expect(await store.call("getSummaries")).toEqual([])
  })

  it("keeps the engine's methods from being shadowed", async () => {
    const store = await makeStore()
    const event = createEvent(1)

    store.publish(event)

    expect(plain(await store.query([{ids: [event.id]}]))).toEqual([event])
  })

  it("rejects a method nothing serves", async () => {
    const {call} = engineConnection() as unknown as {call: (method: string) => Promise<unknown>}

    await expect(call("nothing")).rejects.toThrow("Unknown sqlite method nothing")
  })
})

describe("SqliteRepository across tabs", () => {
  // Two repositories over one database, as two tabs sharing it would hold
  const makeTabs = async (connect = (engine: SqliteEngine) => engineConnection(engine)) => {
    const engine = makeEngine()

    return [
      await SqliteRepository.open({connection: connect(engine), batchDelay: 0}),
      await SqliteRepository.open({connection: connect(engine), batchDelay: 0}),
    ]
  }

  it("reports another tab's writes with their provenance", async () => {
    const [a, b] = await makeTabs()
    const event = {...createEvent(1), [verifiedSymbol]: true}
    const updates: RepositoryUpdate[] = []

    b.on("update", (update: RepositoryUpdate) => updates.push(update))

    a.tracker.track(event.id, URL)
    await a.publish(event)

    await vi.waitFor(() => expect(updates).toHaveLength(1))

    expect(plain(updates[0].added)).toEqual([plain(event)])
    expect(updates[0].added[0][verifiedSymbol]).toBe(true)
    expect(b.tracker.hasRelay(event.id, URL)).toBe(true)
  })

  it("reports another tab's clear to what observes it", async () => {
    const [a, b] = await makeTabs()
    const loads: number[] = []

    await a.publish(createEvent(1))

    b.observe({
      filters: [{kinds: [1]}],
      onUpdate: () => {},
      onLoad: events => loads.push(events.length),
    })

    await vi.waitFor(() => expect(loads).toEqual([1]))
    await a.clear()
    await vi.waitFor(() => expect(loads).toEqual([1, 0]))
  })

  it("keeps isDeleted current with another tab's deletes", async () => {
    const [a, b] = await makeTabs()
    const event = createEvent(1)
    const deletion = createEvent(DELETE, {pubkey: event.pubkey, tags: [["e", event.id]]})

    await a.publish(event)
    await a.publish(deletion)

    await vi.waitFor(() => expect(b.isDeleted(event)).toBe(true))

    await a.removeEvent(deletion.id)

    await vi.waitFor(() => expect(b.isDeleted(event)).toBe(false))
  })

  it("doesn't write another tab's provenance back", async () => {
    const methods: string[] = []
    const [a, b] = await makeTabs(engine =>
      spyConnection(engineConnection(engine), method => methods.push(method)),
    )
    const event = createEvent(1)

    a.tracker.track(event.id, URL)
    await a.publish(event)

    await vi.waitFor(() => expect(b.tracker.hasRelay(event.id, URL)).toBe(true))

    // Give a stray write the chance to go out
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(methods.filter(method => method === "write")).toHaveLength(1)
  })

  it("stops hearing other tabs once closed", async () => {
    const [a, b] = await makeTabs()
    const updates: RepositoryUpdate[] = []

    b.on("update", (update: RepositoryUpdate) => updates.push(update))

    await b.close()
    await a.publish(createEvent(1))

    // Give a stray change the chance to arrive
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(updates).toEqual([])
  })

  it("tells other tabs what pruning uncovered", async () => {
    const engine = makeEngine()
    const [a, b] = [await makeSqliteRepository(engine), await makeSqliteRepository(engine)]
    const note = createEvent(1)
    const deletion = createEvent(DELETE, {
      pubkey: note.pubkey,
      tags: [
        ["e", note.id],
        ["expiration", String(now() - 10)],
      ],
    })

    await a.publish(note)
    await a.publish(deletion)
    await vi.waitFor(() => expect(b.isDeleted(note)).toBe(true))

    // A third tab starting prunes the expired delete
    await makeSqliteRepository(engine)

    await vi.waitFor(() => expect(a.isDeleted(note)).toBe(false))
    await vi.waitFor(() => expect(b.isDeleted(note)).toBe(false))
    expect(plain(await a.query([{kinds: [1]}]))).toEqual([note])
  })

  it("clears with another tab", async () => {
    const [a, b] = await makeTabs()
    const event = createEvent(1)
    const cleared = vi.fn()

    b.on("clear", cleared)
    a.tracker.track(event.id, URL)
    await a.publish(event)

    await vi.waitFor(() => expect(b.tracker.hasRelay(event.id, URL)).toBe(true))

    await a.clear()

    await vi.waitFor(() => expect(cleared).toHaveBeenCalled())

    expect(b.tracker.hasRelay(event.id, URL)).toBe(false)
  })
})
