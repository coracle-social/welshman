import {describe, it, expect} from "vitest"
import {makeSecret, NOTE, FOLLOWS, hexTags, tagValues} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {Nip01Signer} from "@welshman/signer"
import {Note} from "../src/kinds/Note"
import {PUBKEY_OUTBOX, buildTemplate, markerResolver, read, write} from "./helpers.js"

const signer = new Nip01Signer(makeSecret())
const pubkey = "ee".repeat(32)
const parentId = "aa".repeat(32)
const parentPubkey = "bb".repeat(32)

const makeEvent = (o: Partial<TrustedEvent> = {}): TrustedEvent =>
  ({
    id: "ff".repeat(32),
    pubkey,
    created_at: 0,
    kind: NOTE,
    tags: [],
    content: "",
    sig: "00".repeat(64),
    ...o,
  }) as TrustedEvent

describe("Note", () => {
  it("builds a reply that p-tags the parent author and e-tags the parent id", async () => {
    const parent = makeEvent({id: parentId, pubkey: parentPubkey})

    const tmpl = await buildTemplate(write(Note).setContent("hi").setParent(parent), signer)

    expect(tmpl.kind).toBe(NOTE)
    expect(tmpl.content).toBe("hi")
    expect(tagValues(hexTags("p"), tmpl.tags)).toContain(parentPubkey)
    expect(tagValues(hexTags("e"), tmpl.tags)).toContain(parentId)
  })

  it("round-trips a kind-1 event", async () => {
    const event = makeEvent({
      content: "gm",
      tags: [
        ["p", parentPubkey],
        ["t", "nostr"],
      ],
    })

    const reader = await read(Note, event)

    expect(reader.content()).toBe("gm")
    expect(reader.tags()).toEqual([
      ["p", parentPubkey],
      ["t", "nostr"],
    ])
  })

  it("reads and writes NIP-30 emoji tags", async () => {
    const reader = await read(
      Note,
      makeEvent({
        content: "gm :blobcat:",
        tags: [["emoji", "blobcat", "https://example.com/blobcat.png", "30030:abc:blobcats"]],
      }),
    )

    expect(reader.emojis()).toEqual([
      {shortcode: "blobcat", url: "https://example.com/blobcat.png", address: "30030:abc:blobcats"},
    ])

    // Optional emoji-set address, and dedup by shortcode.
    const tmpl = await buildTemplate(
      write(Note)
        .setContent(":a: :b:")
        .addEmoji("a", "https://example.com/a.png")
        .addEmoji("b", "https://example.com/b.png", "30030:abc:set")
        .addEmoji("a", "https://example.com/a2.png")
        .removeEmoji("b"),
      signer,
    )

    expect(tmpl.tags.filter(t => t[0] === "emoji")).toEqual([
      ["emoji", "a", "https://example.com/a2.png"],
    ])
  })

  it("reads and writes NIP-57 zap-split tags", async () => {
    const reader = await read(
      Note,
      makeEvent({
        tags: [
          ["zap", parentPubkey, "", "2"],
          ["zap", pubkey, "", "1"],
        ],
      }),
    )

    expect(reader.zapSplits()).toEqual([
      {pubkey: parentPubkey, relay: undefined, weight: 2},
      {pubkey: pubkey, relay: undefined, weight: 1},
    ])

    const tmpl = await buildTemplate(
      write(Note)
        .setContent("gm")
        .addZapSplit(parentPubkey, 3)
        .addZapSplit(pubkey)
        .removeZapSplit(pubkey),
      signer,
    )

    expect(tmpl.tags.filter(t => t[0] === "zap")).toEqual([["zap", parentPubkey, "", "3"]])
  })

  it("throws on the wrong kind", async () => {
    await expect(read(Note, makeEvent({kind: FOLLOWS}))).rejects.toThrow()
  })
})

