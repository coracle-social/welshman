import {Address, NAMED_BOOKMARKS} from "@welshman/util"
import {BookmarkSet, BookmarkSetReader, BookmarkSetWriter} from "@welshman/domain"
import {projectFrom} from "@welshman/store"
import type {Projection} from "@welshman/store"
import {DerivedPlugin} from "./base.js"
import {Network} from "./network.js"
import {Domain} from "./domain.js"
import type {IApp} from "../app.js"

export type BookmarkSetFields = {
  title: string
  description?: string
  image?: string
}

/**
 * NIP-51 bookmark sets (kind 30003), many per author, keyed by address.
 */
export class BookmarkSets extends DerivedPlugin<BookmarkSetReader> {
  constructor(app: IApp) {
    super(app, {
      filters: [{kinds: [NAMED_BOOKMARKS]}],
      eventToItem: app.use(Domain).reader(BookmarkSet),
      getKey: set => set.address(),
    })
  }

  fetch(address: string, relayHints: string[] = []) {
    const {pubkey, identifier = ""} = Address.from(address)

    return this.app
      .use(Network)
      .loadUsingOutbox(pubkey, {kinds: [NAMED_BOOKMARKS], "#d": [identifier]}, relayHints)
  }

  forAuthor = (pubkey: string): Projection<BookmarkSetReader[]> =>
    projectFrom(this.all, sets => sets.filter(set => set.author() === pubkey))

  loadForAuthor = (pubkey: string, relayHints: string[] = []) =>
    this.app.use(Network).loadAllUsingOutbox(pubkey, {kinds: [NAMED_BOOKMARKS]}, relayHints)

  create = async (fields: BookmarkSetFields) => {
    const writer = this.app.use(Domain).writer(BookmarkSet).setIdentifier().setTitle(fields.title)

    if (fields.description) writer.setDescription(fields.description)
    if (fields.image) writer.setImage(fields.image)

    return this.app.use(Domain).command(writer)
  }

  update = async (address: string, fn: (writer: BookmarkSetWriter) => void) => {
    const set = await this.forceLoad(address)

    if (!set) throw new Error(`Unknown bookmark set ${address}`)

    const writer = this.app.use(Domain).writer(BookmarkSet, set)

    fn(writer)

    return this.app.use(Domain).command(writer)
  }
}
