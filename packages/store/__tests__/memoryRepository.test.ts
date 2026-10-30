import {describe, it, vi, expect, beforeEach} from "vitest"
import {now, choice, range} from "@welshman/lib"
import {getAddress, makeEvent, TrustedEvent, DELETE, MUTES} from "@welshman/util"
import {MemoryRepository, mergeRepositoryUpdates} from "../src"

const randomHex = () =>
  Array.from(range(0, 64))
    .map(() => choice(Array.from("0123456789abcdef")))
    .join("")

const DAY = 86400

const createEvent = (kind: number, extra = {}) => ({
  ...makeEvent(kind),
  pubkey: randomHex(),
  id: randomHex(),
  sig: "fake",
  ...extra,
})

// `perDay` events on each of the last `days` days, alternating kind 1 and kind 7
const loadDays = (repo: MemoryRepository, days: number, perDay: number) => {
  const today = Math.floor(now() / DAY)
  const events: TrustedEvent[] = []

  for (let day = today; day > today - days; day--) {
    for (let i = 0; i < perDay; i++) {
      events.push(createEvent(i % 2 === 0 ? 1 : 7, {created_at: day * DAY + i}))
    }
  }

  repo.load(events)

  return events
}

// Behaviour every Repository shares is in repository.test.ts; this covers the memory store's own.
describe("MemoryRepository", () => {
  let repo: MemoryRepository

  beforeEach(() => {
    vi.clearAllMocks()
    repo = new MemoryRepository()
  })

  describe("synchronous api", () => {
    it("should publish, query and remove synchronously", () => {
      const event = createEvent(1)

      expect(repo.publishSync(event)).toBe(true)
      expect(repo.getEventSync(event.id)).toEqual(event)
      expect(repo.getEventSync(getAddress(event))).toBeUndefined()
      expect(repo.querySync([{kinds: [1]}])).toEqual([event])

      repo.removeEventSync(event.id)

      expect(repo.querySync([{kinds: [1]}])).toEqual([])
    })

    it("should find a replaceable by address", () => {
      const event = createEvent(MUTES)

      repo.publishSync(event)

      expect(repo.getEventSync(getAddress(event))).toEqual(event)
    })

    it("should track expiration", () => {
      const event1 = createEvent(1, {tags: [["expiration", String(now() - 100)]]})
      const event2 = createEvent(1, {tags: [["expiration", String(now() + 100)]]})
      const event3 = createEvent(1)

      repo.load([event1, event2, event3])

      expect(repo.isExpired(event1)).toBe(true)
      expect(repo.isExpired(event2)).toBe(false)
      expect(repo.isExpired(event3)).toBe(false)
    })

    it("should drop expiration bookkeeping when the event is removed", () => {
      const event = createEvent(1, {tags: [["expiration", String(now() + 100)]]})

      repo.publishSync(event)
      repo.removeEventSync(event.id)

      expect(repo.expired.has(event.id)).toBe(false)
    })

    it("should index deletes by address", () => {
      const pubkey = randomHex()
      const event = createEvent(MUTES, {pubkey})
      const deleteEvent = createEvent(DELETE, {
        pubkey,
        tags: [["a", `10000:${event.pubkey}:`]],
        created_at: now() + 100,
      })

      repo.load([event, deleteEvent])

      expect(repo.deletes.isDeletedByAddress(event)).toBe(true)
      expect(repo.deletes.isDeletedById(event)).toBe(false)
    })
  })

  describe("windowed queries", () => {
    it("should answer a windowed page by an author from the author index", () => {
      loadDays(repo, 30, 6)

      const author = createEvent(1, {created_at: now() - 29 * DAY})

      repo.publishSync(author)

      const spy = vi.spyOn(repo.eventsByDay, "get")
      const results = repo.querySync([{authors: [author.pubkey], until: now(), limit: 10}])

      expect(results).toEqual([author])
      expect(spy).not.toHaveBeenCalled()
    })

    it("should read only the day buckets a windowed page needs", () => {
      loadDays(repo, 30, 6)

      const spy = vi.spyOn(repo.eventsByDay, "get")
      const results = repo.querySync([
        {kinds: [1], since: now() - 30 * DAY, until: now(), limit: 6},
      ])

      expect(results).toHaveLength(6)
      expect(spy.mock.calls.length).toBe(2)
    })
  })

  describe("dump and load", () => {
    it("should dump all events", () => {
      const event = createEvent(1)
      repo.publishSync(event)

      const dumped = repo.dump()
      expect(dumped).toContain(event)
    })

    it("should load events", () => {
      const event = createEvent(1)
      repo.load([event])

      expect(repo.getEventSync(event.id)).toEqual(event)
    })

    it("should load many events", () => {
      const events = Array.from({length: 1500}, (_, i) => createEvent(1))

      repo.load(events)
      expect(repo.dump()).toHaveLength(1500)
    })

    it("should emit update events", () => {
      const event = createEvent(1)
      const updateHandler = vi.fn()

      repo.on("update", updateHandler)
      repo.load([event])

      expect(updateHandler).toHaveBeenCalledWith({
        added: [event],
        removed: new Set(),
      })
    })

    it("should merge with existing events", () => {
      const existing = createEvent(1)
      const loaded = createEvent(1)

      repo.publishSync(existing)
      repo.load([loaded])

      expect(repo.getEventSync(existing.id)).toEqual(existing)
      expect(repo.getEventSync(loaded.id)).toEqual(loaded)
    })

    it("should not re-add events already present", () => {
      const event = createEvent(1)
      const updateHandler = vi.fn()

      repo.publishSync(event)
      repo.on("update", updateHandler)
      repo.load([event])

      expect(updateHandler).toHaveBeenCalledWith({
        added: [],
        removed: new Set(),
      })
    })

    it("should not report pending expirations or earlier deletes as removed", () => {
      const target = createEvent(1)
      const deletion = createEvent(DELETE, {pubkey: target.pubkey, tags: [["e", target.id]]})
      const pending = createEvent(1, {tags: [["expiration", String(now() + 100)]]})
      const updateHandler = vi.fn()

      repo.load([target, deletion])
      repo.on("update", updateHandler)
      repo.load([pending])

      expect(updateHandler).toHaveBeenCalledWith({added: [pending], removed: new Set()})
    })

    it("should report batch events that are already hidden as removed", () => {
      const expired = createEvent(1, {tags: [["expiration", String(now() - 100)]]})
      const deleted = createEvent(1)
      const deletion = createEvent(DELETE, {pubkey: deleted.pubkey, tags: [["e", deleted.id]]})
      const updateHandler = vi.fn()

      repo.on("update", updateHandler)
      repo.load([expired, deleted, deletion])

      expect(updateHandler).toHaveBeenCalledWith({
        added: [deletion],
        removed: new Set([expired.id, deleted.id]),
      })
    })

    it("should report existing events a delete in the batch hides as removed", () => {
      const existing = createEvent(1)
      const deletion = createEvent(DELETE, {pubkey: existing.pubkey, tags: [["e", existing.id]]})
      const updateHandler = vi.fn()

      repo.publishSync(existing)
      repo.on("update", updateHandler)
      repo.load([deletion])

      expect(updateHandler).toHaveBeenCalledWith({
        added: [deletion],
        removed: new Set([existing.id]),
      })
    })

    it("should report the same removals from publish as from load", () => {
      const older = createEvent(MUTES, {created_at: now() - 100})
      const newer = createEvent(MUTES, {created_at: now(), pubkey: older.pubkey})
      const deletion = createEvent(DELETE, {pubkey: older.pubkey, tags: [["e", newer.id]]})
      const updateHandler = vi.fn()

      repo.publishSync(older)
      repo.publishSync(deletion)
      repo.on("update", updateHandler)
      repo.publishSync(newer)

      expect(updateHandler).toHaveBeenCalledWith({
        added: [],
        removed: new Set([older.id, newer.id]),
      })
    })

    it("should replace an older version already present", () => {
      const older = createEvent(MUTES, {created_at: now() - 100})
      const newer = createEvent(MUTES, {created_at: now(), pubkey: older.pubkey})

      repo.publishSync(older)
      repo.load([newer])

      expect(repo.getEventSync(getAddress(newer))).toEqual(newer)
      expect(repo.querySync([{kinds: [MUTES]}])).toEqual([newer])
    })
  })

  describe("mergeRepositoryUpdates", () => {
    it("should net out a remove followed by a re-add", () => {
      const event = createEvent(1)

      const {added, removed} = mergeRepositoryUpdates([
        {added: [], removed: new Set([event.id])},
        {added: [event], removed: new Set()},
      ])

      expect(added).toEqual([event])
      expect(removed).toEqual(new Set())
    })

    it("should net out an add followed by a remove", () => {
      const event = createEvent(1)

      const {added, removed} = mergeRepositoryUpdates([
        {added: [event], removed: new Set()},
        {added: [], removed: new Set([event.id])},
      ])

      expect(added).toEqual([])
      expect(removed).toEqual(new Set([event.id]))
    })

    it("should dedupe repeated adds of the same event", () => {
      const event = createEvent(1)

      const {added, removed} = mergeRepositoryUpdates([
        {added: [event], removed: new Set()},
        {added: [event], removed: new Set()},
      ])

      expect(added).toEqual([event])
      expect(removed).toEqual(new Set())
    })

    it("should keep unrelated adds and removes", () => {
      const event1 = createEvent(1)
      const event2 = createEvent(1)

      const {added, removed} = mergeRepositoryUpdates([
        {added: [event1], removed: new Set()},
        {added: [], removed: new Set([event2.id])},
      ])

      expect(added).toEqual([event1])
      expect(removed).toEqual(new Set([event2.id]))
    })
  })
})
