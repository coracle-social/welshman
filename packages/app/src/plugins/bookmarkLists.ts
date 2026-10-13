import {BOOKMARKS} from "@welshman/util"
import {BookmarkList, BookmarkListReader, BookmarkListWriter} from "@welshman/domain"
import {DerivedPlugin} from "./base.js"
import {Network} from "./network.js"
import {Domain} from "./domain.js"
import type {IApp} from "../app.js"

/**
 * NIP-51 bookmark lists (kind 10003), keyed by pubkey. Private entries are
 * NIP-44 encrypted, so decoding is asynchronous.
 */
export class BookmarkLists extends DerivedPlugin<BookmarkListReader> {
  constructor(app: IApp) {
    super(app, {
      filters: [{kinds: [BOOKMARKS]}],
      eventToItem: app.use(Domain).reader(BookmarkList),
      getKey: list => list.author(),
    })
  }

  fetch(pubkey: string, relayHints: string[] = []) {
    return this.app.use(Network).loadUsingOutbox(pubkey, {kinds: [BOOKMARKS]}, relayHints)
  }

  update = (fn: (writer: BookmarkListWriter) => void) =>
    this.app.use(Domain).update(BookmarkList, this.forceLoad, fn)

  bookmarkPublicly = (tag: string[]) => this.update(writer => writer.bookmarkPublicly(tag))

  bookmarkPrivately = (tag: string[]) => this.update(writer => writer.bookmarkPrivately(tag))

  removeBookmark = (value: string) => this.update(writer => writer.removeBookmark(value))
}
