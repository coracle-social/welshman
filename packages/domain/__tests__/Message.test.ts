import {describe, it, expect} from "vitest"
import {makeSecret, Address, LONG_FORM, MESSAGE, NOTE} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {naddrEncode, neventEncode, noteEncode} from "nostr-tools/nip19"
import {Nip01Signer} from "@welshman/signer"
import {Message, getContentQuote} from "../src/kinds/Message"
import {
  buildTemplate,
  publishRelays,
  read,
  write,
  query,
  queryRelays,
  markerResolver,
  PUBKEY_OUTBOX,
} from "./helpers.js"

const signer = new Nip01Signer(makeSecret())
const pubkey = "ee".repeat(32)
const parentId = "cc".repeat(32)
const parentPubkey = "dd".repeat(32)
const quotedId = "ab".repeat(32)
const ROOM_RELAY = "wss://room.example.com/"
const PARENT_RELAY = "wss://parent.example.com/"

const nevent = neventEncode({id: parentId, relays: [PARENT_RELAY], author: parentPubkey})

// A replaceable event is quoted by address rather than id.
const article = {kind: LONG_FORM, pubkey: parentPubkey, identifier: "x"}
const address = new Address(article.kind, article.pubkey, article.identifier).toString()
const naddr = naddrEncode({...article, relays: [PARENT_RELAY]})

const makeEvent = (overrides: Partial<TrustedEvent> = {}): TrustedEvent =>
  ({
    id: "ff".repeat(32),
    pubkey,
    created_at: 0,
    kind: MESSAGE,
    tags: [["h", "general"]],
    content: "",
    sig: "00".repeat(64),
    ...overrides,
  }) as TrustedEvent

const parentEvent = makeEvent({id: parentId, pubkey: parentPubkey, content: "the tide turns"})

describe("getContentQuote", () => {
  it("reads an nevent or note from the content's first line", () => {
    expect(getContentQuote(`nostr:${nevent}\nyes`)).toEqual({
      value: parentId,
      relay: PARENT_RELAY,
      pubkey: parentPubkey,
    })

    expect(getContentQuote(`nostr:${noteEncode(parentId)}\nyes`)).toEqual({value: parentId})
  })

  it("reads every reference form a client might write", () => {
    const expected = {value: parentId, relay: PARENT_RELAY, pubkey: parentPubkey}

    expect(getContentQuote(`NOSTR:${nevent}\nyes`)).toEqual(expected)
    expect(getContentQuote(`web+nostr:${nevent}\nyes`)).toEqual(expected)
    expect(getContentQuote(`nostr:${nevent}\r\nyes`)).toEqual(expected)
    // A quote and nothing else, with or without the trailing blank line.
    expect(getContentQuote(`nostr:${nevent}`)).toEqual(expected)
    expect(getContentQuote(`nostr:${nevent}\n\n`)).toEqual(expected)
  })

  it("reads an naddr, which names an address rather than an id", () => {
    expect(getContentQuote(`nostr:${naddr}\n\nyes`)).toEqual({
      value: address,
      relay: PARENT_RELAY,
      pubkey: parentPubkey,
    })
  })

  it("reads a reference written without the nostr: prefix", () => {
    expect(getContentQuote(`${nevent}\nyes`)).toEqual({
      value: parentId,
      relay: PARENT_RELAY,
      pubkey: parentPubkey,
    })

    expect(getContentQuote(`${noteEncode(parentId)}\nyes`)).toEqual({value: parentId})
  })

  it("ignores content that doesn't open with an event reference", () => {
    expect(getContentQuote("GM")).toBeUndefined()
    expect(getContentQuote("hello\nworld")).toBeUndefined()
    expect(getContentQuote(`yes\nnostr:${nevent}`)).toBeUndefined()
    expect(getContentQuote(`${nevent}yes`)).toBeUndefined()
    expect(getContentQuote("nostr:nevent1notbech32\nyes")).toBeUndefined()
    expect(getContentQuote(`nostr:${"npub1".padEnd(20, "q")}\nyes`)).toBeUndefined()
  })
})

