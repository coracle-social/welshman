import {describe, expect, it} from "vitest"
import {defer, noop} from "@welshman/lib"
import {MUTES} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {get, writable} from "../src/svelte"
import {MemoryRepository} from "../src/repository/adapters/memory"
import {
  deriveItems,
  deriveItemsByKey,
  deriveItemsByKeyByUrl,
  deriveItemsSorted,
} from "../src/derive"
import type {EventToItem} from "../src/derive"

const makeEvent = (o: Partial<TrustedEvent> = {}): TrustedEvent =>
  ({
    id: "a".repeat(64),
    pubkey: "e".repeat(64),
    created_at: 0,
    kind: MUTES,
    tags: [],
    content: "",
    sig: "0".repeat(128),
    ...o,
  }) as TrustedEvent

// Every NIP-51 list kind decrypts, so its reader is a promise rather than a value.
const decrypting = async (event: TrustedEvent) => event

// Long enough for a query against any store to have answered
const settle = () => new Promise(resolve => setTimeout(resolve, 5))

const makeCollection = (
  repository: MemoryRepository,
  eventToItem: EventToItem<TrustedEvent> = decrypting,
) =>
  deriveItemsByKey<TrustedEvent>({
    filters: [{kinds: [MUTES]}],
    repository,
    eventToItem,
    getKey: event => event.pubkey,
  })

describe("reading a collection", () => {
  it("indexes an event that arrived while nothing was subscribed", async () => {
    const repository = new MemoryRepository()
    const collection = makeCollection(repository)
    const event = makeEvent()

    repository.publishSync(event)

    expect(await collection.read(event.pubkey)).toBe(event)
  })

  it("commits a parse the snapshot read misses", async () => {
    const repository = new MemoryRepository()
    const collection = makeCollection(repository)
    const event = makeEvent()

    repository.publishSync(event)

    expect(get(collection).get(event.pubkey)).toBeUndefined()
    expect(await collection.read(event.pubkey)).toBe(event)
  })

  it("answers synchronously once seeded when the parse needs no IO", async () => {
    const repository = new MemoryRepository()
    const collection = makeCollection(repository, event => event)
    const event = makeEvent()
    const unsub = collection.subscribe(noop)

    await settle()

    repository.publishSync(event)

    expect(collection.read(event.pubkey)).toBe(event)

    unsub()
  })

  it("resolves rather than rejecting when a parse throws", async () => {
    const repository = new MemoryRepository()
    const collection = makeCollection(repository, async () => {
      throw new Error("the signer refused")
    })

    const event = makeEvent()

    repository.publishSync(event)

    expect(await collection.read(event.pubkey)).toBeUndefined()
  })

  it("waits out a parse that takes several round trips", async () => {
    const repository = new MemoryRepository()
    const collection = makeCollection(repository, async event => {
      for (let i = 0; i < 5; i++) await Promise.resolve()

      return event
    })

    const event = makeEvent()

    repository.publishSync(event)

    expect(await collection.read(event.pubkey)).toBe(event)
  })

  it("serves an item it holds without waiting on another event's parse", async () => {
    const repository = new MemoryRepository()
    const stuck = makeEvent({id: "b".repeat(64), pubkey: "f".repeat(64)})
    const collection = makeCollection(repository, async event =>
      event.pubkey === stuck.pubkey ? new Promise<TrustedEvent>(() => {}) : event,
    )

    const event = makeEvent()

    repository.publishSync(event)

    await collection.read(event.pubkey)

    repository.publishSync(stuck)

    expect(collection.read(event.pubkey)).toBe(event)
  })
})