describe("NoteReader", () => {
  const rootId = "11".repeat(32)
  const rootPubkey = "22".repeat(32)
  const relay = "wss://relay.example.com/"
  const address = `30023:${rootPubkey}:post`

  it("reads a top-level note as having no root or parent", async () => {
    const note = await read(Note, makeEvent({tags: [["q", rootId]]}))

    expect(note.root()).toBeUndefined()
    expect(note.parent()).toBeUndefined()
  })

  it("reads marked root and reply tags, with the author and relay each carries", async () => {
    const note = await read(
      Note,
      makeEvent({
        tags: [
          ["e", rootId, relay, "root", rootPubkey],
          ["e", parentId, "junk", "reply", parentPubkey],
        ],
      }),
    )

    expect(note.root()).toMatchObject({id: rootId, pubkey: rootPubkey, relays: [relay]})
    expect(note.parent()).toMatchObject({id: parentId, pubkey: parentPubkey, relays: []})
  })

  it("answers the root of a direct reply", async () => {
    const note = await read(Note, makeEvent({tags: [["e", rootId, "", "root"]]}))

    expect(note.root()?.id).toBe(rootId)
    expect(note.parent()?.id).toBe(rootId)
  })

  it("reads an e and an a tag naming one event as one reference", async () => {
    const note = await read(
      Note,
      makeEvent({
        tags: [
          ["e", rootId, "", "root", rootPubkey],
          ["a", address, relay, "root", rootPubkey],
        ],
      }),
    )

    expect(note.root()).toMatchObject({
      id: rootId,
      kind: 30023,
      identifier: "post",
      relays: [relay],
    })
    expect(note.root()?.getAddressOrId()).toBe(address)
  })

  it("reads unmarked e tags by position", async () => {
    const mentionId = "33".repeat(32)
    const single = await read(Note, makeEvent({tags: [["e", parentId]]}))
    const several = await read(
      Note,
      makeEvent({
        tags: [
          ["e", rootId],
          ["e", mentionId],
          ["e", parentId],
        ],
      }),
    )

    expect(single.root()).toBeUndefined()
    expect(single.parent()?.id).toBe(parentId)
    expect(several.root()?.id).toBe(rootId)
    expect(several.parent()?.id).toBe(parentId)
  })

  it("skips ids and addresses that aren't valid", async () => {
    const note = await read(
      Note,
      makeEvent({
        tags: [
          ["e", "not-an-id", "", "reply"],
          ["e", rootId, "", "root"],
        ],
      }),
    )

    expect(note.parent()?.id).toBe(rootId)
  })
})

describe("NoteWriter.setParent", () => {
  const rootId = "11".repeat(32)
  const rootPubkey = "22".repeat(32)
  const relay = "wss://relay.example.com/"
  const reply = (parent: TrustedEvent) =>
    buildTemplate(write(Note, undefined, markerResolver).setParent(parent), signer)

  it("marks a top-level parent as the root", async () => {
    const tmpl = await reply(makeEvent({id: parentId, pubkey: parentPubkey}))

    expect(tmpl.tags).toContainEqual(["e", parentId, PUBKEY_OUTBOX, "root", parentPubkey])
  })

  it("carries a direct reply's root forward, with the hint it gave", async () => {
    const tmpl = await reply(
      makeEvent({
        id: parentId,
        pubkey: parentPubkey,
        tags: [["e", rootId, relay, "root", rootPubkey]],
      }),
    )

    expect(tmpl.tags).toContainEqual(["e", rootId, relay, "root", rootPubkey])
    expect(tmpl.tags).toContainEqual(["e", parentId, PUBKEY_OUTBOX, "reply", parentPubkey])
    expect(tagValues(hexTags("p"), tmpl.tags)).toEqual([parentPubkey, rootPubkey])
  })

  it("looks for a root with no hint on its author's outbox", async () => {
    const tmpl = await reply(
      makeEvent({
        id: parentId,
        pubkey: parentPubkey,
        tags: [
          ["e", rootId, "", "root", rootPubkey],
          ["e", "33".repeat(32), "", "reply"],
        ],
      }),
    )

    expect(tmpl.tags).toContainEqual(["e", rootId, PUBKEY_OUTBOX, "root", rootPubkey])
  })

  it("carries an addressed root as both an e and an a tag", async () => {
    const address = `30023:${rootPubkey}:post`
    const tmpl = await reply(
      makeEvent({
        id: parentId,
        pubkey: parentPubkey,
        tags: [
          ["e", rootId, relay, "root", rootPubkey],
          ["a", address, relay, "root", rootPubkey],
        ],
      }),
    )

    expect(tmpl.tags).toContainEqual(["e", rootId, relay, "root", rootPubkey])
    expect(tmpl.tags).toContainEqual(["a", address, relay, "root", rootPubkey])
  })

  it("takes an older parent's only e tag as the root", async () => {
    const tmpl = await reply(makeEvent({id: parentId, pubkey: parentPubkey, tags: [["e", rootId]]}))

    expect(tmpl.tags.some(t => t[0] === "e" && t[1] === rootId && t[3] === "root")).toBe(true)
    expect(tmpl.tags).toContainEqual(["e", parentId, PUBKEY_OUTBOX, "reply", parentPubkey])
  })

  it("reads no thread from a parent of another kind", async () => {
    const tmpl = await reply(
      makeEvent({
        id: parentId,
        pubkey: parentPubkey,
        kind: 30023,
        tags: [
          ["d", "post"],
          ["e", rootId],
        ],
      }),
    )

    expect(tmpl.tags.some(t => t[1] === rootId)).toBe(false)
    expect(tmpl.tags).toContainEqual([
      "a",
      `30023:${parentPubkey}:post`,
      PUBKEY_OUTBOX,
      "root",
      parentPubkey,
    ])
  })
})
