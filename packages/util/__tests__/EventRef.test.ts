import {describe, it, expect} from "vitest"
import {naddrEncode, neventEncode, noteEncode} from "nostr-tools/nip19"
import {Address} from "../src/Address"
import {EventRef} from "../src/EventRef"
import type {TrustedEvent} from "../src/Events"

const id = "a".repeat(64)
const pubkey = "b".repeat(64)
const relay = "wss://relay.example.com/"

describe("EventRef", () => {
  it("names an author by pubkey whichever pointer it came from", () => {
    expect(EventRef.fromPointer({id, author: pubkey, kind: 1, relays: [relay]})).toMatchObject({
      id,
      pubkey,
      kind: 1,
      relays: [relay],
    })
    expect(EventRef.fromPointer({kind: 30023, pubkey, identifier: "post"})).toMatchObject({
      kind: 30023,
      pubkey,
      identifier: "post",
      relays: [],
    })
  })

  it("builds from an event, an address, or either as a string", () => {
    const event = {id, pubkey, kind: 1, tags: [], content: "", created_at: 0, sig: ""}

    expect(EventRef.fromEvent(event as TrustedEvent, [relay])).toMatchObject({
      id,
      pubkey,
      kind: 1,
      identifier: undefined,
      relays: [relay],
    })

    const article = {...event, kind: 30023, tags: [["d", "post"]]}

    expect(EventRef.fromEvent(article as TrustedEvent).getAddressOrId()).toBe(
      `30023:${pubkey}:post`,
    )
    expect(EventRef.fromAddress(new Address(30023, pubkey, "post")).getIdOrAddress()).toBe(
      `30023:${pubkey}:post`,
    )
    expect(EventRef.fromString(`30023:${pubkey}:post`).getIdOrAddress()).toBe(
      `30023:${pubkey}:post`,
    )
    expect(EventRef.fromString(id, [relay])).toMatchObject({id, relays: [relay]})
  })

  it("prefers the id or the address, as asked", () => {
    const ref = new EventRef({id, kind: 30023, pubkey, identifier: "post"})

    expect(ref.getIdOrAddress()).toBe(id)
    expect(ref.getAddressOrId()).toBe(`30023:${pubkey}:post`)
    expect(new EventRef({id, kind: 1, pubkey}).getAddressOrId()).toBe(id)
    expect(new EventRef({kind: 0, pubkey, identifier: ""}).getIdOrAddress()).toBe(`0:${pubkey}:`)
    expect(new EventRef({pubkey}).getIdOrAddress()).toBeUndefined()
  })

  it("lists every key it can be found under", () => {
    const article = {id, pubkey, kind: 30023, tags: [["d", "post"]]}

    expect(new EventRef({id, kind: 30023, pubkey, identifier: "post"}).getIdAndAddress()).toEqual([
      id,
      `30023:${pubkey}:post`,
    ])
    expect(EventRef.fromEvent(article as TrustedEvent).getIdAndAddress()).toEqual([
      id,
      `30023:${pubkey}:post`,
    ])
    expect(new EventRef({id, kind: 1, pubkey}).getIdAndAddress()).toEqual([id])
    expect(new EventRef({pubkey}).getIdAndAddress()).toEqual([])
  })

  it("merges two references, keeping the first where they disagree", () => {
    const merged = EventRef.merge(
      {id, relays: [relay]},
      {id: "ff".repeat(32), pubkey, relays: [relay, "wss://other.example.com/"]},
    )

    expect(merged).toBeInstanceOf(EventRef)
    expect(merged).toMatchObject({id, pubkey, relays: [relay, "wss://other.example.com/"]})
  })

  it("filters by id or address, and by nothing when it names neither", () => {
    expect(new EventRef({id}).getFilters()).toEqual([{ids: [id]}])
    expect(new EventRef({kind: 30023, pubkey, identifier: "post"}).getFilters()).toEqual([
      {kinds: [30023], authors: [pubkey], "#d": ["post"]},
    ])
    expect(new EventRef({pubkey}).getFilters()).toEqual([])
  })

  it("selects its hints, where it was seen, and its author's outbox", () => {
    const ref = new EventRef({id, pubkey, relays: [relay]})

    expect(ref.getRelaySelections().map(selection => selection.route)).toEqual([
      {type: "relay", url: relay},
      {type: "seen", ref},
      {type: "eventOutbox", ref},
    ])
  })

  it("round-trips through nip19", () => {
    expect(EventRef.fromNip19(noteEncode(id))).toMatchObject({id})
    expect(
      EventRef.fromNip19(`nostr:${neventEncode({id, author: pubkey, relays: [relay]})}`),
    ).toMatchObject({id, pubkey, relays: [relay]})
    expect(
      EventRef.fromNip19(naddrEncode({kind: 30023, pubkey, identifier: "post", relays: []})),
    ).toMatchObject({kind: 30023, pubkey, identifier: "post"})
    expect(EventRef.fromNip19("npub1nonsense")).toBeUndefined()

    const nevent = new EventRef({id, pubkey, relays: [relay]}).toNip19()
    const naddr = new EventRef({kind: 30023, pubkey, identifier: "post"}).toNip19()

    expect(nevent && EventRef.fromNip19(nevent)).toMatchObject({id, pubkey, relays: [relay]})
    expect(naddr && EventRef.fromNip19(naddr)).toMatchObject({
      kind: 30023,
      pubkey,
      identifier: "post",
    })
    expect(new EventRef({pubkey}).toNip19()).toBeUndefined()
  })
})
