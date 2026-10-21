import {spec} from "@welshman/lib"
import {ROOM_CREATE_INVITE, tagSpec, tagValue} from "@welshman/util"
import {EventReader} from "../core/EventReader.js"
import {EventWriter} from "../core/EventWriter.js"
import {EventQuery} from "../core/EventQuery.js"
import {KindFactory} from "../core/Kind.js"

// NIP-29 kind-9009 create-invite op. A join request carrying the "code" as its claim is let in.
export class RoomCreateInviteReader extends EventReader {
  code() {
    return tagValue(tagSpec("code"), this.event.tags)
  }
}

export class RoomCreateInviteWriter extends EventWriter<RoomCreateInviteReader> {
  readonly requiresRelays = true

  setCode(code: string) {
    return this.dropTags(spec(["code"])).addTags(["code", code])
  }

  validate() {
    super.validate()

    if (!this.roomTag?.[1]) {
      throw new Error("RoomCreateInvite requires a room")
    }
  }
}

export class RoomCreateInviteQuery extends EventQuery {
  protected renderRoutes() {
    return []
  }
}

export const RoomCreateInvite = new KindFactory({
  kind: ROOM_CREATE_INVITE,
  reader: RoomCreateInviteReader,
  writer: RoomCreateInviteWriter,
  query: RoomCreateInviteQuery,
})
