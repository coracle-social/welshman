import {isHex32, nthEq, removeUndefined, uniq} from "@welshman/lib"
import {
  NOTE,
  EventRef,
  addressTags,
  getAddress,
  getRelayHints,
  hexTags,
  isReplaceable,
  isShareableRelayUrl,
  matchTags,
  outbox,
  relays,
  tagValues,
} from "@welshman/util"
import type {TrustedEvent, RelaySelection} from "@welshman/util"
import {EventReader} from "../core/EventReader.js"
import {EventWriter} from "../core/EventWriter.js"
import {EventQuery} from "../core/EventQuery.js"
import {KindFactory} from "../core/Kind.js"

// An e tag carries its author after its hint and marker, where an a tag carries one in its address.
const toRef = (tag: string[]) =>
  tag[0] === "a"
    ? EventRef.fromString(tag[1], getRelayHints(tag))
    : new EventRef({
        id: tag[1],
        pubkey: isHex32(tag[4] ?? "") ? tag[4] : undefined,
        relays: getRelayHints(tag),
      })

// The e and a tags a reply gives one event read as one reference to it.
const readRef = (tags: string[][]) =>
  tags.length > 0 ? tags.map(toRef).reduce(EventRef.merge) : undefined

// NIP-01 kind-1 short text note, threaded by its NIP-10 e and a tags.
export class NoteReader extends EventReader {
  // An older client leaves e tags unmarked, the first naming the root and the last the parent.
  private threadTags() {
    const eTags = matchTags(hexTags("e"), this.event.tags)
    const tags = [...eTags, ...matchTags(addressTags("a"), this.event.tags)]
    const roots = tags.filter(nthEq(3, "root"))
    const replies = tags.filter(nthEq(3, "reply"))

    if (roots.length > 0 || replies.length > 0) {
      return {roots, replies}
    }

    const positional = eTags.filter(t => t[3] !== "mention")

    return {
      roots: positional.length > 1 ? positional.slice(0, 1) : [],
      replies: positional.slice(-1),
    }
  }

  root() {
    return readRef(this.threadTags().roots)
  }

  // A direct reply marks only the root, which is then also the note it answers.
  parent() {
    const {roots, replies} = this.threadTags()

    return readRef(replies) ?? readRef(roots)
  }
}

export class NoteWriter extends EventWriter<NoteReader> {
  // NIP-10 reply threading: p-tag the parent's participants and the root's author, then
  // e/a-tag the parent (and thread root) with the appropriate markers and relay hints.
  setParent(event: TrustedEvent) {
    // A note that marks no root answers the root itself, or is the root.
    const reader = event.kind === NOTE ? new NoteReader(NOTE, this.context, event) : undefined
    const root = reader?.root() ?? reader?.parent()
    const mark = root ? "reply" : "root"
    const participants = removeUndefined([
      event.pubkey,
      root?.pubkey,
      ...tagValues(hexTags("p"), event.tags),
    ])

    for (const pubkey of uniq(participants)) {
      this.addMention(pubkey)
    }

    if (root) {
      this.addRootTags(event, root)
    }

    const eTag = ["e", event.id, "", mark, event.pubkey]

    this.addTags(eTag)

    this.hint(outbox(event.pubkey)).then(url => {
      eTag[2] = url
    })

    if (isReplaceable(event)) {
      const aTag = ["a", getAddress(event), "", mark, event.pubkey]

      this.addTags(aTag)

      this.hint(outbox(event.pubkey)).then(url => {
        aTag[2] = url
      })
    }

    return this
  }

  // A root keeps a hint the parent already gave it, and is otherwise looked for where it is likely to be.
  private addRootTags(parent: TrustedEvent, root: EventRef) {
    const address = root.getAddress()?.toString()
    const hint = root.relays.find(isShareableRelayUrl)
    const pubkey = root.pubkey ?? ""
    const tags: string[][] = []

    if (root.id) {
      tags.push(["e", root.id, "", "root", pubkey])
    }

    if (address) {
      tags.push(["a", address, "", "root", pubkey])
    }

    for (const tag of tags) {
      this.addTags(tag)

      if (hint) {
        tag[2] = hint
      } else {
        this.hint(...this.rootSelections(parent, root)).then(url => {
          tag[2] = url
        })
      }
    }
  }

  // The root's author, the parent's participants, and any relays their tags hint at.
  private rootSelections(parent: TrustedEvent, root: EventRef): RelaySelection[] {
    const mentions = matchTags(hexTags("p"), parent.tags)
    const hints = uniq([...root.relays, ...mentions.flatMap(getRelayHints)])
    const selections: RelaySelection[] = []

    if (root.pubkey) {
      selections.push(outbox(root.pubkey, 10))
    }

    selections.push(...mentions.map(tag => outbox(tag[1])), ...relays(hints))

    return selections
  }
}

export class NoteQuery extends EventQuery {
  protected renderRoutes() {
    return [...this.authorRoutes(), ...this.mentionRoutes()]
  }
}

export const Note = new KindFactory({
  kind: NOTE,
  reader: NoteReader,
  writer: NoteWriter,
  query: NoteQuery,
})
