import {uniq} from "@welshman/lib"
import {BOOKMARKS, addressTags, hexTags, tagSpec, tagValues, topicTags} from "@welshman/util"
import {ListReader} from "../core/ListReader.js"
import {ListWriter} from "../core/ListWriter.js"
import {EventQuery} from "../core/EventQuery.js"
import {KindFactory} from "../core/Kind.js"

// NIP-51's four bookmark tags: a note, an addressable event, a topic and a url.
const isBookmark = (tag: string[]) => ["e", "a", "t", "r"].includes(tag[0])

// NIP-51 kind-10003 bookmark list. `BookmarkSet` (kind 30003) extends these classes.
export class BookmarkListReader extends ListReader {
  bookmarks() {
    return this.tags().filter(isBookmark)
  }

  ids() {
    return uniq(tagValues(hexTags("e"), this.tags()))
  }

  addresses() {
    return uniq(tagValues(addressTags("a"), this.tags()))
  }

  topics() {
    return uniq(tagValues(topicTags("t"), this.tags()))
  }

  urls() {
    return uniq(tagValues(tagSpec("r"), this.tags()))
  }
}

export class BookmarkListWriter<
  Reader extends BookmarkListReader = BookmarkListReader,
> extends ListWriter<Reader> {
  // A value is bookmarked once, so bookmarking it again replaces the earlier entry.
  bookmarkPublicly(tag: string[]) {
    return this.removeBookmark(tag[1]).addPublic(tag)
  }

  bookmarkPrivately(tag: string[]) {
    return this.removeBookmark(tag[1]).addPrivate(tag)
  }

  removeBookmark(value: string) {
    return this.dropTags(tag => isBookmark(tag) && tag[1] === value)
  }
}

export class BookmarkListQuery extends EventQuery {
  protected renderRoutes() {
    return this.authorRoutes()
  }
}

export const BookmarkList = new KindFactory({
  kind: BOOKMARKS,
  reader: BookmarkListReader,
  writer: BookmarkListWriter,
  query: BookmarkListQuery,
})
