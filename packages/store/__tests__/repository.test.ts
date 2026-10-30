// @vitest-environment node
import {describe, it, expect, beforeEach, vi} from "vitest"
import {now, noop, choice, pluck, range} from "@welshman/lib"
import {getAddress, makeEvent, sortEventsDesc, DELETE, MUTES} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {MemoryRepository} from "../src"
import type {Repository, RepositoryUpdate} from "../src"
import {makeSqliteRepository} from "./helpers/sqlite"

const randomHex = () =>
  Array.from(range(0, 64))
    .map(() => choice(Array.from("0123456789abcdef")))
    .join("")

const DAY = 86400

const createEvent = (kind: number, extra = {}): TrustedEvent => ({
  ...makeEvent(kind),
  pubkey: randomHex(),
  id: randomHex(),
  sig: "fake",
  ...extra,
})

// The sqlite client marks what it reads back as verified, which is no part of the event
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value))

const plainUpdate = ({added, removed}: RepositoryUpdate) => ({added: plain(added), removed})

// `perDay` events on each of the last `days` days, alternating kind 1 and kind 7
const publishDays = async (store: Repository, days: number, perDay: number) => {
  const today = Math.floor(now() / DAY)
  const events: TrustedEvent[] = []

  for (let day = today; day > today - days; day--) {
    for (let i = 0; i < perDay; i++) {
      events.push(createEvent(i % 2 === 0 ? 1 : 7, {created_at: day * DAY + i}))
    }
  }

  await Promise.all(events.map(store.publish))

  return events
}

const backends: [string, () => Repository | Promise<Repository>][] = [
  ["memory", () => new MemoryRepository()],
  ["sqlite", () => makeSqliteRepository()],
]

