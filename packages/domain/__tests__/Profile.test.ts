import {describe, it, expect} from "vitest"
import {makeSecret, PROFILE, NOTE} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {Nip01Signer} from "@welshman/signer"
import {Profile, displayPubkey} from "../src/kinds/Profile"
import {buildEvent, read, write} from "./helpers.js"

const signer = new Nip01Signer(makeSecret())
const pubkey = "ee".repeat(32)

const makeEvent = (overrides: Partial<TrustedEvent> = {}): TrustedEvent =>
  ({
    id: "ff".repeat(32),
    pubkey,
    created_at: 0,
    kind: PROFILE,
    tags: [],
    content: "",
    sig: "00".repeat(64),
    ...overrides,
  }) as TrustedEvent

describe("Profile", () => {
  it("parses and re-signs profile content", async () => {
    const event = makeEvent({
      content: JSON.stringify({name: "alice", about: "hi"}),
      tags: [["alt", "profile"]],
    })

    const profile = await read(Profile, event)

    expect(profile.values.name).toBe("alice")
    expect(profile.name()).toBe("alice")
    expect(profile.display()).toBe("alice")

    const signed = await buildEvent(write(Profile, profile), signer)

    expect(signed.kind).toBe(PROFILE)
    expect(JSON.parse(signed.content).name).toBe("alice")
    // Source tags are preserved.
    expect(signed.tags).toEqual([["alt", "profile"]])
  })

  it("falls back to display_name and drops it on rewrite", async () => {
    const profile = await read(
      Profile,
      makeEvent({content: JSON.stringify({display_name: "Alice", about: "hi"})}),
    )

    expect(profile.name()).toBe("Alice")
    expect(profile.values.display_name).toBeUndefined()

    const signed = await buildEvent(write(Profile, profile), signer)

    expect(JSON.parse(signed.content)).toEqual({name: "Alice", about: "hi"})
  })

  it("prefers name over display_name", async () => {
    const profile = await read(
      Profile,
      makeEvent({content: JSON.stringify({name: "alice", display_name: "Alice"})}),
    )

    expect(profile.name()).toBe("alice")
    expect(profile.values.display_name).toBeUndefined()
  })

  it("derives lnurl from a lud16 address", async () => {
    const profile = await read(
      Profile,
      makeEvent({content: JSON.stringify({lud16: "alice@example.com"})}),
    )

    expect(profile.lnurl()).toBeTruthy()
  })

  it("seeds the builder from the reader and edits values", async () => {
    const profile = await read(Profile, makeEvent({content: JSON.stringify({name: "alice"})}))

    const event = await buildEvent(write(Profile, profile).setAbout("hello"), signer)
    const updated = await read(Profile, event)

    expect(updated.name()).toBe("alice")
    expect(updated.about()).toBe("hello")
  })

  it("display falls back to a shortened npub", async () => {
    const profile = await read(Profile, makeEvent({content: "{}"}))

    expect(profile.display()).toBe(displayPubkey(pubkey))
  })

  it("throws on the wrong kind", async () => {
    await expect(read(Profile, makeEvent({kind: NOTE}))).rejects.toThrow()
  })
})
