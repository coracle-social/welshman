import {describe, expect, it} from "vitest"
import {DELETE, NOTE} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {derived, get, writable} from "../src/svelte"
import {MemoryRepository} from "../src/repository/adapters/memory"
import type {Repository} from "../src/repository/core"
import {
  deriveEventsById,
  deriveEventsByIdByUrl,
  deriveEventsByIdForUrl,
  deriveEventsDesc,
  deriveIsDeleted,
  getEventsByIdForUrl,
  makeDeriveEvent,
  observeEventsById,
} from "../src/derive"

const makeEvent = (o: Partial<TrustedEvent> = {}): TrustedEvent =>
  ({
    id: "ff".repeat(32),
    pubkey: "ee".repeat(32),
    created_at: 0,
    kind: NOTE,
    tags: [],
    content: "",
    sig: "00".repeat(64),
    ...o,
  }) as TrustedEvent

// A kind 5 from the note's own author, newer than it, so the store considers the note deleted
const makeDelete = (target: TrustedEvent) =>
  makeEvent({
    id: "d".repeat(64),
    pubkey: target.pubkey,
    created_at: target.created_at + 1,
    kind: DELETE,
    tags: [["e", target.id]],
  })

// Long enough for a query against any store to have answered
const settle = () => new Promise(resolve => setTimeout(resolve, 5))

const url = "wss://a.example"

// Hold every query's answer until released, so updates can land while one is in flight
const deferQueries = (repository: Repository) => {
  const query = repository.query
  const waiting: (() => void)[] = []

  repository.query = async (...args) => {
    const result = await query(...args)

    await new Promise<void>(resolve => waiting.push(resolve))

    return result
  }

  return () => waiting.splice(0).forEach(release => release())
}

describe("deriveEventsById", () => {
  it("seeds from the store, then follows it", async () => {
    const repository = new MemoryRepository()
    const first = makeEvent({id: "a".repeat(64)})
    const second = makeEvent({id: "b".repeat(64)})

    repository.publishSync(first)

    const store = deriveEventsById({filters: [{kinds: [NOTE]}], repository})
    const unsub = store.subscribe(() => {})

    await settle()

    expect(get(store).size).toBe(1)

    repository.publishSync(second)

    expect(get(store).size).toBe(2)

    unsub()
  })

  it("drops an event deleted while subscribed", async () => {
    const repository = new MemoryRepository()
    const note = makeEvent({id: "a".repeat(64)})

    repository.publishSync(note)

    const store = deriveEventsById({filters: [{kinds: [NOTE]}], repository})
    const unsub = store.subscribe(() => {})

    await settle()

    expect(get(store).size).toBe(1)

    repository.publishSync(makeDelete(note))

    expect(get(store).size).toBe(0)

    unsub()
  })

  it("keeps an event deleted while subscribed when includeDeleted is set", async () => {
    const repository = new MemoryRepository()
    const note = makeEvent({id: "a".repeat(64)})

    repository.publishSync(note)

    const store = deriveEventsById({
      filters: [{kinds: [NOTE]}],
      repository,
      includeDeleted: true,
    })

    const unsub = store.subscribe(() => {})

    await settle()

    expect(get(store).size).toBe(1)

    repository.publishSync(makeDelete(note))

    // The live update has to agree with the initial query, which already retains it
    expect(get(store).get(note.id)?.id).toBe(note.id)

    unsub()
  })

  it("keeps an event added while the seeding query was in flight", async () => {
    const repository = new MemoryRepository()
    const release = deferQueries(repository)
    const note = makeEvent({id: "a".repeat(64)})
    const store = deriveEventsById({filters: [{kinds: [NOTE]}], repository})
    const unsub = store.subscribe(() => {})

    await settle()

    // The query already answered without it, and only hands that answer back now
    repository.publishSync(note)
    release()
    await settle()

    expect(get(store).get(note.id)).toBe(note)

    unsub()
  })

  it("keeps out an event removed while the seeding query was in flight", async () => {
    const repository = new MemoryRepository()
    const release = deferQueries(repository)
    const note = makeEvent({id: "a".repeat(64)})

    repository.publishSync(note)

    const store = deriveEventsById({filters: [{kinds: [NOTE]}], repository})
    const unsub = store.subscribe(() => {})

    await settle()

    // The query already answered with it, and only hands that answer back now
    repository.removeEventSync(note.id)
    release()
    await settle()

    expect(get(store).has(note.id)).toBe(false)

    unsub()
  })
})

