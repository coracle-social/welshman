import {describe, it, expect} from "vitest"
import {makeSecret, COMMAND, COMMANDS, NOTE} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {Nip01Signer} from "@welshman/signer"
import {CommandList} from "../src/kinds/CommandList"
import {buildTemplate, buildEvent, read, write} from "./helpers.js"

const signer = new Nip01Signer(makeSecret())
const pubkey = "ee".repeat(32)

const addressA = `${COMMAND}:${"22".repeat(32)}:8f2c1a`
const addressB = `${COMMAND}:${"33".repeat(32)}:ban`

const makeEvent = (o: Partial<TrustedEvent> = {}): TrustedEvent =>
  ({
    id: "ff".repeat(32),
    pubkey,
    created_at: 0,
    kind: COMMANDS,
    tags: [],
    content: "",
    sig: "00".repeat(64),
    ...o,
  }) as TrustedEvent

describe("CommandList", () => {
  it("reads installed definition addresses", async () => {
    const reader = await read(
      CommandList,
      makeEvent({
        tags: [
          ["a", addressA, "wss://relay.example"],
          ["alt", "x"],
        ],
      }),
    )

    expect(reader.addresses()).toEqual([addressA])
    expect(reader.includes(addressA)).toBe(true)
    expect(reader.includes(addressB)).toBe(false)
  })

  it("round-trips without duplicating represented tags", async () => {
    const reader = await read(
      CommandList,
      makeEvent({
        tags: [
          ["a", addressA],
          ["alt", "x"],
        ],
      }),
    )

    const tmpl = await buildTemplate(write(CommandList, reader), signer)

    expect(tmpl.tags.filter(t => t[0] === "a").length).toBe(1)
    expect(tmpl.tags).toContainEqual(["alt", "x"])
  })

  it("adds and removes commands via a fresh builder", async () => {
    const tmpl = await buildTemplate(
      write(CommandList)
        .addCommand(addressA, "wss://relay.example/")
        .addCommand(addressB)
        .removeCommand(addressA),
      signer,
    )

    expect(tmpl.kind).toBe(COMMANDS)
    expect(tmpl.tags).toContainEqual(["a", addressB, ""])
    expect(tmpl.tags.some(t => t[1] === addressA)).toBe(false)
  })

  it("round-trips public and private commands through encryption", async () => {
    const event = await buildEvent(
      write(CommandList).addCommand(addressA).addCommandPrivately(addressB),
      signer,
    )

    const decrypted = await read(CommandList, event, signer)

    expect(decrypted.decrypted).toBe(true)
    expect(decrypted.addresses().sort()).toEqual([addressA, addressB].sort())

    const publicOnly = await read(CommandList, event)

    expect(publicOnly.decrypted).toBe(false)
    expect(publicOnly.addresses()).toEqual([addressA])
  })

  it("throws on the wrong kind", async () => {
    await expect(read(CommandList, makeEvent({kind: NOTE}))).rejects.toThrow()
  })
})
