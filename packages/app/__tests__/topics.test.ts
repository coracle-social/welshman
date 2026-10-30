import {describe, it, expect} from "vitest"
import {DELETE} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {App} from "../src/app.js"
import {Topics} from "../src/plugins/topics.js"

let nextId = 0

const makeNote = (tags: string[][], overrides: Partial<TrustedEvent> = {}): TrustedEvent =>
  ({
    id: `t${nextId++}`.padStart(64, "0"),
    pubkey: "a".repeat(64),
    kind: 1,
    created_at: 0,
    content: "",
    tags,
    sig: "00".repeat(64),
    ...overrides,
  }) as TrustedEvent

// Recounts are throttled to one a second
const settle = () => new Promise(resolve => setTimeout(resolve, 1100))

describe("Topics", () => {
  it("counts the topics already stored, then follows the store", async () => {
    const app = new App()
    const first = makeNote([["t", "#nostr"]])

    await app.repository.publish(first)
    await app.repository.publish(
      makeNote([
        ["t", "nostr"],
        ["t", "zaps"],
      ]),
    )

    const topics = app.use(Topics)
    const unsubscribe = topics.byName.$.subscribe(() => {})

    await Promise.resolve()

    expect(topics.byName.get().get("nostr")?.count).toBe(2)
    expect(topics.byName.get().get("zaps")?.count).toBe(1)

    await app.repository.publish(
      makeNote([["t", "deleted"]], {kind: DELETE, tags: [["e", first.id]]}),
    )
    await settle()

    expect(topics.byName.get().get("nostr")?.count).toBe(1)

    unsubscribe()
    app.cleanup()
  })

  it("counts a topic however its tags are cased", async () => {
    const app = new App()

    await app.repository.publish(makeNote([["t", "Nostr"]]))
    await app.repository.publish(makeNote([["t", "nostr"]]))

    const topics = app.use(Topics)
    const unsubscribe = topics.byName.$.subscribe(() => {})

    await Promise.resolve()

    expect(topics.byName.get().get("nostr")?.count).toBe(2)
    expect(topics.byName.get().has("Nostr")).toBe(false)

    unsubscribe()
    app.cleanup()
  })
})
