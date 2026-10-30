// @vitest-environment node
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {choice, range} from "@welshman/lib"
import type {TrustedEvent} from "@welshman/util"
import {connectSqlite, createSqliteHandler} from "../src"
import type {SqliteChange, SqliteConnection, SqliteOpen, SqliteRequest, WriteOp} from "../src"
import {makeEngine} from "./helpers/sqlite"

const randomHex = () =>
  Array.from(range(0, 64))
    .map(() => choice(Array.from("0123456789abcdef")))
    .join("")

const createEvent = (): TrustedEvent => ({
  kind: 1,
  content: "",
  tags: [],
  created_at: 0,
  pubkey: randomHex(),
  id: randomHex(),
  sig: "fake",
})

// Web locks as browsers grant them: one holder per name, the rest waiting in turn
const makeLocks = () => {
  const tails = new Map<string, Promise<void>>()

  return {
    request: (name: string, {signal}: {signal?: AbortSignal}, callback: () => Promise<void>) => {
      const previous = tails.get(name) ?? Promise.resolve()
      let release = () => {}

      tails.set(
        name,
        previous.then(() => new Promise<void>(resolve => (release = resolve))),
      )

      return previous.then(async () => {
        try {
          signal?.throwIfAborted()
          await callback()
        } finally {
          release()
        }
      })
    },
  }
}

// Workers over one database, as leading tabs open them, recording requests and commits in order
const makeWorkers = () => {
  const engine = makeEngine()
  const requests: string[] = []
  const committed: string[] = []

  const createWorker = () => {
    const handle = createSqliteHandler(engine)
    const worker = {
      onmessage: undefined as undefined | ((event: {data: unknown}) => void),
      postMessage: (message: SqliteOpen | SqliteRequest) => {
        if (!("type" in message)) {
          requests.push(message.id)
          setTimeout(() => {
            const reply = handle(structuredClone(message))

            if (reply.change?.type === "write") {
              committed.push(...reply.change.result.added)
            }

            worker.onmessage?.({data: reply})
          })
        }
      },
      terminate: () => {},
    }

    return worker as unknown as Worker
  }

  return {requests, committed, createWorker}
}

const publish = (event: TrustedEvent): WriteOp[] => [["publish", event, false]]