describe("observeEventsById", () => {
  it("reports nothing until the read answers, then what it found", async () => {
    const repository = new MemoryRepository()
    const note = makeEvent({id: "a".repeat(64)})
    const reports: string[][] = []

    repository.publishSync(note)

    const stop = observeEventsById({
      filters: [{kinds: [NOTE]}],
      repository,
      onEvents: eventsById => reports.push(Array.from(eventsById.keys())),
    })

    expect(reports).toEqual([])

    await settle()

    expect(reports).toEqual([[note.id]])

    stop()
  })

  it("lets a store swap one read for another without emptying in between", async () => {
    const repository = new MemoryRepository()
    const first = makeEvent({id: "a".repeat(64)})
    const second = makeEvent({id: "b".repeat(64)})

    repository.publishSync(first)
    repository.publishSync(second)

    const ids = writable([first.id])
    const sizes: number[] = []
    const store = derived(
      ids,
      ($ids, set: (size: number) => void) =>
        observeEventsById({
          filters: [{ids: $ids}],
          repository,
          onEvents: eventsById => set(eventsById.size),
        }),
      0,
    )

    const unsub = store.subscribe(size => sizes.push(size))

    await settle()

    ids.set([first.id, second.id])

    await settle()

    expect(sizes).toEqual([0, 1, 2])

    unsub()
  })

  it("folds what changed while the read was in flight into the first report", async () => {
    const repository = new MemoryRepository()
    const release = deferQueries(repository)
    const kept = makeEvent({id: "a".repeat(64)})
    const removed = makeEvent({id: "b".repeat(64)})
    const added = makeEvent({id: "c".repeat(64)})
    const reports: string[][] = []

    repository.publishSync(kept)
    repository.publishSync(removed)

    const stop = observeEventsById({
      filters: [{kinds: [NOTE]}],
      repository,
      onEvents: eventsById => reports.push(Array.from(eventsById.keys()).sort()),
    })

    await settle()

    // The query already answered, and only hands that answer back now
    repository.removeEventSync(removed.id)
    repository.publishSync(added)

    expect(reports).toEqual([])

    release()
    await settle()

    expect(reports).toEqual([[kept.id, added.id].sort()])

    stop()
  })

  it("follows the store once the read has answered, until stopped", async () => {
    const repository = new MemoryRepository()
    const note = makeEvent({id: "a".repeat(64)})
    const later = makeEvent({id: "b".repeat(64)})
    const reports: number[] = []

    const stop = observeEventsById({
      filters: [{kinds: [NOTE]}],
      repository,
      onEvents: eventsById => reports.push(eventsById.size),
    })

    await settle()

    repository.publishSync(note)
    repository.publishSync(makeDelete(note))
    stop()
    repository.publishSync(later)

    expect(reports).toEqual([0, 1, 0])
  })
})

