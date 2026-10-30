// @vitest-environment node
import {describe, expect, it} from "vitest"
import {noop} from "@welshman/lib"
import {NOTE, ROOM_META} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {get} from "../src/svelte"
import {
  deriveEventsById,
  deriveEventsByIdForUrl,
  deriveItemsByKey,
  deriveItemsByKeyByUrl,
} from "../src/derive"
import {SqliteRepository} from "../src/repository/adapters/sqlite/repository"
import {engineConnection, makeEngine, makeSqliteRepository, spyConnection} from "./helpers/sqlite"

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

// Long enough for the in-process engine, which answers after a turn of the event loop
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

const url = "wss://a.example"

describe("derivations over a sqlite repository", () => {
  it("seeds from the database, then follows what's written", async () => {
    const repository = await makeSqliteRepository()
    const first = makeEvent({id: "a".repeat(64)})
    const second = makeEvent({id: "b".repeat(64)})

    await repository.ready
    await repository.publish(first)

    const store = deriveEventsById({filters: [{kinds: [NOTE]}], repository})
    const unsub = store.subscribe(noop)

    await settle()

    expect(Array.from(get(store).keys())).toEqual([first.id])

    await repository.publish(second)

    expect(new Set(get(store).keys())).toEqual(new Set([first.id, second.id]))

    unsub()
  })

  it("keys events read back from a database by the relays it recorded", async () => {
    const engine = makeEngine()
    const writer = await makeSqliteRepository(engine)
    const event = makeEvent({id: "a".repeat(64), kind: ROOM_META, tags: [["d", "g"]]})

    await writer.ready
    writer.tracker.track(event.id, url)
    await writer.publish(event)

    // A fresh client over the same database knows nothing of the event until it reads it
    const repository = await makeSqliteRepository(engine)
    const collection = deriveItemsByKeyByUrl<TrustedEvent>({
      filters: [{kinds: [ROOM_META]}],
      repository,
      eventToItem: e => e,
      getKey: (_, relay) => `${relay}'g`,
    })

    expect((await collection.read(`${url}'g`))?.id).toBe(event.id)
  })

  it("picks up a stored event once the tracker sees it on the relay", async () => {
    const repository = await makeSqliteRepository()
    const note = makeEvent({id: "a".repeat(64)})

    await repository.ready
    repository.tracker.track(note.id, "wss://b.example")
    await repository.publish(note)

    const store = deriveEventsByIdForUrl({url, filters: [{kinds: [NOTE]}], repository})
    const unsub = store.subscribe(noop)

    await settle()

    expect(get(store).size).toBe(0)

    repository.tracker.track(note.id, url)

    await settle()

    expect(Array.from(get(store).keys())).toEqual([note.id])

    unsub()
  })

  it("reads an item written just before, once its batch has gone out", async () => {
    const repository = await SqliteRepository.open({connection: engineConnection()})
    const collection = deriveItemsByKey<TrustedEvent>({
      filters: [{kinds: [NOTE]}],
      repository,
      eventToItem: e => e,
      getKey: e => e.pubkey,
    })
    const unsub = collection.subscribe(noop)
    const note = makeEvent({id: "a".repeat(64)})

    await settle()

    // As when a fetch resolves with its events still waiting in the write batch
    repository.publish(note)

    expect((await collection.read(note.pubkey))?.id).toBe(note.id)

    unsub()
  })

  it("asks the database once when a relay's view first reads what it holds", async () => {
    const engine = makeEngine()
    const writer = await makeSqliteRepository(engine)
    const notes = ["a", "b", "c"].map(c => makeEvent({id: c.repeat(64)}))

    await writer.ready

    for (const note of notes) {
      writer.tracker.track(note.id, url)
      await writer.publish(note)
    }

    const methods: string[] = []
    const repository = await SqliteRepository.open({
      connection: spyConnection(engineConnection(engine), method => methods.push(method)),
      batchDelay: 0,
    })

    await repository.ready

    const store = deriveEventsByIdForUrl({url, filters: [{kinds: [NOTE]}], repository})
    const unsub = store.subscribe(noop)

    await settle()

    expect(get(store).size).toBe(3)
    expect(methods.filter(method => method === "query")).toHaveLength(1)

    unsub()
  })
})
