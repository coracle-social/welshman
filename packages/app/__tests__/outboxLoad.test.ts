import {describe, it, expect, vi} from "vitest"
import {Nip01Signer} from "@welshman/signer"
import {makeEvent, matchFilters, NOTE, RELAYS, MESSAGING_RELAYS} from "@welshman/util"
import type {Filter, TrustedEvent} from "@welshman/util"
import {MockAdapter, AdapterEvent, isRelayEvent} from "@welshman/net"
import type {ClientMessage, RelayMessage} from "@welshman/net"
import {App} from "../src/app.js"
import {appPolicyIngest} from "../src/policy.js"
import {Network} from "../src/plugins/network.js"
import {MessagingRelayLists} from "../src/plugins/messagingRelayLists.js"
import {RelayLists} from "../src/plugins/relayLists.js"

// Each relay answers a REQ with the events it holds, then eoses
const sockets = vi.hoisted(() => ({
  events: new Map<string, unknown[]>(),
  requests: [] as {url: string; message: unknown[]}[],
}))

// Net depends on isomorphic-ws and app does not, so the mock targets net's copy
vi.mock("../../net/node_modules/isomorphic-ws", () => {
  const WebSocket = vi.fn(function (this: any, url: string) {
    this.url = url
    setTimeout(() => this.onopen())
  })

  WebSocket.prototype.send = function (this: any, data: string) {
    const message = JSON.parse(data)

    if (message[0] === "REQ") {
      sockets.requests.push({url: this.url, message})

      setTimeout(() => {
        for (const event of sockets.events.get(this.url) || []) {
          this.onmessage({data: JSON.stringify(["EVENT", message[1], event])})
        }

        this.onmessage({data: JSON.stringify(["EOSE", message[1]])})
      }, 10)
    }
  }

  WebSocket.prototype.close = function (this: any) {
    this.onclose?.()
  }

  return {default: WebSocket}
})

// Two indexers, of which only the slower to answer carries the relay list.
const QUIET = "wss://quiet.example.com/"
const SLOW = "wss://slow.example.com/"
const MAIL = "wss://mail.example.com/"

type Relay = {events: TrustedEvent[]; delay: number}

type OnRequest = (url: string, filters: Filter[]) => void

// A relay serves what it holds after its own delay, then eoses.
const makeAdapter = (app: App, url: string, {events, delay}: Relay, onRequest?: OnRequest) => {
  const adapter: MockAdapter = new MockAdapter(url, (message: ClientMessage) => {
    if (message[0] === "REQ") {
      const [_, id, ...filters] = message

      onRequest?.(url, filters as Filter[])

      setTimeout(() => {
        for (const event of events) {
          if (matchFilters(filters as Filter[], event)) {
            adapter.receive(["EVENT", id, event])
          }
        }

        adapter.receive(["EOSE", id])
      }, delay)
    }
  })

  // The app's own ingest policy listens to sockets, and a mock adapter has none.
  adapter.on(AdapterEvent.Receive, (message: RelayMessage) => {
    if (isRelayEvent(message)) {
      app.repository.publish(message[2])
    }
  })

  return adapter
}

const makeApp = (relays: Record<string, Relay>, onRequest?: OnRequest) => {
  const app: App = new App({
    config: {getIndexerRelays: () => [QUIET, SLOW]},
    getAdapter: (url: string) => makeAdapter(app, url, relays[url], onRequest),
  })

  return app
}

describe("loading over the outbox model", () => {
  // The 10050 is reachable only through the 10002, so a relay list reported absent while the
  // indexer holding it is still answering leaves the messaging relay list unasked for.
  it("waits for every indexer before concluding an author has no relay list", async () => {
    const signer = Nip01Signer.ephemeral()
    const pubkey = await signer.getPubkey()

    const relayList = await signer.sign(makeEvent(RELAYS, {tags: [["r", MAIL, "write"]]}))
    const messagingRelayList = await signer.sign(
      makeEvent(MESSAGING_RELAYS, {tags: [["relay", MAIL]]}),
    )

    const app = makeApp({
      [QUIET]: {events: [], delay: 10},
      [SLOW]: {events: [relayList], delay: 200},
      [MAIL]: {events: [messagingRelayList], delay: 10},
    })

    const list = await app.use(MessagingRelayLists).load(pubkey)

    expect(list?.urls()).toEqual([MAIL])
  })

  it("asks an indexer for a batch of relay lists in one request", async () => {
    const signers = [Nip01Signer.ephemeral(), Nip01Signer.ephemeral(), Nip01Signer.ephemeral()]
    const pubkeys = await Promise.all(signers.map(signer => signer.getPubkey()))
    const relayLists = await Promise.all(
      signers.map(signer => signer.sign(makeEvent(RELAYS, {tags: [["r", MAIL, "write"]]}))),
    )

    sockets.events.set(SLOW, relayLists)

    // Real sockets, since socketPolicyMultiplex is what merges the loads
    const app = new App({
      config: {getIndexerRelays: () => [QUIET, SLOW]},
      policies: [appPolicyIngest],
    })

    const lists = await Promise.all(pubkeys.map(pubkey => app.use(RelayLists).load(pubkey)))

    expect(lists.map(list => list?.urls())).toEqual([[MAIL], [MAIL], [MAIL]])
    expect(sockets.requests.map(request => request.url).sort()).toEqual([QUIET, SLOW])

    for (const {message} of sockets.requests) {
      const filters = message.slice(2) as Filter[]

      expect(filters.length).toBe(1)
      expect(filters[0].authors?.slice().sort()).toEqual(pubkeys.slice().sort())
    }
  })
})

describe("one-shot requests", () => {
  const makeNoteApp = async () => {
    const signer = Nip01Signer.ephemeral()
    const note = await signer.sign(makeEvent(NOTE, {content: "hi"}))

    return {
      note,
      app: makeApp({
        [QUIET]: {events: [], delay: 10},
        [SLOW]: {events: [note], delay: 200},
      }),
    }
  }

  it("resolve once every relay has answered", async () => {
    const {app, note} = await makeNoteApp()

    const events = await app.use(Network).load({
      relays: [QUIET, SLOW],
      filters: [{kinds: [NOTE]}],
      timeout: 3000,
    })

    expect(events.map(e => e.id)).toEqual([note.id])
  })

  it("resolve at a threshold once that share of relays has answered", async () => {
    const {app} = await makeNoteApp()

    const events = await app.use(Network).load({
      relays: [QUIET, SLOW],
      filters: [{kinds: [NOTE]}],
      timeout: 3000,
      threshold: 0.5,
    })

    expect(events).toEqual([])
  })
})
