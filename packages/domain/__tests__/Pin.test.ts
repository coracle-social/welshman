import {describe, it, expect} from "vitest"
import {PIN, NOTE, EventRef} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {Pin} from "../src/kinds/Pin"
import {buildTemplate, read, write} from "./helpers.js"

const pubkey = "ee".repeat(32)

const board = `30067:${pubkey}:japan-trip-2024`
const board2 = `30067:${pubkey}:best-photos-2024`
const eventId = "11".repeat(32)
const address = `30023:${"22".repeat(32)}:tokyo-guide`
const relay = "wss://relay.example.com"

const makeEvent = (o: Partial<TrustedEvent> = {}): TrustedEvent =>
  ({
    id: "ff".repeat(32),
    pubkey,
    created_at: 0,
    kind: PIN,
    tags: [],
    content: "",
    sig: "00".repeat(64),
    ...o,
  }) as TrustedEvent

describe("Pin", () => {
  it("reads boards and an event reference", async () => {
    const reader = await read(
      Pin,
      makeEvent({
        content: "Sunrise at Mt. Fuji",
        tags: [
          ["A", board],
          ["e", eventId, relay],
        ],
      }),
    )

    expect(reader.boards()).toEqual([board])
    expect(reader.isProfilePin()).toBe(false)
    expect(reader.reference()).toBeInstanceOf(EventRef)
    expect(reader.reference()).toMatchObject({id: eventId, relays: [relay]})
    expect(reader.content()).toBe("Sunrise at Mt. Fuji")
  })

  it("reads an address reference", async () => {
    const reader = await read(
      Pin,
      makeEvent({
        tags: [
          ["A", board],
          ["a", address, relay],
        ],
      }),
    )

    const reference = reader.reference()

    expect(reference).toMatchObject({kind: 30023, identifier: "tokyo-guide", relays: [relay]})
    expect(reference instanceof EventRef && reference.getAddress()?.toString()).toBe(address)
  })

  it("reads an external reference with its kind", async () => {
    const reader = await read(
      Pin,
      makeEvent({
        tags: [
          ["A", board],
          ["i", "isbn:9784805311981"],
          ["k", "isbn"],
          ["title", "Japan Travel Guide"],
        ],
      }),
    )

    expect(reader.reference()).toEqual({external: "isbn:9784805311981", kind: "isbn"})
    expect(reader.title()).toBe("Japan Travel Guide")
  })

  it("treats a pin with no board as a profile pin", async () => {
    const reader = await read(
      Pin,
      makeEvent({
        tags: [
          ["e", eventId],
          ["t", "photography"],
        ],
      }),
    )

    expect(reader.boards()).toEqual([])
    expect(reader.isProfilePin()).toBe(true)
    expect(reader.topics()).toEqual(["photography"])
  })

  it("builds a pin to multiple boards", async () => {
    const tmpl = await buildTemplate(
      write(Pin).setIdentifier("id1").addBoard(board).addBoard(board2).setEvent(eventId),
    )

    expect(tmpl.kind).toBe(PIN)
    expect(tmpl.tags.filter(t => t[0] === "A")).toEqual([
      ["A", board],
      ["A", board2],
    ])
    expect(tmpl.tags).toContainEqual(["e", eventId])
  })

  it("includes a relay hint when given", async () => {
    const tmpl = await buildTemplate(write(Pin).setIdentifier("id1").setEvent(eventId, relay))

    expect(tmpl.tags).toContainEqual(["e", eventId, relay])
  })

  it("references exactly one item — a new reference replaces the old", async () => {
    const tmpl = await buildTemplate(
      write(Pin).setIdentifier("id1").setEvent(eventId).setExternal("isbn:9784805311981", "isbn"),
    )

    expect(tmpl.tags.some(t => t[0] === "e")).toBe(false)
    expect(tmpl.tags).toContainEqual(["i", "isbn:9784805311981"])
    expect(tmpl.tags).toContainEqual(["k", "isbn"])
  })

  it("drops an id that isn't hex", async () => {
    const reader = await read(
      Pin,
      makeEvent({
        tags: [
          ["e", "not-an-id"],
          ["i", "https://example.com/"],
        ],
      }),
    )

    expect(reader.reference()).toEqual({external: "https://example.com/", kind: undefined})
  })

  it("setReference writes whichever reference it's given", async () => {
    const address = `30023:${eventId}:article`
    const byEvent = await buildTemplate(
      write(Pin)
        .setIdentifier("id1")
        .setReference(new EventRef({id: eventId, relays: [relay]})),
    )
    const byAddress = await buildTemplate(
      write(Pin).setIdentifier("id1").setReference(EventRef.fromString(address)),
    )
    const byBoth = await buildTemplate(
      write(Pin)
        .setIdentifier("id1")
        .setReference(
          new EventRef({id: eventId, kind: 30023, pubkey: eventId, identifier: "article"}),
        ),
    )
    const byExternal = await buildTemplate(
      write(Pin).setIdentifier("id1").setReference({external: "isbn:9784805311981", kind: "isbn"}),
    )

    expect(byEvent.tags).toContainEqual(["e", eventId, relay])
    expect(byAddress.tags).toContainEqual(["a", address])
    expect(byBoth.tags).toContainEqual(["a", address])
    expect(byBoth.tags.some(tag => tag[0] === "e")).toBe(false)
    expect(byExternal.tags).toContainEqual(["i", "isbn:9784805311981"])
    expect(byExternal.tags).toContainEqual(["k", "isbn"])
  })

  it("removeBoard drops only the matching board", async () => {
    const tmpl = await buildTemplate(
      write(Pin)
        .setIdentifier("id1")
        .addBoard(board)
        .addBoard(board2)
        .setEvent(eventId)
        .removeBoard(board),
    )

    expect(tmpl.tags.filter(t => t[0] === "A")).toEqual([["A", board2]])
  })

  it("round-trips an existing pin without duplicating tags", async () => {
    const reader = await read(
      Pin,
      makeEvent({
        content: "comment",
        tags: [
          ["d", "id1"],
          ["A", board],
          ["e", eventId, relay],
          ["title", "My Pin"],
          ["zzz", "x"],
        ],
      }),
    )

    const tmpl = await buildTemplate(write(Pin, reader))

    expect(tmpl.tags.filter(t => t[0] === "d")).toEqual([["d", "id1"]])
    expect(tmpl.tags.filter(t => t[0] === "A")).toEqual([["A", board]])
    expect(tmpl.tags.filter(t => t[0] === "e")).toEqual([["e", eventId, relay]])
    expect(tmpl.tags).toContainEqual(["title", "My Pin"])
    expect(tmpl.tags).toContainEqual(["zzz", "x"])
    expect(tmpl.content).toBe("comment")
  })

  it("requires a content reference", async () => {
    await expect(buildTemplate(write(Pin).setIdentifier("id1").addBoard(board))).rejects.toThrow(
      /reference/,
    )
  })

  it("requires a d tag", async () => {
    await expect(buildTemplate(write(Pin).setEvent(eventId))).rejects.toThrow(/d tag/)
  })

  it("throws on the wrong kind", async () => {
    await expect(read(Pin, makeEvent({kind: NOTE}))).rejects.toThrow()
  })
})
