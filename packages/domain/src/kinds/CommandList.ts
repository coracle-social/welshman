import {uniq, spec} from "@welshman/lib"
import {COMMANDS, addressTags, tagValues} from "@welshman/util"
import {ListReader} from "../core/ListReader.js"
import {ListWriter} from "../core/ListWriter.js"
import {EventQuery} from "../core/EventQuery.js"
import {KindFactory} from "../core/Kind.js"

// NIP-CD kind-10992 installed slash commands list — kind-31992 definitions, as `a` tags.
export class CommandListReader extends ListReader {
  addresses() {
    return uniq(tagValues(addressTags("a"), this.tags()))
  }

  includes(address: string) {
    return this.addresses().includes(address)
  }
}

export class CommandListWriter extends ListWriter<CommandListReader> {
  addCommand(address: string, relayHint?: string) {
    return this.addPublic(["a", address, relayHint || ""])
  }

  addCommandPrivately(address: string, relayHint?: string) {
    return this.addPrivate(["a", address, relayHint || ""])
  }

  removeCommand(address: string) {
    return this.dropTags(spec(["a", address]))
  }
}

export class CommandListQuery extends EventQuery {
  protected renderRoutes() {
    return this.authorRoutes()
  }
}

export const CommandList = new KindFactory({
  kind: COMMANDS,
  reader: CommandListReader,
  writer: CommandListWriter,
  query: CommandListQuery,
})
