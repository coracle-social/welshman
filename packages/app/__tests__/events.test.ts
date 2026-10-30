import {describe, it, expect} from "vitest"
import {makeEvent} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {App} from "../src/app.js"
import {Events} from "../src/plugins/events.js"

const URL = "wss://relay.example.com/"

let nextId = 0

const createEvent = (created_at: number): TrustedEvent => ({
  ...makeEvent(1, {created_at}),
  pubkey: "a".repeat(64),
  id: `e${nextId++}`.padStart(64, "0"),
  sig: "00".repeat(64),
})

describe("Events", () => {
  it("reads the repository fresh through any view's load", async () => {
    const app = new App()
    const older = createEvent(100)
    const newer = createEvent(200)
    const events = app.use(Events)

    app.repository.tracker.track(newer.id, URL)
    await app.repository.publish(older)
    await app.repository.publish(newer)

    expect(await events.all([{kinds: [1]}]).load()).toHaveLength(2)
    expect(await events.asc([{kinds: [1]}]).load()).toEqual([older, newer])
    expect(await events.desc([{kinds: [1]}]).load()).toEqual([newer, older])
    expect(await events.forUrl(URL, [{kinds: [1]}]).load()).toEqual([newer])

    app.cleanup()
  })
})