describe("Message", () => {
  it("reads content with nothing quoted", async () => {
    const message = await read(Message, makeEvent({content: "GM"}))

    expect(message.content()).toBe("GM")
    expect(message.parent()).toBeUndefined()
    expect(message.quotes()).toEqual([])
  })

  it("reads the message a q tag names as the parent", async () => {
    const event = makeEvent({
      content: "yes",
      tags: [
        ["h", "general"],
        ["q", parentId, PARENT_RELAY, parentPubkey],
      ],
    })

    expect((await read(Message, event)).parent()).toEqual({
      value: parentId,
      relay: PARENT_RELAY,
      pubkey: parentPubkey,
    })
  })

  // A writer tags the parent ahead of what else it quotes, so a share and a reply are ordered.
  it("takes the first q tag, whatever follows it", async () => {
    const event = makeEvent({
      content: "yes",
      tags: [
        ["h", "general"],
        ["q", parentId, "", parentPubkey],
        ["q", quotedId, "", pubkey],
      ],
    })

    expect((await read(Message, event)).parent()?.value).toBe(parentId)
  })

  it("reads a replaceable parent by the address its q tag names", async () => {
    const event = makeEvent({content: "yes", tags: [["q", address, "", parentPubkey]]})

    expect((await read(Message, event)).parent()).toEqual({value: address, pubkey: parentPubkey})
  })

  it("reads the parent off the tag of a reply that embeds it too", async () => {
    const event = makeEvent({
      content: `nostr:${nevent}\n\nyes`,
      tags: [
        ["h", "general"],
        ["q", parentId, PARENT_RELAY, parentPubkey],
      ],
    })

    expect((await read(Message, event)).parent()?.value).toBe(parentId)
  })

  it("reads no parent from a reference nothing tags", async () => {
    const event = makeEvent({content: `nostr:${nevent}\n\nyes`})

    expect((await read(Message, event)).parent()).toBeUndefined()
  })

  it("replies to an event, tagging and mentioning its author", async () => {
    const tmpl = await buildTemplate(
      write(Message, undefined, markerResolver)
        .setContent("yes")
        .setParent(parentEvent)
        .setRoom(ROOM_RELAY, "general"),
      signer,
    )

    // The q tag names the author, and the p tag is what a mention feed filters on.
    expect(tmpl.tags).toContainEqual(["q", parentId, "", parentPubkey])
    expect(tmpl.tags).toContainEqual(["p", parentPubkey, PUBKEY_OUTBOX])
    expect(tmpl.tags).toContainEqual(["h", "general"])
    // The reply is its own message. Nothing of the parent reaches the content.
    expect(tmpl.content).toBe("yes")
  })

  it("tags the parent ahead of what the content quotes", async () => {
    const tmpl = await buildTemplate(
      write(Message, undefined, markerResolver)
        .setContent(`yes, see nostr:${nevent}`)
        .addTags(["q", quotedId, "", pubkey])
        .setParent(parentEvent)
        .setRoom(ROOM_RELAY, "general"),
      signer,
    )

    expect(tmpl.tags.filter(t => t[0] === "q")).toEqual([
      ["q", parentId, "", parentPubkey],
      ["q", quotedId, "", pubkey],
    ])
  })

  it("replies the same way whatever order it's built in", async () => {
    const build = (writer: ReturnType<typeof write<any, any, any>>) => buildTemplate(writer, signer)

    const before = await build(
      write(Message, undefined, markerResolver)
        .setParent(parentEvent)
        .setRoom(ROOM_RELAY, "general")
        .setContent("yes"),
    )

    const after = await build(
      write(Message, undefined, markerResolver)
        .setContent("yes")
        .setRoom(ROOM_RELAY, "general")
        .setParent(parentEvent),
    )

    expect(before.content).toBe(after.content)
    expect(before.tags).toEqual(after.tags)
  })

  it("drops the tag and the mention with the parent", async () => {
    const tmpl = await buildTemplate(
      write(Message, undefined, markerResolver)
        .setContent("yes")
        .setParent(parentEvent)
        .clearParent()
        .setRoom(ROOM_RELAY, "general"),
      signer,
    )

    expect(tmpl.content).toBe("yes")
    expect(tmpl.tags.filter(t => ["q", "p"].includes(t[0]))).toEqual([])
  })

  it("tags nothing when nothing replies", async () => {
    const tmpl = await buildTemplate(
      write(Message).setContent("GM").setRoom(ROOM_RELAY, "general"),
      signer,
    )

    expect(tmpl.tags.filter(t => t[0] === "q")).toEqual([])
  })

  it("quotes a replaceable parent by address", async () => {
    const parent = makeEvent({
      id: parentId,
      pubkey: parentPubkey,
      kind: LONG_FORM,
      tags: [["d", "x"]],
    })

    const tmpl = await buildTemplate(
      write(Message, undefined, markerResolver)
        .setContent("yes")
        .setParent(parent)
        .setRoom(ROOM_RELAY, "general"),
      signer,
    )

    expect(tmpl.tags).toContainEqual(["q", address, "", parentPubkey])
  })

  it("edits a message without dropping or doubling its tags", async () => {
    const event = makeEvent({
      content: `nostr:${nevent}\n\nyes`,
      tags: [
        ["q", parentId, PARENT_RELAY, parentPubkey],
        ["q", quotedId, "", pubkey],
        ["h", "general"],
        ["alt", "x"],
      ],
    })

    const writer = write(Message, await read(Message, event)).setRoom(ROOM_RELAY, "general")
    const tmpl = await buildTemplate(writer, signer)

    expect(tmpl.tags.filter(t => t[0] === "q")).toEqual([
      ["q", parentId, PARENT_RELAY, parentPubkey],
      ["q", quotedId, "", pubkey],
    ])
    expect(tmpl.tags.filter(t => t[0] === "h")).toEqual([["h", "general"]])
    // Unknown passthrough tag survives.
    expect(tmpl.tags).toContainEqual(["alt", "x"])
    // A reference an older client wrote into the content is the content's.
    expect(tmpl.content).toBe(`nostr:${nevent}\n\nyes`)
  })

  it("tags a parent once however it was already quoted", async () => {
    const quoted = makeEvent({
      content: `yes, see nostr:${nevent}`,
      tags: [
        ["h", "general"],
        ["q", parentId, PARENT_RELAY, parentPubkey],
      ],
    })

    // Promoting a mid-content quote to a reply, and quoting the parent a second
    // time with addQuote, both leave one tag.
    const promoted = await buildTemplate(
      write(Message, await read(Message, quoted))
        .setParent(parentEvent)
        .setRoom(ROOM_RELAY, "general"),
      signer,
    )

    expect(promoted.tags.filter(t => t[0] === "q")).toEqual([
      ["q", parentId, PARENT_RELAY, parentPubkey],
    ])

    const quotedTwice = await buildTemplate(
      write(Message)
        .setContent("yes")
        .setParent(parentEvent)
        .addQuote(parentEvent)
        .setRoom(ROOM_RELAY, "g"),
      signer,
    )

    expect(quotedTwice.tags.filter(t => t[0] === "q")).toEqual([["q", parentId, "", parentPubkey]])
  })

  it("reads back the quotes a writer is carrying", async () => {
    const writer = write(Message).setContent("yes").addQuote(parentEvent)

    expect(writer.quotes()).toEqual([{value: parentId, relay: undefined, pubkey: parentPubkey}])

    writer.removeQuote(parentId)

    expect(writer.quotes()).toEqual([])
  })

  it("requires an explicit relay, and publishes only there", async () => {
    await expect(buildTemplate(write(Message).setContent("GM"), signer)).rejects.toThrow()

    const writer = write(Message, undefined, markerResolver)
      .setContent("GM")
      .setRoom(ROOM_RELAY, "general")

    expect(await publishRelays(writer)).toEqual([ROOM_RELAY])
  })

  it("throws on the wrong kind", async () => {
    await expect(read(Message, makeEvent({kind: NOTE}))).rejects.toThrow()
  })
})

describe("MessageQuery", () => {
  it("queries replies by their parent", async () => {
    expect(await query(Message).forParent(parentEvent).renderFilters()).toEqual([
      {kinds: [MESSAGE], "#q": [parentId]},
    ])
  })

  it("queries the replies to a replaceable event by id and address", async () => {
    const parent = makeEvent({
      id: parentId,
      pubkey: parentPubkey,
      kind: LONG_FORM,
      tags: [["d", "x"]],
    })

    expect(await query(Message).forParent(parent).renderFilters()).toEqual([
      {kinds: [MESSAGE], "#q": [parentId, address]},
    ])
  })

  it("queries a room's messages from the relay hosting it", async () => {
    const q = query(Message, markerResolver).setRoom(ROOM_RELAY, "general").setLimit(100)

    expect(await q.renderFilters()).toEqual([{kinds: [MESSAGE], limit: 100, "#h": ["general"]}])
    expect(await queryRelays(q)).toEqual([ROOM_RELAY])
  })

  // Chat is relay-scoped, so a query infers no relays of its own.
  it("requests nothing until the caller pins a relay", async () => {
    expect(await queryRelays(query(Message, markerResolver).setAuthors([pubkey]))).toEqual([])
  })
})