describe("a collection's lifetime", () => {
  it("drops an item whose event left the store while nothing was subscribed", async () => {
    const repository = new MemoryRepository()
    const collection = makeCollection(repository, event => event)
    const event = makeEvent()

    repository.publishSync(event)

    expect(await collection.read(event.pubkey)).toBe(event)

    repository.removeEventSync(event.id)

    const unsub = collection.subscribe(noop)

    await settle()

    expect(collection.get().size).toBe(0)

    unsub()
  })

  it("holds what it last read once nothing is subscribed", async () => {
    const repository = new MemoryRepository()
    const collection = makeCollection(repository, event => event)
    const event = makeEvent()

    repository.publishSync(event)

    await collection.read(event.pubkey)

    expect(collection.get().get(event.pubkey)).toBe(event)
  })
})

describe("an event removed mid-parse", () => {
  it("stays out of a collection", async () => {
    const repository = new MemoryRepository()
    const parsed = defer<TrustedEvent>()
    const collection = makeCollection(repository, () => parsed)
    const event = makeEvent()
    const unsub = collection.subscribe(noop)

    repository.publishSync(event)
    repository.removeEventSync(event.id)
    parsed.resolve(event)

    expect(await collection.read(event.pubkey)).toBeUndefined()

    unsub()
  })

  it("stays out of a relay-scoped collection", async () => {
    const repository = new MemoryRepository()
    const parsed = defer<TrustedEvent>()
    const collection = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [MUTES]}],
      repository,
      eventToItem: () => parsed,
      getKey: (_, url) => url,
    })
    const event = makeEvent()
    const unsub = collection.subscribe(noop)

    repository.tracker.track(event.id, "wss://x.example")
    repository.publishSync(event)
    repository.removeEventSync(event.id)
    parsed.resolve(event)

    expect(await collection.read("wss://x.example")).toBeUndefined()

    unsub()
  })
})

describe("a relay seen mid-parse", () => {
  it("is keyed once the parse commits", async () => {
    const repository = new MemoryRepository()
    const parsed = defer<TrustedEvent>()
    const collection = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [MUTES]}],
      repository,
      eventToItem: () => parsed,
      getKey: (_, url) => url,
    })
    const event = makeEvent()
    const unsub = collection.subscribe(noop)

    repository.tracker.track(event.id, "wss://x.example")
    repository.publishSync(event)
    repository.tracker.track(event.id, "wss://y.example")
    parsed.resolve(event)

    expect(await collection.read("wss://y.example")).toBe(event)

    unsub()
  })
})

describe("reading a relay-scoped collection", () => {
  const url = "wss://relay.example/"

  const makeRelayCollection = (repository: MemoryRepository) =>
    deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [MUTES]}],
      repository,
      eventToItem: decrypting,
      getKey: (item, relay) => `${relay}'${item.pubkey}`,
    })

  it("indexes an event that arrived while nothing was subscribed", async () => {
    const repository = new MemoryRepository()
    const collection = makeRelayCollection(repository)
    const event = makeEvent()

    repository.publishSync(event)
    repository.tracker.track(event.id, url)

    expect(await collection.read(`${url}'${event.pubkey}`)).toBe(event)
  })

  it("keeps what an event parsed to across the rebuild each read runs", async () => {
    const repository = new MemoryRepository()
    const collection = makeRelayCollection(repository)
    const event = makeEvent()

    repository.publishSync(event)
    repository.tracker.track(event.id, url)

    await collection.read(`${url}'${event.pubkey}`)

    expect(get(collection).get(`${url}'${event.pubkey}`)).toBe(event)
  })
})

describe("deriving a collection's items", () => {
  it("lists what the collection has indexed", async () => {
    const repository = new MemoryRepository()
    const collection = makeCollection(repository, event => event)

    for (const char of ["a", "b", "c"]) {
      repository.publishSync(makeEvent({id: char.repeat(64), pubkey: char.repeat(64)}))
    }

    const items = deriveItems(collection)
    const unsub = items.subscribe(noop)

    await settle()

    expect(get(items).length).toBe(3)

    unsub()
  })

  it("sorts items by their sort value", () => {
    const items = writable([{at: 2}, {at: 1}])
    const sorted = deriveItemsSorted((item: {at: number}) => item.at, items)

    expect(get(sorted).map(item => item.at)).toEqual([1, 2])
  })
})
