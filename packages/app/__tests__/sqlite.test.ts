// @vitest-environment node
import {describe, it, expect} from "vitest"
import {ROOM_META, makeEvent, seen} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {Relay} from "@welshman/domain"
import {makeEngine, makeSqliteRepository} from "../../store/__tests__/helpers/sqlite"
import {App} from "../src/app.js"
import {Relays} from "../src/plugins/relays.js"
import {Rooms, makeRoomKey} from "../src/plugins/rooms.js"
import {Router} from "../src/plugins/router.js"

const URL = "wss://relay.example.com/"
const RELAY = "f".repeat(64)

const createEvent = (kind: number, extra: Partial<TrustedEvent> = {}): TrustedEvent => ({
  ...makeEvent(kind),
  pubkey: "a".repeat(64),
  id: "1".repeat(64),
  sig: "00".repeat(64),
  ...extra,
})

describe("App over sqlite", () => {
  it("loads a room the fetch has stored but the database hasn't yet reported", async () => {
    const app = new App({repository: await makeSqliteRepository()})
    const meta = createEvent(ROOM_META, {pubkey: RELAY, tags: [["d", "general"]]})
    const rooms = app.use(Rooms)

    app.use(Relays).set(URL, new Relay(URL, {self: RELAY}))

    // As the network would, the fetch hands its events to the repository without waiting on them
    rooms.fetch = async () => {
      app.repository.tracker.track(meta.id, URL)
      app.repository.publish(meta)
    }

    const room = await rooms.load(makeRoomKey(URL, "general"))

    expect(room?.meta?.event.id).toBe(meta.id)

    app.cleanup()
  })

  it("routes to where an event was seen, though nothing has read it yet", async () => {
    const engine = makeEngine()
    const event = createEvent(1)
    const writer = await makeSqliteRepository(engine)

    writer.tracker.track(event.id, URL)
    await writer.publish(event)

    const app = new App({repository: await makeSqliteRepository(engine)})

    expect(await app.use(Router).resolveRoute(seen({id: event.id}).route)).toEqual([URL])

    app.cleanup()
  })
})
