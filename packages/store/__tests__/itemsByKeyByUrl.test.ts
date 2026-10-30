import {describe, expect, it} from "vitest"
import {ROOM_META, RELAY_MEMBERS} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {get, writable} from "../src/svelte"
import {MemoryRepository} from "../src/repository/adapters/memory"
import {deriveItemsByKeyByUrl} from "../src/derive"

// The query and eventToItem resolve as microtasks, so a macrotask lets the derivation settle
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

const makeEvent = (o: Partial<TrustedEvent> = {}): TrustedEvent =>
  ({
    id: "ff".repeat(32),
    pubkey: "ee".repeat(32),
    created_at: 0,
    kind: ROOM_META,
    tags: [],
    content: "",
    sig: "00".repeat(64),
    ...o,
  }) as TrustedEvent

const dTag = (event: TrustedEvent) => event.tags.find(t => t[0] === "d")?.[1] ?? ""

describe("deriveItemsByKeyByUrl", () => {
  it("keys the same coordinate seen on two relays under two composite keys", async () => {
    const repository = new MemoryRepository()
    const {tracker} = repository

    // A single NIP-29 group-meta event that lives on two relays.
    const event = makeEvent({id: "a".repeat(64), tags: [["d", "group1"]]})

    repository.publishSync(event)
    tracker.track(event.id, "wss://a.example")
    tracker.track(event.id, "wss://b.example")

    const store = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [ROOM_META]}],
      repository,
      eventToItem: e => e,
      getKey: (e, url) => `${url}'${dTag(e)}`,
    })

    const unsub = store.subscribe(() => {})
    await tick()

    const map = get(store)

    expect(map.size).toBe(2)
    expect(map.get("wss://a.example'group1")?.id).toBe(event.id)
    expect(map.get("wss://b.example'group1")?.id).toBe(event.id)

    unsub()
  })

  it("uses the relay url alone as the key for per-relay replaceables", async () => {
    const repository = new MemoryRepository()
    const {tracker} = repository

    const membersA = makeEvent({id: "a".repeat(64), kind: RELAY_MEMBERS})
    const membersB = makeEvent({
      id: "b".repeat(64),
      kind: RELAY_MEMBERS,
      pubkey: "cc".repeat(32),
    })

    repository.publishSync(membersA)
    repository.publishSync(membersB)
    tracker.track(membersA.id, "wss://a.example")
    tracker.track(membersB.id, "wss://b.example")

    const store = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [RELAY_MEMBERS]}],
      repository,
      eventToItem: e => e,
      getKey: (_e, url) => url,
    })

    const unsub = store.subscribe(() => {})
    await tick()

    const map = get(store)

    expect(map.size).toBe(2)
    expect(map.get("wss://a.example")?.id).toBe(membersA.id)
    expect(map.get("wss://b.example")?.id).toBe(membersB.id)

    unsub()
  })

  it("drops a key when its relay provenance is removed", async () => {
    const repository = new MemoryRepository()
    const {tracker} = repository

    const event = makeEvent({id: "a".repeat(64), tags: [["d", "group1"]]})

    repository.publishSync(event)
    tracker.track(event.id, "wss://a.example")
    tracker.track(event.id, "wss://b.example")

    const store = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [ROOM_META]}],
      repository,
      eventToItem: e => e,
      getKey: (e, url) => `${url}'${dTag(e)}`,
    })

    const unsub = store.subscribe(() => {})
    await tick()

    tracker.removeRelay(event.id, "wss://a.example")

    const map = get(store)

    expect(map.has("wss://a.example'group1")).toBe(false)
    expect(map.get("wss://b.example'group1")?.id).toBe(event.id)

    unsub()
  })

  it("excludes items whose getKey returns undefined", async () => {
    const repository = new MemoryRepository()
    const {tracker} = repository

    const relaySelf = "self".padEnd(64, "0")
    const signed = makeEvent({id: "a".repeat(64), pubkey: relaySelf, tags: [["d", "g"]]})
    const forged = makeEvent({id: "b".repeat(64), pubkey: "ee".repeat(32), tags: [["d", "g"]]})

    repository.publishSync(signed)
    repository.publishSync(forged)
    tracker.track(signed.id, "wss://a.example")
    tracker.track(forged.id, "wss://a.example")

    const store = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [ROOM_META]}],
      repository,
      eventToItem: e => e,
      // Only key events authored by the relay's self pubkey (relay-signed).
      getKey: (e, url) => (e.pubkey === relaySelf ? `${url}'${dTag(e)}` : undefined),
    })

    const unsub = store.subscribe(() => {})
    await tick()

    const map = get(store)

    expect(map.size).toBe(1)
    expect(map.get("wss://a.example'g")?.id).toBe(signed.id)

    unsub()
  })

  it("rebuilds when the tracker loads after the events (e.g. storage boot order)", async () => {
    const repository = new MemoryRepository()
    const {tracker} = repository

    const event = makeEvent({id: "a".repeat(64), tags: [["d", "group1"]]})

    const store = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [ROOM_META]}],
      repository,
      eventToItem: e => e,
      getKey: (e, url) => `${url}'${dTag(e)}`,
    })

    const unsub = store.subscribe(() => {})

    // Events land before the tracker has any provenance for them, then the
    // tracker loads from a cache — the collection should re-key everything.
    repository.load([event])
    tracker.load(new Map([[event.id, new Set(["wss://a.example"])]]))
    await tick()

    expect(get(store).get("wss://a.example'group1")?.id).toBe(event.id)

    unsub()
  })

  it("re-evaluates keys when revalidateOn fires (e.g. relay self loads late)", async () => {
    const repository = new MemoryRepository()
    const {tracker} = repository

    const relaySelf = "self".padEnd(64, "0")
    const event = makeEvent({id: "a".repeat(64), pubkey: relaySelf, tags: [["d", "g"]]})

    repository.publishSync(event)
    tracker.track(event.id, "wss://a.example")

    // Self pubkey unknown at first (event excluded), then loaded.
    const selfByUrl = writable<Record<string, string>>({})

    const store = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [ROOM_META]}],
      repository,
      eventToItem: e => e,
      getKey: (e, url) => (get(selfByUrl)[url] === e.pubkey ? `${url}'${dTag(e)}` : undefined),
      revalidateOn: selfByUrl,
    })

    const unsub = store.subscribe(() => {})
    await tick()

    expect(get(store).size).toBe(0)

    // The relay's self pubkey arrives; the collection should re-evaluate.
    selfByUrl.set({"wss://a.example": relaySelf})
    await tick()

    expect(get(store).get("wss://a.example'g")?.id).toBe(event.id)

    unsub()
  })

  it("re-keys in place when revalidateOn fires, never showing an empty collection", async () => {
    const repository = new MemoryRepository()
    const event = makeEvent({id: "a".repeat(64), tags: [["d", "g"]]})
    const version = writable(0)

    repository.publishSync(event)
    repository.tracker.track(event.id, "wss://a.example")

    const store = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [ROOM_META]}],
      repository,
      eventToItem: e => e,
      getKey: (e, url) => `${url}'${dTag(e)}'${get(version)}`,
      revalidateOn: version,
    })

    const sizes: number[] = []
    const unsub = store.subscribe($items => sizes.push($items.size))

    await tick()

    version.set(1)

    expect(get(store).get("wss://a.example'g'1")?.id).toBe(event.id)
    expect(sizes).toEqual([0, 1, 1])

    unsub()
  })

  it("keys an event once across a resubscribe", async () => {
    const repository = new MemoryRepository()
    const {tracker} = repository

    const event = makeEvent({id: "a".repeat(64), tags: [["d", "group1"]]})

    repository.publishSync(event)
    tracker.track(event.id, "wss://a.example")

    let keyed = 0

    const store = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [ROOM_META]}],
      repository,
      eventToItem: e => e,
      getKey: (e, url) => {
        keyed++

        return `${url}'${dTag(e)}`
      },
    })

    store.subscribe(() => {})()
    await tick()

    const unsub = store.subscribe(() => {})
    await tick()

    expect(keyed).toBe(1)
    expect(get(store).get("wss://a.example'group1")?.id).toBe(event.id)

    unsub()
  })

  it("drops a key whose event left the store while nothing was subscribed", async () => {
    const repository = new MemoryRepository()
    const {tracker} = repository

    const event = makeEvent({id: "a".repeat(64), tags: [["d", "group1"]]})

    repository.publishSync(event)
    tracker.track(event.id, "wss://a.example")

    const store = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [ROOM_META]}],
      repository,
      eventToItem: e => e,
      getKey: (e, url) => `${url}'${dTag(e)}`,
    })

    store.subscribe(() => {})()
    await tick()

    repository.removeEventSync(event.id)

    const unsub = store.subscribe(() => {})
    await tick()

    expect(get(store).size).toBe(0)

    unsub()
  })

  it("emits once for a subscribe that keys several events", async () => {
    const repository = new MemoryRepository()
    const {tracker} = repository

    for (const char of ["a", "b", "c"]) {
      const event = makeEvent({id: char.repeat(64), tags: [["d", char]]})

      repository.publishSync(event)
      tracker.track(event.id, "wss://a.example")
    }

    const store = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [ROOM_META]}],
      repository,
      eventToItem: e => e,
      getKey: (e, url) => `${url}'${dTag(e)}`,
    })

    const sizes: number[] = []
    const unsub = store.subscribe(map => sizes.push(map.size))
    await tick()

    // What it held before the store answered, then the catch-up as one emission
    expect(sizes).toEqual([0, 3])

    unsub()
  })

  it("stays quiet for an event no url keys", async () => {
    const repository = new MemoryRepository()
    const {tracker} = repository

    const store = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [ROOM_META]}],
      repository,
      eventToItem: async e => e,
      getKey: () => undefined,
    })

    const sizes: number[] = []
    const unsub = store.subscribe(map => sizes.push(map.size))

    const event = makeEvent({id: "a".repeat(64), tags: [["d", "g"]]})

    repository.publishSync(event)
    tracker.track(event.id, "wss://a.example")
    await tick()

    expect(sizes).toEqual([0])

    unsub()
  })

  it("emits once for a rebuild that re-keys several events", async () => {
    const repository = new MemoryRepository()
    const {tracker} = repository
    const provenance = new Map<string, Set<string>>()

    for (const char of ["a", "b", "c"]) {
      const event = makeEvent({id: char.repeat(64), tags: [["d", char]]})

      repository.publishSync(event)
      tracker.track(event.id, "wss://a.example")
      provenance.set(event.id, new Set(["wss://a.example"]))
    }

    const store = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [ROOM_META]}],
      repository,
      eventToItem: e => e,
      getKey: (e, url) => `${url}'${dTag(e)}`,
    })

    const sizes: number[] = []
    const unsub = store.subscribe(map => sizes.push(map.size))
    await tick()

    const emitted = sizes.length

    tracker.load(provenance)
    await tick()

    expect(sizes.slice(emitted)).toEqual([3])

    unsub()
  })

  it("stays quiet for a rebuild that keys nothing", async () => {
    const repository = new MemoryRepository()
    const {tracker} = repository

    const store = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [ROOM_META]}],
      repository,
      eventToItem: e => e,
      getKey: (e, url) => `${url}'${dTag(e)}`,
    })

    const sizes: number[] = []
    const unsub = store.subscribe(map => sizes.push(map.size))

    tracker.load(new Map())
    await tick()

    expect(sizes).toEqual([0])

    unsub()
  })

  it("stays quiet when the tracker clears an empty collection", async () => {
    const repository = new MemoryRepository()
    const {tracker} = repository

    const store = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [ROOM_META]}],
      repository,
      eventToItem: e => e,
      getKey: (e, url) => `${url}'${dTag(e)}`,
    })

    const sizes: number[] = []
    const unsub = store.subscribe(map => sizes.push(map.size))

    tracker.clear()
    await tick()

    expect(sizes).toEqual([0])

    unsub()
  })
})
