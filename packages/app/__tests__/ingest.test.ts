import {describe, expect, it, vi} from "vitest"
import {Nip01Signer} from "@welshman/signer"
import {makeEvent, NOTE} from "@welshman/util"
import {App} from "../src/app.js"

vi.mock("isomorphic-ws", () => ({
  default: {close: vi.fn(), send: vi.fn(), onopen: vi.fn()},
}))

const URL = "wss://relay.example.com/"

describe("app.ingestEvent", () => {
  it("records the event and the relay it came from", async () => {
    const app = new App({policies: []})
    const event = await Nip01Signer.ephemeral().sign(makeEvent(NOTE))

    await app.ingestEvent(event, URL)

    expect(await app.repository.getEvent(event.id)).toEqual(event)
    expect(app.repository.tracker.getRelays(event.id)).toEqual(new Set([URL]))
  })

  it("skips ephemeral kinds", async () => {
    const app = new App({policies: []})
    const event = await Nip01Signer.ephemeral().sign(makeEvent(20001))

    await app.ingestEvent(event, URL)

    expect(await app.repository.getEvent(event.id)).toBeUndefined()
  })
})