describe("deriveEventsByIdByUrl", () => {
  it("takes every event a single update adds", async () => {
    const repository = new MemoryRepository()
    const first = makeEvent({id: "a".repeat(64)})
    const second = makeEvent({id: "b".repeat(64)})

    repository.tracker.track(first.id, url)
    repository.tracker.track(second.id, url)

    const store = deriveEventsByIdByUrl({filters: [{kinds: [NOTE]}], repository})
    const unsub = store.subscribe(() => {})

    await settle()

    repository.load([first, second])

    expect(get(store).get(url)?.size).toBe(2)

    unsub()
  })

  it("keys an event it holds under a relay the tracker sees it on later", async () => {
    const repository = new MemoryRepository()
    const note = makeEvent({id: "a".repeat(64)})

    repository.publishSync(note)
    repository.tracker.track(note.id, url)

    const store = deriveEventsByIdByUrl({filters: [{kinds: [NOTE]}], repository})
    const unsub = store.subscribe(() => {})

    await settle()

    repository.tracker.track(note.id, "wss://b.example")

    expect(get(store).get("wss://b.example")?.get(note.id)).toBe(note)

    unsub()
  })

  it("keeps an event deleted while subscribed when includeDeleted is set", async () => {
    const repository = new MemoryRepository()
    const note = makeEvent({id: "a".repeat(64)})

    repository.publishSync(note)
    repository.tracker.track(note.id, url)

    const store = deriveEventsByIdByUrl({
      filters: [{kinds: [NOTE]}],
      repository,
      includeDeleted: true,
    })

    const unsub = store.subscribe(() => {})

    await settle()

    expect(get(store).get(url)?.size).toBe(1)

    repository.publishSync(makeDelete(note))

    expect(get(store).get(url)?.get(note.id)?.id).toBe(note.id)

    unsub()
  })

  it("takes a signature the store swapped in on an event it already holds", async () => {
    const repository = new MemoryRepository()
    const signed = makeEvent({id: "a".repeat(64)})
    const unsigned = {...signed, sig: undefined} as unknown as TrustedEvent

    repository.publishSync(unsigned)
    repository.tracker.track(unsigned.id, url)

    const store = deriveEventsByIdByUrl({filters: [{kinds: [NOTE]}], repository})
    const unsub = store.subscribe(() => {})

    await settle()

    expect(get(store).get(url)?.get(unsigned.id)?.sig).toBeUndefined()

    repository.publishSync(signed)

    expect(get(store).get(url)?.get(signed.id)?.sig).toBe(signed.sig)

    unsub()
  })
})

describe("deriveEventsByIdForUrl", () => {
  it("keeps an event deleted while subscribed when includeDeleted is set", async () => {
    const repository = new MemoryRepository()
    const note = makeEvent({id: "a".repeat(64)})

    repository.publishSync(note)
    repository.tracker.track(note.id, url)

    const store = deriveEventsByIdForUrl({
      url,
      filters: [{kinds: [NOTE]}],
      repository,
      includeDeleted: true,
    })

    const unsub = store.subscribe(() => {})

    await settle()

    expect(get(store).size).toBe(1)

    repository.publishSync(makeDelete(note))

    expect(get(store).get(note.id)?.id).toBe(note.id)

    unsub()
  })

  it("picks up an event the store held once the tracker sees it on the relay", async () => {
    const repository = new MemoryRepository()
    const note = makeEvent({id: "a".repeat(64)})

    repository.publishSync(note)
    repository.tracker.track(note.id, "wss://b.example")

    const store = deriveEventsByIdForUrl({url, filters: [{kinds: [NOTE]}], repository})
    const unsub = store.subscribe(() => {})

    await settle()

    expect(get(store).size).toBe(0)

    repository.tracker.track(note.id, url)

    await settle()

    expect(get(store).get(note.id)).toBe(note)

    unsub()
  })

  it("picks up every stored event the relay is seen to hold, whatever the limit", async () => {
    const repository = new MemoryRepository()
    const notes = ["a", "b", "c"].map((c, i) => makeEvent({id: c.repeat(64), created_at: i}))

    notes.forEach(repository.publishSync)

    const store = deriveEventsByIdForUrl({url, filters: [{kinds: [NOTE], limit: 1}], repository})
    const unsub = store.subscribe(() => {})

    await settle()

    notes.forEach(note => repository.tracker.track(note.id, url))

    await new Promise(resolve => setTimeout(resolve, 150))

    expect(get(store).size).toBe(3)

    unsub()
  })

  it("drops an event the tracker no longer has on the relay", async () => {
    const repository = new MemoryRepository()
    const note = makeEvent({id: "a".repeat(64)})

    repository.publishSync(note)
    repository.tracker.track(note.id, url)

    const store = deriveEventsByIdForUrl({url, filters: [{kinds: [NOTE]}], repository})
    const unsub = store.subscribe(() => {})

    await settle()

    expect(get(store).size).toBe(1)

    repository.tracker.removeRelay(note.id, url)

    expect(get(store).size).toBe(0)

    unsub()
  })
})

