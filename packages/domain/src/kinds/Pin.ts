import {isHex32, spec} from "@welshman/lib"
import type {Maybe} from "@welshman/lib"
import {
  PIN,
  Address,
  EventRef,
  addressTags,
  hexTags,
  getRelayHints,
  matchTag,
  tagSpec,
  tagValue,
  tagValues,
  topicTags,
} from "@welshman/util"
import {EventReader} from "../core/EventReader.js"
import {EventWriter} from "../core/EventWriter.js"
import {EventQuery} from "../core/EventQuery.js"
import {KindFactory} from "../core/Kind.js"

// A NIP-73 external content id, such as a url or an isbn, with the kind its `k` tag names.
export type ExternalRef = {external: string; kind?: string}

// A pin references exactly one piece of content: a nostr event by id (`e`) or address (`a`), or an external id (`i`).
export type PinReference = EventRef | ExternalRef

const REFERENCE_KEYS = ["e", "a", "i", "k"]

// Pinboards-NIP kind-39067 pin — a single pinned item. Pins reference one or
// more boards via `A` tags (none means it's a profile pin). Kind 39067 sits in
// the parameterized-replaceable range, so each pin needs its own unique `d`
// tag (see `PinWriter`) — otherwise every pin from the same author would
// collide at the same address and replace one another.
export class PinReader extends EventReader {
  boards() {
    return tagValues(tagSpec("A"), this.event.tags)
  }

  isProfilePin() {
    return this.boards().length === 0
  }

  // Tags from another client may be malformed, so an id or an address pubkey that isn't hex is dropped.
  reference() {
    const e = matchTag(hexTags("e"), this.event.tags)
    const a = matchTag(addressTags("a"), this.event.tags)
    const i = matchTag(tagSpec("i"), this.event.tags)
    let reference: Maybe<PinReference>

    if (e) {
      reference = new EventRef({id: e[1], relays: getRelayHints(e)})
    } else if (a && isHex32(Address.from(a[1]).pubkey)) {
      reference = EventRef.fromAddress(Address.from(a[1], getRelayHints(a)))
    } else if (i) {
      const kind = tagValue(tagSpec("k"), this.event.tags)

      reference = {external: i[1], kind}
    }

    return reference
  }

  title() {
    return tagValue(tagSpec("title"), this.event.tags)
  }

  topics() {
    return tagValues(topicTags("t"), this.event.tags)
  }
}

export class PinWriter extends EventWriter<PinReader> {
  setTitle(title: string) {
    return this.dropTags(spec(["title"])).addTags(["title", title])
  }

  addBoard(address: string) {
    return this.addTags(["A", address])
  }

  removeBoard(address: string) {
    return this.dropTags(t => t[0] === "A" && t[1] === address)
  }

  setEvent(id: string, relay?: string) {
    return this.dropReference().addTags(relay ? ["e", id, relay] : ["e", id])
  }

  setAddress(address: string, relay?: string) {
    return this.dropReference().addTags(relay ? ["a", address, relay] : ["a", address])
  }

  setExternal(id: string, kind?: string) {
    this.dropReference().addTags(["i", id])

    return kind ? this.addTags(["k", kind]) : this
  }

  // An address names whichever version is current, so a reference carrying one pins by it.
  setReference(reference: PinReference) {
    if (reference instanceof EventRef) {
      const address = reference.getAddress()
      const relay = reference.relays[0]

      if (address) {
        this.setAddress(address.toString(), relay)
      } else if (reference.id) {
        this.setEvent(reference.id, relay)
      }
    } else {
      this.setExternal(reference.external, reference.kind)
    }

    return this
  }

  setTopics(topics: string[]) {
    return this.dropTags(spec(["t"])).addTags(...topics.map(topic => ["t", topic]))
  }

  // A pin references exactly one item, so replace any existing reference.
  private dropReference() {
    return this.dropTags(t => REFERENCE_KEYS.includes(t[0] as string))
  }

  validate() {
    super.validate()

    if (!this.extraTags.some(t => ["e", "a", "i"].includes(t[0] as string))) {
      throw new Error("A pin must reference content via an e, a, or i tag")
    }
  }
}

export class PinQuery extends EventQuery {
  protected renderRoutes() {
    return this.authorRoutes()
  }
}

export const Pin = new KindFactory({
  kind: PIN,
  reader: PinReader,
  writer: PinWriter,
  query: PinQuery,
})
