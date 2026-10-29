import {COMMANDS} from "@welshman/util"
import {CommandList, CommandListReader, CommandListWriter} from "@welshman/domain"
import {DerivedPlugin} from "./base.js"
import type {Projection} from "@welshman/store"
import {Network} from "./network.js"
import {Domain} from "./domain.js"
import type {IApp} from "../app.js"

/**
 * NIP-CD installed slash command lists (kind 10992), keyed by pubkey. Loaded via
 * the outbox model (the author's write relays), so it depends on the relay-list
 * collection. The addresses point at kind-31992 definitions.
 */
export class CommandLists extends DerivedPlugin<CommandListReader> {
  constructor(app: IApp) {
    super(app, {
      filters: [{kinds: [COMMANDS]}],
      eventToItem: app.use(Domain).reader(CommandList),
      getKey: list => list.author(),
    })
  }

  fetch(pubkey: string, relayHints: string[] = []) {
    return this.app.use(Network).loadUsingOutbox(pubkey, {kinds: [COMMANDS]}, relayHints)
  }

  addresses = (pubkey: string): Projection<string[]> =>
    this.project(pubkey, list => list?.addresses() ?? [])

  update = (fn: (writer: CommandListWriter) => void) =>
    this.app.use(Domain).update(CommandList, this.forceLoad, fn)

  addCommand = (address: string, relayHint?: string) =>
    this.update(writer => writer.addCommand(address, relayHint))

  addCommandPrivately = (address: string, relayHint?: string) =>
    this.update(writer => writer.addCommandPrivately(address, relayHint))

  removeCommand = (address: string) => this.update(writer => writer.removeCommand(address))
}