describe("getEventsByIdForUrl", () => {
  // A filter naming its own ids used to replace the provenance check rather than narrow it
  it("keeps out an event the relay was never seen to hold", async () => {
    const repository = new MemoryRepository()
    const here = makeEvent({id: "a".repeat(64)})
    const elsewhere = makeEvent({id: "b".repeat(64)})

    repository.publishSync(here)
    repository.publishSync(elsewhere)
    repository.tracker.track(here.id, url)
    repository.tracker.track(elsewhere.id, "wss://b.example")

    const eventsById = await getEventsByIdForUrl({
      url,
      filters: [{ids: [here.id, elsewhere.id]}],
      repository,
    })

    expect(Array.from(eventsById.keys())).toEqual([here.id])
  })

  it("counts a limit against the relay's events, not every relay's", async () => {
    const repository = new MemoryRepository()
    const events = Array.from({length: 10}, (_, i) =>
      makeEvent({id: i.toString(16).repeat(64), created_at: i}),
    )

    for (const event of events) {
      repository.publishSync(event)
      repository.tracker.track(event.id, event.created_at < 2 ? url : "wss://b.example")
    }

    const eventsById = await getEventsByIdForUrl({
      url,
      filters: [{kinds: [NOTE], limit: 3}],
      repository,
    })

    expect(new Set(eventsById.keys())).toEqual(new Set([events[0].id, events[1].id]))
  })
})

// Each view is an `AsyncProjection`: `load` reads the store fresh, and `get` what it last held
describe("a repository's own read", () => {
  it("loads from the store with nothing subscribed", async () => {
    const repository = new MemoryRepository()
    const note = makeEvent({id: "a".repeat(64)})

    repository.publishSync(note)

    const events = deriveEventsById({filters: [{kinds: [NOTE]}], repository})

    expect((await events.load()).get(note.id)).toBe(note)
  })

  it("holds what it last read once the subscription goes", async () => {
    const repository = new MemoryRepository()
    const note = makeEvent({id: "a".repeat(64)})

    repository.publishSync(note)

    const events = deriveEventsById({filters: [{kinds: [NOTE]}], repository})
    const unsub = events.subscribe(() => {})

    await settle()
    unsub()

    expect(events.get().get(note.id)).toBe(note)
  })

  it("carries the read through a sort", async () => {
    const repository = new MemoryRepository()
    const older = makeEvent({id: "a".repeat(64), created_at: 1})
    const newer = makeEvent({id: "b".repeat(64), created_at: 2})

    repository.publishSync(older)
    repository.publishSync(newer)

    const events = deriveEventsDesc(deriveEventsById({filters: [{kinds: [NOTE]}], repository}))
    const unsub = events.subscribe(() => {})

    await settle()

    expect(events.get().map(e => e.id)).toEqual([newer.id, older.id])

    unsub()
  })

  it("honors includeDeleted on a single event", async () => {
    const repository = new MemoryRepository()
    const note = makeEvent({id: "a".repeat(64)})

    repository.publishSync(note)
    repository.publishSync(makeDelete(note))

    expect(await makeDeriveEvent({repository})(note.id).load()).toBeUndefined()
    expect(await makeDeriveEvent({repository, includeDeleted: true})(note.id).load()).toBe(note)
  })

  it("follows a single event as it arrives", async () => {
    const repository = new MemoryRepository()
    const note = makeEvent({id: "a".repeat(64)})
    const event = makeDeriveEvent({repository})(note.id)
    const unsub = event.subscribe(() => {})

    await settle()

    expect(event.get()).toBeUndefined()

    repository.publishSync(note)

    expect(event.get()).toBe(note)

    unsub()
  })

  it("reads a deletion", () => {
    const repository = new MemoryRepository()
    const note = makeEvent({id: "a".repeat(64)})

    repository.publishSync(note)

    const isDeleted = deriveIsDeleted(repository, note)

    expect(isDeleted.get()).toBe(false)

    repository.publishSync(makeDelete(note))

    expect(isDeleted.get()).toBe(true)
  })

  it("is a store, so a caller derives from it without reaching for `.$`", async () => {
    const repository = new MemoryRepository()

    repository.publishSync(makeEvent({id: "a".repeat(64)}))

    const size = derived(
      deriveEventsById({filters: [{kinds: [NOTE]}], repository}),
      $events => [...$events.keys()].length,
    )

    const unsub = size.subscribe(() => {})

    await settle()

    expect(get(size)).toBe(1)

    unsub()
  })
})