describe("connectSqlite", () => {
  let locks: ReturnType<typeof makeLocks>
  let connections: SqliteConnection[]

  beforeEach(() => {
    locks = makeLocks()
    connections = []
    vi.stubGlobal("navigator", {locks})
  })

  afterEach(() => {
    connections.forEach(connection => connection.close())
    vi.unstubAllGlobals()
  })

  const connect = (name: string, createWorker: () => Worker) => {
    const connection = connectSqlite({name, createWorker})

    connections.push(connection)

    return connection
  }

  it("answers a tab that doesn't lead through the one that does", async () => {
    const name = randomHex()
    const workers = makeWorkers()
    const createWorker = vi.fn(workers.createWorker)
    const leader = connect(name, createWorker)
    const follower = connect(name, createWorker)

    expect(await follower.call("count", [{}])).toBe(0)
    expect(await leader.call("count", [{}])).toBe(0)
    expect(createWorker).toHaveBeenCalledTimes(1)
  })

  it("tells every other tab the changes one commits, in the order they were committed", async () => {
    const name = randomHex()
    const workers = makeWorkers()
    const a = connect(name, workers.createWorker)
    const b = connect(name, workers.createWorker)
    const c = connect(name, workers.createWorker)
    const heard = {a: [] as string[], b: [] as string[], c: [] as string[]}
    const listen = (tab: keyof typeof heard) => (change: SqliteChange) => {
      if (change.type === "write") {
        heard[tab].push(...change.result.added)
      }
    }

    a.subscribe(listen("a"))
    b.subscribe(listen("b"))
    c.subscribe(listen("c"))

    const [e1, e2, e3] = [createEvent(), createEvent(), createEvent()]

    await Promise.all([
      a.call("write", publish(e1)),
      b.call("write", publish(e2)),
      a.call("write", publish(e3)),
    ])

    await vi.waitFor(() => expect(heard.c).toHaveLength(3))

    // A tab hears its own writes as the answers to its calls, and the rest in commit order
    expect(heard.c).toEqual(workers.committed)
    expect(heard.a).toEqual(workers.committed.filter(id => id === e2.id))
    expect(heard.b).toEqual(workers.committed.filter(id => id !== e2.id))
  })

  it("sends a call made before any tab leads once one does, and only once", async () => {
    const name = randomHex()
    const workers = makeWorkers()
    let releaseOldLeader = () => {}
    const oldLeaderGone = new Promise<void>(resolve => (releaseOldLeader = resolve))

    // A tab that led, holding the lock while it goes
    locks.request(`welshman-sqlite:${name}`, {}, () => oldLeaderGone)

    const tab = connect(name, workers.createWorker)
    const counted = tab.call("count", [{}])
    const other = connect(name, workers.createWorker)

    releaseOldLeader()

    expect(await counted).toBe(0)
    expect(await other.call("count", [{}])).toBe(0)

    // Another tab arriving asks who leads, which mustn't send pending calls again
    const late = connect(name, workers.createWorker)

    await Promise.all([other.call("count", [{}]), late.call("count", [{}])])

    expect(new Set(workers.requests).size).toBe(workers.requests.length)
  })

  it("answers every call with the failure of a worker that can't load", async () => {
    const name = randomHex()
    const createWorker = () => {
      const worker = {
        onerror: undefined as undefined | ((event: {message: string}) => void),
        postMessage: () => {},
        terminate: () => {},
      }

      setTimeout(() => worker.onerror?.({message: "worker not found"}))

      return worker as unknown as Worker
    }

    const leader = connect(name, createWorker)
    const follower = connect(name, createWorker)

    await expect(leader.call("count", [{}])).rejects.toThrow("worker not found")
    await expect(follower.call("count", [{}])).rejects.toThrow("worker not found")
  })

  it("sends a follower its answer alone, in order even when it arrives late", async () => {
    const name = randomHex()
    const workers = makeWorkers()
    const shared: object[] = []
    const postMessage = BroadcastChannel.prototype.postMessage
    const spy = vi.spyOn(BroadcastChannel.prototype, "postMessage").mockImplementation(function (
      this: BroadcastChannel,
      message: {type: string},
    ) {
      if (this.name === `welshman-sqlite:${name}`) {
        shared.push(message)
      }

      // A response that comes after its place in the order holds back what follows it
      if (message.type === "response") {
        setTimeout(() => postMessage.call(this, message), 200)
      } else {
        postMessage.call(this, message)
      }
    })

    const leader = connect(name, workers.createWorker)
    const follower = connect(name, workers.createWorker)
    const heard: string[] = []
    const event = createEvent()

    follower.subscribe(change => {
      if (change.type === "write") heard.push(...change.result.added)
    })

    const counted = follower.call("count", [{}])

    await vi.waitFor(() => expect(shared.some(message => "to" in message)).toBe(true), {
      interval: 1,
    })
    await leader.call("write", publish(event))
    await new Promise(resolve => setTimeout(resolve, 10))

    // The write came after the count, so the follower hears it only once the count is answered
    expect(heard).toEqual([])
    expect(await counted).toBe(0)
    expect(heard).toEqual([event.id])
    expect(shared.some(message => "response" in message)).toBe(false)

    spy.mockRestore()
  })

  it("lets go of the lock when closed, so another tab leads, and refuses calls after", async () => {
    const name = randomHex()
    const workers = makeWorkers()
    const first = connect(name, workers.createWorker)
    const second = connect(name, workers.createWorker)

    await first.call("count", [{}])

    first.close()

    expect(await second.call("count", [{}])).toBe(0)
    await expect(first.call("count", [{}])).rejects.toThrow("closed")
  })
})