describe.each(backends)("Repository (%s)", (_name, makeStore) => {
  let store: Repository
  let updates: RepositoryUpdate[]

  const query = async (...args: Parameters<Repository["query"]>) =>
    plain(await store.query(...args))

  const getEvent = async (idOrAddress: string) => plain(await store.getEvent(idOrAddress))

  // Only what the store reported from here on
  const watch = () => {
    updates = []
  }

  const lastUpdate = () => plainUpdate(updates[updates.length - 1])

  beforeEach(async () => {
    store = await makeStore()
    updates = []
    store.on("update", (update: RepositoryUpdate) => updates.push(update))
  })

  describe("basic operations", () => {
    it("should publish and retrieve events", async () => {
      const event = createEvent(1)

      expect(await store.publish(event)).toBe(true)
      expect(await getEvent(event.id)).toEqual(event)
    })

    it("should not reindex a superseded version that comes back changed", async () => {
      const pubkey = randomHex()
      const superseded = createEvent(MUTES, {pubkey, created_at: now() - 100})
      const current = createEvent(MUTES, {pubkey, created_at: now()})

      await store.publish(superseded)
      await store.publish(current)

      // A relay hands the superseded version back with its signature filled in.
      await store.publish({...superseded, sig: "real"})

      expect(await query([{kinds: [MUTES]}], {includeDeleted: true})).toEqual([current])
      expect(await getEvent(superseded.id)).toEqual({...superseded, sig: "real"})
    })

    it("should not publish invalid events", async () => {
      const valid = createEvent(1)
      const results = await Promise.all([store.publish({} as TrustedEvent), store.publish(valid)])

      expect(results).toEqual([false, true])
      expect(await getEvent(valid.id)).toEqual(valid)
    })

    it("should handle duplicate events", async () => {
      const event = createEvent(1)

      expect(await store.publish(event)).toBe(true)
      expect(await store.publish(event)).toBe(false)
    })

    it("should treat a copy with its keys in another order as the same event", async () => {
      const event = createEvent(1)
      const reordered = Object.fromEntries(Object.entries(event).reverse()) as TrustedEvent

      await store.publish(event)

      watch()

      expect(await store.publish(reordered)).toBe(false)
      expect(updates).toEqual([])
    })

    it("should resolve false for an event stored already deleted", async () => {
      const event = createEvent(1)

      await store.publish(createEvent(DELETE, {pubkey: event.pubkey, tags: [["e", event.id]]}))

      expect(await store.publish(event)).toBe(false)
    })

    it("should take a signature for an event it holds unsigned, without removing anything", async () => {
      const signed = createEvent(1)
      const unsigned = {...signed, sig: undefined}

      expect(await store.publish(unsigned)).toBe(true)

      watch()

      expect(await store.publish(signed)).toBe(true)
      expect(await getEvent(signed.id)).toEqual(signed)
      expect(await query([{ids: [signed.id]}])).toEqual([signed])
      expect(lastUpdate()).toEqual({added: [signed], removed: new Set()})
    })

    it("should ignore a second copy of an unsigned event it already holds", async () => {
      const rumor = {...createEvent(1), sig: undefined}

      expect(await store.publish(rumor)).toBe(true)
      expect(await store.publish({...rumor, tags: [...rumor.tags]})).toBe(false)
    })

    it("should count matching events", async () => {
      const event = createEvent(1)

      await store.publish(event)
      await store.publish(createEvent(7))

      expect(await store.count([{kinds: [1]}])).toBe(1)
      expect(await store.count([{kinds: [1]}, {authors: [event.pubkey]}])).toBe(1)
      expect(await store.count([{kinds: [1, 7]}])).toBe(2)
    })

    it("should clear everything", async () => {
      const event = createEvent(1)
      let cleared = false

      store.on("clear", () => {
        cleared = true
      })

      store.tracker.track(event.id, "wss://relay.example/")
      await store.publish(event)
      await store.clear()

      expect(cleared).toBe(true)
      expect(await store.getEvent(event.id)).toBeUndefined()
      expect(store.tracker.getRelays(event.id).size).toBe(0)
    })
  })

  describe("replaceable events", () => {
    it("indexes a restored version once, so a page of it is full", async () => {
      const pubkey = randomHex()
      const older = createEvent(MUTES, {created_at: now() - 3 * DAY, pubkey})
      const newer = createEvent(MUTES, {created_at: now(), pubkey})
      const other = createEvent(MUTES, {created_at: now() - 5 * DAY})

      await store.publish(other)
      await store.publish(older)
      await store.publish(newer)
      await store.removeEvent(newer.id)

      const page = await query([{kinds: [MUTES], limit: 2, until: now()}])

      expect(pluck("id", page)).toEqual([older.id, other.id])
    })

    it("restores a replaced version that received its signature after it was replaced", async () => {
      const pubkey = randomHex()
      const older = createEvent(MUTES, {created_at: now() - 100, pubkey})
      const newer = createEvent(MUTES, {created_at: now(), pubkey})
      const {sig, ...unsigned} = older

      await store.publish(unsigned)
      await store.publish(newer)
      await store.publish({...unsigned, sig})
      await store.removeEvent(newer.id)

      expect((await store.getEvent(getAddress(older)))?.sig).toBe(sig)
    })

    it("should handle replaceable events", async () => {
      const pubkey = randomHex()
      const event1 = createEvent(MUTES, {created_at: now() - 100, pubkey})
      const event2 = createEvent(MUTES, {created_at: now(), pubkey})
      const address = getAddress(event1)

      await store.publish(event1)
      await store.publish(event2)

      expect(await getEvent(event1.id)).toEqual(event1)
      expect(await getEvent(address)).toEqual(event2)
      expect(await getEvent(event2.id)).toEqual(event2)

      const event3 = createEvent(MUTES, {created_at: now() - 50, pubkey})

      expect(await store.publish(event3)).toBe(false)
      expect(await store.getEvent(event3.id)).toBeUndefined()
    })

    it("should not replace with older events", async () => {
      const event1 = createEvent(MUTES, {created_at: now()})
      const event2 = createEvent(MUTES, {created_at: now() - 100, pubkey: event1.pubkey})

      await store.publish(event1)
      await store.publish(event2)

      expect(await getEvent(getAddress(event1))).toEqual(event1)
    })

    it("should restore a superseded event when the event that replaced it is removed", async () => {
      const pubkey = randomHex()
      const event1 = createEvent(MUTES, {created_at: now() - 100, pubkey})
      const event2 = createEvent(MUTES, {created_at: now(), pubkey})
      const address = getAddress(event1)

      await store.publish(event1)
      await store.publish(event2)
      await store.removeEvent(event2.id)

      expect(await getEvent(address)).toEqual(event1)
      expect(store.isDeleted(event1)).toBe(false)
      expect(await query([{kinds: [MUTES], authors: [pubkey]}])).toEqual([event1])
    })

    it("should not restore a stale event when it is removed after being superseded again", async () => {
      const pubkey = randomHex()
      const event1 = createEvent(MUTES, {created_at: now() - 200, pubkey})
      const event2 = createEvent(MUTES, {created_at: now() - 100, pubkey})
      const event3 = createEvent(MUTES, {created_at: now(), pubkey})
      const address = getAddress(event1)

      await store.publish(event1)
      await store.publish(event2)
      await store.publish(event3)

      // event2 is stale (superseded by event3); removing it must not disturb event3
      await store.removeEvent(event2.id)

      expect(await getEvent(address)).toEqual(event3)
      expect(await store.getEvent(event2.id)).toBeUndefined()
    })
  })

  describe("delete events", () => {
    it("should handle delete events", async () => {
      const pubkey = randomHex()
      const event = createEvent(1, {pubkey})
      const deleteEvent = createEvent(DELETE, {
        pubkey,
        tags: [["e", event.id]],
        created_at: now() + 100,
      })

      await store.publish(event)
      await store.publish(deleteEvent)

      expect(store.isDeleted(event)).toBe(true)
      expect(await query([{ids: [event.id]}])).toEqual([])
      expect(await query([{ids: [event.id]}], {includeDeleted: true})).toEqual([event])
    })

    it("should handle delete by address", async () => {
      const pubkey = randomHex()
      const event = createEvent(MUTES, {pubkey})
      const deleteEvent = createEvent(DELETE, {
        pubkey,
        tags: [["a", `10000:${event.pubkey}:`]],
        created_at: now() + 100,
      })

      await store.publish(event)
      await store.publish(deleteEvent)

      expect(store.isDeleted(event)).toBe(true)
      expect(await query([{kinds: [MUTES]}])).toEqual([])
    })

    it("should not give a regular event an address", async () => {
      const note = createEvent(1, {created_at: now() - 100})
      const address = getAddress(note)

      await store.publish(note)
      await store.publish(createEvent(DELETE, {pubkey: note.pubkey, tags: [["a", address]]}))

      expect(await store.getEvent(address)).toBeUndefined()
      expect(store.isDeleted(note)).toBe(false)
      expect(await query([{kinds: [1]}])).toEqual([note])
    })

    it("deletes an event taken back in the same second it was published", async () => {
      // Timestamps are whole seconds, and reacting then un-reacting lands inside one of them.
      const pubkey = randomHex()
      const created_at = now()
      const event = createEvent(7, {pubkey, created_at})
      const deleteEvent = createEvent(DELETE, {pubkey, tags: [["e", event.id]], created_at})

      await store.publish(event)
      await store.publish(deleteEvent)

      expect(store.isDeleted(event)).toBe(true)
    })

    it("should not delete events with mismatched pubkeys", async () => {
      const event = createEvent(1)
      const deleteEvent = createEvent(DELETE, {tags: [["e", event.id]], created_at: now() + 1})

      await store.publish(event)
      await store.publish(deleteEvent)

      expect(store.isDeleted(event)).toBe(false)
      expect(await query([{ids: [event.id]}])).toEqual([event])
    })

    it("should report the target of a delete as removed", async () => {
      const pubkey = randomHex()
      const event = createEvent(1, {pubkey})
      const deleteEvent = createEvent(DELETE, {pubkey, tags: [["e", event.id]], created_at: now()})

      await store.publish(event)

      watch()

      await store.publish(deleteEvent)

      expect(lastUpdate()).toEqual({added: [deleteEvent], removed: new Set([event.id])})
    })

    it("should restore an event when its deletion is removed", async () => {
      const pubkey = randomHex()
      const event = createEvent(1, {pubkey})
      const deleteEvent = createEvent(DELETE, {
        pubkey,
        tags: [
          ["e", event.id],
          ["e", event.id],
        ],
        created_at: now() + 1,
      })

      await store.publish(event)
      await store.publish(deleteEvent)

      watch()

      await store.removeEvent(deleteEvent.id)

      expect(await query([{ids: [event.id]}])).toEqual([event])
      expect(lastUpdate()).toEqual({added: [event], removed: new Set([deleteEvent.id])})
    })

    it("should restore a replaceable event when its address deletion is removed", async () => {
      const pubkey = randomHex()
      const event = createEvent(MUTES, {pubkey})
      const deleteEvent = createEvent(DELETE, {
        pubkey,
        tags: [["a", getAddress(event)]],
        created_at: now() + 1,
      })

      await store.publish(event)
      await store.publish(deleteEvent)

      watch()

      await store.removeEvent(deleteEvent.id)

      expect(await query([{ids: [event.id]}])).toEqual([event])
      expect(lastUpdate()).toEqual({added: [event], removed: new Set([deleteEvent.id])})
    })

    it("should keep a concurrent deletion effective when another is removed", async () => {
      const pubkey = randomHex()
      const event = createEvent(1, {pubkey})
      const created_at = now() + 1
      const first = createEvent(DELETE, {pubkey, tags: [["e", event.id]], created_at})
      const second = createEvent(DELETE, {pubkey, tags: [["e", event.id]], created_at})

      await store.publish(event)
      await store.publish(first)
      await store.publish(second)
      await store.removeEvent(first.id)

      expect(store.isDeleted(event)).toBe(true)
      expect(await query([{ids: [event.id]}])).toEqual([])

      await store.removeEvent(second.id)

      expect(store.isDeleted(event)).toBe(false)
      expect(await query([{ids: [event.id]}])).toEqual([event])
    })

    it("should not announce a target a removed deletion never hid", async () => {
      // A delete by another author never applied, so removing it uncovers nothing
      const event = createEvent(1)
      const deleteEvent = createEvent(DELETE, {tags: [["e", event.id]], created_at: now() + 1})

      await store.publish(event)
      await store.publish(deleteEvent)

      watch()

      await store.removeEvent(deleteEvent.id)

      expect(lastUpdate()).toEqual({added: [], removed: new Set([deleteEvent.id])})
    })

    it("should not announce an occupant a stale address deletion never hid", async () => {
      // The address was republished after the delete, so the current occupant outlived it
      const pubkey = randomHex()
      const created_at = now()
      const stale = createEvent(MUTES, {pubkey, created_at: created_at - 10})
      const deleteEvent = createEvent(DELETE, {
        pubkey,
        tags: [["a", getAddress(stale)]],
        created_at: created_at - 5,
      })
      const current = createEvent(MUTES, {pubkey, created_at})

      await store.publish(stale)
      await store.publish(deleteEvent)
      await store.publish(current)

      watch()

      await store.removeEvent(deleteEvent.id)

      expect(store.isDeleted(current)).toBe(false)
      expect(lastUpdate()).toEqual({added: [], removed: new Set([deleteEvent.id])})
    })
  })

  describe("expire events", () => {
    it("should hide expired events unless asked for them", async () => {
      const event1 = createEvent(1, {tags: [["expiration", String(now() - 100)]]})
      const event2 = createEvent(1, {tags: [["expiration", String(now() + 100)]]})
      const event3 = createEvent(1)

      await store.publish(event1)
      await store.publish(event2)
      await store.publish(event3)

      const visible = await query([{kinds: [1]}])
      const all = await query([{kinds: [1]}], {includeExpired: true})

      expect(pluck("id", visible).sort()).toEqual([event2.id, event3.id].sort())
      expect(pluck("id", all).sort()).toEqual([event1.id, event2.id, event3.id].sort())
    })

    it("should report an event that arrives already expired as removed", async () => {
      const expired = createEvent(1, {tags: [["expiration", String(now() - 100)]]})

      watch()

      await store.publish(expired)

      expect(lastUpdate()).toEqual({added: [], removed: new Set([expired.id])})
    })

    it("should treat an expiration of 0 as long past", async () => {
      const event = createEvent(1, {tags: [["expiration", "0"]]})

      await store.publish(event)

      expect(await query([{kinds: [1]}])).toEqual([])
    })
  })

  describe("query operations", () => {
    it("should query by ids", async () => {
      const event = createEvent(1)

      await store.publish(event)

      expect(await query([{ids: [event.id]}])).toEqual([event])
    })

    it("should query by authors", async () => {
      const event = createEvent(1)

      await store.publish(event)

      expect(await query([{authors: [event.pubkey]}])).toEqual([event])
    })

    it("should query by kinds", async () => {
      const event = createEvent(1)

      await store.publish(event)
      await store.publish(createEvent(7))

      expect(await query([{kinds: [1]}])).toEqual([event])
    })

    it("should query by tags", async () => {
      const pubkey = randomHex()
      const event = createEvent(1, {tags: [["p", pubkey]]})

      await store.publish(event)
      await store.publish(createEvent(1, {tags: [["p", randomHex()]]}))

      expect(await query([{"#p": [pubkey]}])).toEqual([event])
    })

    it("should require every tag a filter names", async () => {
      const event = createEvent(1, {
        tags: [
          ["t", "a"],
          ["h", "room"],
        ],
      })

      await store.publish(event)
      await store.publish(createEvent(1, {tags: [["t", "a"]]}))

      expect(await query([{"#t": ["a"], "#h": ["room"]}])).toEqual([event])
    })

    it("should query by time range", async () => {
      const event = createEvent(1)
      const old = createEvent(1, {created_at: now() - 2 * DAY})

      await store.publish(event)
      await store.publish(old)

      expect(await query([{since: now() - 3600, until: now() + 3600}])).toEqual([event])
    })

    it("should query by search on the first term of the content", async () => {
      const event = createEvent(1, {content: "Hello World"})

      await store.publish(event)
      await store.publish(createEvent(1, {content: "goodbye"}))

      expect(await query([{search: "hello"}])).toEqual([event])
      expect(await query([{search: "WORLD"}])).toEqual([event])
    })

    it("should handle multiple filters", async () => {
      const event = createEvent(1)

      await store.publish(event)

      const results = await query([{kinds: [1]}, {authors: [event.pubkey]}])

      expect(results).toEqual([event])
    })

    it("should merge multiple filters newest first", async () => {
      const a = createEvent(1, {created_at: now() - 10})
      const b = createEvent(7, {created_at: now()})

      await store.publish(a)
      await store.publish(b)

      expect(pluck("id", await query([{kinds: [1]}, {kinds: [7]}]))).toEqual([b.id, a.id])
    })

    it("should respect limit parameter", async () => {
      const events = [
        createEvent(1, {created_at: now()}),
        createEvent(1, {created_at: now() - 100}),
      ]

      for (const event of events) {
        await store.publish(event)
      }

      expect(await query([{limit: 1}])).toEqual([events[0]])
    })

    it("should return nothing stored for a limit of 0, as a relay would", async () => {
      await store.publish(createEvent(1))

      expect(await query([{limit: 0}])).toEqual([])
      expect(await query([{kinds: [1], limit: 0, until: now()}])).toEqual([])
    })

    it("should only return events seen on a relay when asked", async () => {
      const url = "wss://relay.example/"
      const seen = createEvent(1, {created_at: now()})
      const unseen = createEvent(1, {created_at: now() + 1})

      store.tracker.track(seen.id, url)
      await store.publish(seen)
      await store.publish(unseen)

      // The relay constraint applies before the limit counts anything
      expect(await query([{kinds: [1], limit: 1}], {relay: url})).toEqual([seen])
    })

    it("should return the same windowed page a full scan would have", async () => {
      const events = await publishDays(store, 30, 6)
      const since = now() - 30 * DAY
      const expected = sortEventsDesc(
        events.filter(e => e.kind === 1 && e.created_at >= since && e.created_at <= now()),
      ).slice(0, 10)

      const results = await query([{kinds: [1], since, until: now(), limit: 10}])

      expect(pluck<string>("id", results)).toEqual(pluck<string>("id", expected))
    })

    it("should not let a deleted event shorten a windowed page", async () => {
      const events = await publishDays(store, 30, 6)
      const today = Math.floor(now() / DAY)
      const newest = events.filter(e => e.kind === 1 && Math.floor(e.created_at / DAY) === today)

      await Promise.all(
        newest.map(event =>
          store.publish(
            createEvent(DELETE, {pubkey: event.pubkey, tags: [["e", event.id]], created_at: now()}),
          ),
        ),
      )

      const results = await query([{kinds: [1], since: now() - 30 * DAY, until: now(), limit: 6}])
      const newestIds = pluck<string>("id", newest)

      expect(results).toHaveLength(6)
      expect(results.filter(e => newestIds.includes(e.id))).toEqual([])
    })

    it("should exclude an event in the since bucket that falls before since", async () => {
      const sinceDay = Math.floor(now() / DAY) - 1
      const early = createEvent(1, {created_at: sinceDay * DAY})
      const late = createEvent(1, {created_at: sinceDay * DAY + 7200})

      await Promise.all([store.publish(early), store.publish(late)])

      const results = await query([
        {kinds: [1], since: sinceDay * DAY + 3600, until: now(), limit: 10},
      ])

      expect(results).toEqual([late])
    })

    it("should return an event dated ahead of now for a window with no ceiling", async () => {
      const future = createEvent(1, {created_at: now() + 3 * DAY})

      await store.publish(future)

      expect(await query([{kinds: [1], since: now() - DAY, limit: 10}])).toEqual([future])
    })

    it("should not return deleted events", async () => {
      const pubkey = randomHex()
      const event = createEvent(1, {pubkey})
      const deleteEvent = createEvent(DELETE, {
        pubkey,
        tags: [["e", event.id]],
        created_at: now() + 1,
      })

      await store.publish(event)
      await store.publish(deleteEvent)

      expect(await query([{kinds: [1]}])).toEqual([])
    })
  })

  describe("update payloads", () => {
    it("should report existing events a delete hides as removed", async () => {
      const existing = createEvent(1)
      const deletion = createEvent(DELETE, {pubkey: existing.pubkey, tags: [["e", existing.id]]})

      await store.publish(existing)

      watch()

      await store.publish(deletion)

      expect(lastUpdate()).toEqual({added: [deletion], removed: new Set([existing.id])})
    })

    it("should report a replacement that arrives already deleted as removed", async () => {
      const older = createEvent(MUTES, {created_at: now() - 100})
      const newer = createEvent(MUTES, {created_at: now(), pubkey: older.pubkey})
      const deletion = createEvent(DELETE, {pubkey: older.pubkey, tags: [["e", newer.id]]})

      await store.publish(older)
      await store.publish(deletion)

      watch()

      await store.publish(newer)

      expect(lastUpdate()).toEqual({added: [], removed: new Set([older.id, newer.id])})
    })

    it("should replace an older version already present", async () => {
      const older = createEvent(MUTES, {created_at: now() - 100})
      const newer = createEvent(MUTES, {created_at: now(), pubkey: older.pubkey})

      await store.publish(older)

      watch()

      await store.publish(newer)

      expect(lastUpdate()).toEqual({added: [newer], removed: new Set([older.id])})
      expect(await getEvent(getAddress(newer))).toEqual(newer)
      expect(await query([{kinds: [MUTES]}])).toEqual([newer])
    })
  })

  describe("event removal", () => {
    it("should remove events", async () => {
      const event = createEvent(1)

      await store.publish(event)
      await store.removeEvent(event.id)

      expect(await store.getEvent(event.id)).toBeUndefined()
    })

    it("should emit update on removal", async () => {
      const event = createEvent(1)

      await store.publish(event)
      await store.removeEvent(event.id)

      expect(lastUpdate()).toEqual({added: [], removed: new Set([event.id])})
    })

    it("should remove by address", async () => {
      const event = createEvent(MUTES)

      await store.publish(event)
      await store.removeEvent(getAddress(event))

      expect(await store.getEvent(event.id)).toBeUndefined()
      expect(lastUpdate()).toEqual({added: [], removed: new Set([event.id])})
    })

    it("should emit the restored event as added when removal uncovers a supersession", async () => {
      const pubkey = randomHex()
      const event1 = createEvent(MUTES, {created_at: now() - 100, pubkey})
      const event2 = createEvent(MUTES, {created_at: now(), pubkey})

      await store.publish(event1)
      await store.publish(event2)

      watch()

      await store.removeEvent(event2.id)

      expect(lastUpdate()).toEqual({added: [event1], removed: new Set([event2.id])})
    })

    it("should not clobber a newer event's address index when removing a stale id", async () => {
      const pubkey = randomHex()
      const event1 = createEvent(MUTES, {created_at: now() - 200, pubkey})
      const event2 = createEvent(MUTES, {created_at: now() - 100, pubkey})
      const event3 = createEvent(MUTES, {created_at: now(), pubkey})
      const address = getAddress(event1)

      await store.publish(event1)
      await store.publish(event2)
      await store.publish(event3)
      await store.removeEvent(event1.id)

      expect(await getEvent(address)).toEqual(event3)
    })

    it("should not announce a version still shadowed by a newer one", async () => {
      const pubkey = randomHex()
      const created_at = now()
      const event1 = createEvent(MUTES, {pubkey, created_at: created_at - 200})
      const event2 = createEvent(MUTES, {pubkey, created_at: created_at - 100})
      const event3 = createEvent(MUTES, {pubkey, created_at})

      await store.publish(event1)
      await store.publish(event2)
      await store.publish(event3)

      watch()

      await store.removeEvent(event2.id)

      expect(await getEvent(getAddress(event1))).toEqual(event3)
      expect(lastUpdate()).toEqual({added: [], removed: new Set([event2.id])})
    })

    it("should keep an explicit deletion when removing a replacement", async () => {
      const pubkey = randomHex()
      const created_at = now()
      const event = createEvent(MUTES, {pubkey, created_at: created_at - 1})
      const deleteEvent = createEvent(DELETE, {pubkey, tags: [["e", event.id]], created_at})
      const replacement = createEvent(MUTES, {pubkey, created_at})

      await store.publish(event)
      await store.publish(deleteEvent)
      await store.publish(replacement)

      watch()

      await store.removeEvent(replacement.id)

      expect(await getEvent(getAddress(event))).toEqual(event)
      expect(store.isDeleted(event)).toBe(true)
      expect(await query([{ids: [event.id]}])).toEqual([])
      expect(lastUpdate()).toEqual({added: [], removed: new Set([replacement.id])})
    })

    it("should not resurrect a version that was itself removed", async () => {
      const pubkey = randomHex()
      const created_at = now()
      const event1 = createEvent(MUTES, {pubkey, created_at: created_at - 100})
      const event2 = createEvent(MUTES, {pubkey, created_at})

      await store.publish(event1)
      await store.publish(event2)
      await store.removeEvent(event1.id)
      await store.removeEvent(event2.id)

      expect(await store.getEvent(getAddress(event1))).toBeUndefined()
      expect(await query([{kinds: [MUTES]}])).toEqual([])
    })
  })

  describe("aborting", () => {
    it("rejects a query whose signal has aborted", async () => {
      const controller = new AbortController()

      controller.abort()

      await expect(store.query([{kinds: [1]}], {signal: controller.signal})).rejects.toThrow()
      await expect(store.count([{kinds: [1]}], {signal: controller.signal})).rejects.toThrow()
    })
  })

  describe("observe", () => {
    const flush = () => new Promise(resolve => setTimeout(resolve, 20))

    it("reports what is stored, then each change matching the filters", async () => {
      const stored = createEvent(1)
      const later = createEvent(1)
      const other = createEvent(7)
      const seen: RepositoryUpdate[] = []

      await store.publish(stored)

      const unsubscribe = store.observe({
        filters: [{kinds: [1]}],
        onUpdate: update => seen.push(plainUpdate(update)),
      })

      await flush()
      await store.publish(later)
      await store.publish(other)
      await store.removeEvent(stored.id)
      unsubscribe()

      expect(seen).toEqual([
        {added: [stored], removed: new Set()},
        {added: [later], removed: new Set()},
        {added: [], removed: new Set([stored.id])},
      ])
    })

    it("doesn't let the stored events undo a change made while they were read", async () => {
      const event = createEvent(1)
      const seen: RepositoryUpdate[] = []

      await store.publish(event)

      // Remove the event after the read has found it, but before the read answers
      const query = store.query

      store.query = async (...args) => {
        const result = await query(...args)

        await store.removeEvent(event.id)

        return result
      }

      const unsubscribe = store.observe({
        filters: [{kinds: [1]}],
        onUpdate: update => seen.push(plainUpdate(update)),
      })

      await flush()
      unsubscribe()

      expect(seen).toEqual([{added: [], removed: new Set([event.id])}])
    })

    it("reports nothing once unsubscribed", async () => {
      const seen: RepositoryUpdate[] = []

      await store.publish(createEvent(1))
      store.observe({filters: [{kinds: [1]}], onUpdate: update => seen.push(update)})()
      await store.publish(createEvent(1))
      await flush()

      expect(seen).toEqual([])
    })

    it("reads again after a clear, finding nothing", async () => {
      const loads: TrustedEvent[][] = []

      await store.publish(createEvent(1))

      const unsubscribe = store.observe({
        filters: [{kinds: [1]}],
        onUpdate: noop,
        onLoad: events => loads.push(plain(events)),
      })

      await flush()
      await store.clear()
      await flush()
      unsubscribe()

      expect(loads.map(events => events.length)).toEqual([1, 0])
    })

    it("doesn't let a read that a clear overtook bring back what it cleared", async () => {
      const loads: TrustedEvent[][] = []

      await store.publish(createEvent(1))

      // Clear after the first read has found the event, but before it answers
      const query = store.query

      store.query = async (...args) => {
        const result = await query(...args)

        store.query = query
        await store.clear()

        return result
      }

      const unsubscribe = store.observe({
        filters: [{kinds: [1]}],
        onUpdate: noop,
        onLoad: events => loads.push(plain(events)),
      })

      await flush()
      unsubscribe()

      expect(loads).toEqual([[]])
    })

    it("logs a read that fails when nothing receives the failure", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(noop)

      store.query = () => Promise.reject(new Error("closed"))
      store.observe({filters: [{kinds: [1]}], onUpdate: noop})

      await vi.waitFor(() => expect(error).toHaveBeenCalled())

      error.mockRestore()
    })
  })

  describe("countTags", () => {
    it("counts the visible events carrying each value", async () => {
      const pubkey = randomHex()
      const tagged = createEvent(1, {
        tags: [
          ["t", "nostr"],
          ["t", "nostr"],
          ["t", "zaps"],
        ],
      })
      const other = createEvent(1, {tags: [["t", "nostr"]]})
      const deleted = createEvent(1, {pubkey, tags: [["t", "zaps"]]})
      const old = createEvent(MUTES, {pubkey, created_at: now() - 100, tags: [["t", "old"]]})
      const current = createEvent(MUTES, {pubkey, created_at: now(), tags: [["t", "new"]]})

      for (const event of [tagged, other, deleted, old, current]) {
        await store.publish(event)
      }

      await store.publish(createEvent(DELETE, {pubkey, tags: [["e", deleted.id]]}))

      expect(await store.countTags("t")).toEqual(
        new Map([
          ["nostr", 2],
          ["zaps", 1],
          ["new", 1],
        ]),
      )
    })

    it("doesn't count a tag without a value", async () => {
      await store.publish(createEvent(1, {tags: [["t"], ["t", "nostr"]]}))

      expect(await store.countTags("t")).toEqual(new Map([["nostr", 1]]))
    })

    it("rejects when its signal has aborted", async () => {
      const controller = new AbortController()

      controller.abort()

      await expect(store.countTags("t", {signal: controller.signal})).rejects.toThrow()
    })
  })
})
