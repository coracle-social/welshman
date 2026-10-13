import {describe, it, expect} from "vitest"
import {makeSecret, ROOM_CREATE_INVITE, NOTE, tagSpec, tagValue} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {Nip01Signer} from "@welshman/signer"
import {RoomCreateInvite} from "../src/kinds/RoomCreateInvite"
import {buildTemplate, read, write} from "./helpers.js"

const signer = new Nip01Signer(makeSecret())
const pubkey = "ee".repeat(32)

const makeEvent = (overrides: Partial<TrustedEvent> = {}): TrustedEvent =>
  ({
    id: "ff".repeat(32),
    pubkey,
    created_at: 0,
    kind: ROOM_CREATE_INVITE,
    tags: [],
    content: "",
    sig: "00".repeat(64),
    ...overrides,
  }) as TrustedEvent

describe("RoomCreateInvite", () => {
  it("reads represented fields", async () => {
    const invite = await read(
      RoomCreateInvite,
      makeEvent({
        tags: [
          ["h", "room1"],
          ["code", "abc"],
        ],
      }),
    )

    expect(invite.room()).toBe("room1")
    expect(invite.code()).toBe("abc")
  })

  it("round-trips with no duplicated tags", async () => {
    const invite = await read(
      RoomCreateInvite,
      makeEvent({
        tags: [
          ["h", "room1"],
          ["code", "abc"],
          ["alt", "x"],
        ],
      }),
    )

    const tmpl = await buildTemplate(
      write(RoomCreateInvite, invite).setRoom("wss://relay.example.com/", "room1").setCode("def"),
      signer,
    )

    expect(tmpl.kind).toBe(ROOM_CREATE_INVITE)
    expect(tmpl.tags.filter(t => t[0] === "h").length).toBe(1)
    expect(tmpl.tags.filter(t => t[0] === "code").length).toBe(1)
    expect(tmpl.tags).toContainEqual(["code", "def"])
    expect(tmpl.tags).toContainEqual(["alt", "x"])
  })

  it("builds from a fresh builder", async () => {
    const tmpl = await buildTemplate(
      write(RoomCreateInvite).setRoom("wss://relay.example.com/", "room2").setCode("xyz"),
      signer,
    )

    expect(tagValue(tagSpec("h"), tmpl.tags)).toBe("room2")
    expect(tmpl.tags).toContainEqual(["code", "xyz"])
  })

  it("requires a room", async () => {
    await expect(buildTemplate(write(RoomCreateInvite).setCode("xyz"), signer)).rejects.toThrow()
  })

  it("throws on the wrong kind", async () => {
    await expect(read(RoomCreateInvite, makeEvent({kind: NOTE}))).rejects.toThrow()
  })
})
