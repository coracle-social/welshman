import {spec, uniq} from "@welshman/lib"
import {MESSAGE, getIdOrAddress} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {renderQuote} from "../behaviors/Quote.js"
import type {Quote} from "../behaviors/Quote.js"
import {EventReader} from "../core/EventReader.js"
import {EventWriter} from "../core/EventWriter.js"
import {EventQuery} from "../core/EventQuery.js"
import {KindFactory} from "../core/Kind.js"
import type {KindContext} from "../core/Kind.js"

// NIP-C7 kind-9 chat message.
export class MessageReader extends EventReader {
  // The message this one replies to, named by the first `q` tag.
  parent(): Quote | undefined {
    return this.quotes()[0]
  }
}

export class MessageWriter extends EventWriter<MessageReader> {
  // Chat lives on the relay hosting it, so the caller pins one with `setRoom` (a
  // NIP-29 room) or `forceRoutes`.
  readonly requiresRelays = true

  // The message this one replies to, tagged ahead of whatever else it quotes.
  parentQuote?: Quote

  constructor(kind: number, context: KindContext, reader?: MessageReader) {
    super(kind, context, reader)

    // An edit owns the parent it inherits, so clearParent and setParent can move it.
    this.parentQuote = reader?.parent()
  }

  // Replies to `event`, p-tagging its author so the reply reaches them.
  setParent(event: TrustedEvent) {
    this.clearParent()
    this.addMention(event.pubkey)
    this.parentQuote = {value: getIdOrAddress(event), pubkey: event.pubkey}

    return this
  }

  clearParent() {
    const {parentQuote} = this

    if (parentQuote) {
      if (parentQuote.pubkey) {
        this.dropTags(spec(["p", parentQuote.pubkey]))
      }

      this.removeQuote(parentQuote.value)
    }

    this.parentQuote = undefined

    return this
  }

  // No relay hint: a reply and the message it answers are both on the relay
  // hosting the chat.
  protected renderDomainTags() {
    const {parentQuote} = this
    const tags: string[][] = []

    // Tag the parent only if nothing has — `addQuote`, or the event being edited.
    if (parentQuote && !this.extraTags.some(spec(["q", parentQuote.value]))) {
      tags.push(renderQuote({...parentQuote, relay: undefined}))
    }

    return tags
  }
}

export class MessageQuery extends EventQuery {
  // Replies to `event`. A replaceable event is quoted by the address that follows
  // its updates, but another client may have quoted the id, so ask for both.
  forParent(event: TrustedEvent) {
    return this.addTag("q", uniq([event.id, getIdOrAddress(event)]))
  }

  // A chat view comes from the relay hosting it, which the caller pins with
  // `setRoom` or `setRoutes`.
  protected renderRoutes() {
    return []
  }
}

export const Message = new KindFactory({
  kind: MESSAGE,
  reader: MessageReader,
  writer: MessageWriter,
  query: MessageQuery,
})
