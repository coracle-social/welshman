import {noop, randomId} from "@welshman/lib"
import type {Maybe} from "@welshman/lib"
import type {
  SqliteChange,
  SqliteConnection,
  SqliteExtension,
  SqliteOpen,
  SqliteReply,
  SqliteRequest,
  SqliteResponse,
  SqliteRpc,
} from "./protocol.js"

export type ConnectSqliteOptions = {
  name: string
  // Builds the dedicated worker that runs `serveSqlite`, in whatever way the bundler needs
  createWorker: () => Worker
}

type Call = {
  request: SqliteRequest
  resolve: (result: any) => void
  reject: (error: Error) => void
}

// A call the leader's worker answered, in the order it answered, with the change it committed
type Answered = {type: "answered"; to: string; id: string; change?: SqliteChange}

// Sent on the channel every tab shares
type SharedMessage = {type: "leader"; tab: string} | {type: "ask"} | Answered

// Sent on one tab's own channel
type InboxMessage =
  | {type: "request"; from: string; request: SqliteRequest}
  | {type: "response"; response: SqliteResponse}

const openChannel = (address: string) =>
  typeof BroadcastChannel === "undefined"
    ? undefined
    : new BroadcastChannel(`welshman-sqlite:${address}`)

/** Connect to sqlite database `name` through the tab that holds its lock and runs the worker. */
export const connectSqlite = <M extends SqliteExtension = Record<never, never>>({
  name,
  createWorker,
}: ConnectSqliteOptions): SqliteConnection<M> => {
  const tab = randomId()
  const calls = new Map<string, Call>()
  const listeners = new Set<(change: SqliteChange) => void>()
  const lock = new AbortController()
  const shared = openChannel(name)
  const inbox = openChannel(`${name}:${tab}`)
  const outboxes = new Map<string, BroadcastChannel>()
  let leading = false
  let worker: Maybe<Worker>
  let failure: Maybe<string>
  let leader: Maybe<string>
  let release: Maybe<() => void>
  let closed = false
  let counter = 0

  // Which tab asked each call the leader's worker is running
  const askers = new Map<string, string>()

  // The answers in commit order, and the responses to this tab's calls among them
  const answers: Answered[] = []
  const responses = new Map<string, SqliteResponse>()

  const outbox = (to: string) => {
    let channel = outboxes.get(to)

    if (!channel) {
      channel = openChannel(`${name}:${to}`)

      if (channel) {
        outboxes.set(to, channel)
      }
    }

    return channel
  }

  const notify = (change: SqliteChange) => {
    for (const listener of listeners) {
      listener(change)
    }
  }

  const settle = (response: SqliteResponse) => {
    const call = calls.get(response.id)

    responses.delete(response.id)

    if (call) {
      calls.delete(response.id)

      if ("error" in response) {
        call.reject(new Error(response.error))
      } else {
        call.resolve(response.result)
      }
    }
  }

  // Hear answers in commit order, a tab's own as its call's answer, waiting for its response
  const drain = () => {
    let waiting = false

    while (!waiting && answers.length > 0) {
      const {to, id, change} = answers[0]
      const response = responses.get(id)

      if (to !== tab || !calls.has(id)) {
        answers.shift()

        if (to !== tab && change) notify(change)
      } else if (response) {
        answers.shift()
        settle(response)
      } else {
        waiting = true
      }
    }
  }

  // The asker gets the response to itself, and every tab the answer's place in the order
  const answer = ({response, change}: SqliteReply) => {
    const to = askers.get(response.id)

    askers.delete(response.id)

    if (to === tab) {
      if (change) {
        shared?.postMessage({type: "answered", to, id: response.id, change} satisfies SharedMessage)
      }

      settle(response)
      drain()
    } else if (to) {
      outbox(to)?.postMessage({type: "response", response} satisfies InboxMessage)
      shared?.postMessage({type: "answered", to, id: response.id, change} satisfies SharedMessage)

      if (change) notify(change)
    }
  }

  // A worker that failed answers nothing, so its calls and any after get the failure instead
  const fail = (error: string) => {
    failure = error

    for (const id of Array.from(askers.keys())) {
      answer({response: {id, error}})
    }
  }

  const run = (request: SqliteRequest, from: string) => {
    askers.set(request.id, from)

    if (failure) {
      answer({response: {id: request.id, error: failure}})
    } else {
      worker?.postMessage(request)
    }
  }

  // Until a leader is known, a call waits in `calls` for one to announce itself
  const send = (request: SqliteRequest) => {
    if (leading) {
      run(request, tab)
    } else if (leader) {
      outbox(leader)?.postMessage({type: "request", from: tab, request} satisfies InboxMessage)
    }
  }

  // Calls made before this leader was known, or sent to one that has gone, go to it in order
  const follow = (tabThatLeads: string) => {
    if (leader !== tabThatLeads) {
      leader = tabThatLeads

      for (const call of calls.values()) {
        send(call.request)
      }
    }
  }

  const lead = () => {
    leading = true

    try {
      worker = createWorker()
      worker.onmessage = ({data}: MessageEvent<SqliteReply>) => answer(data)
      worker.onerror = (event: ErrorEvent) => fail(event.message || "The sqlite worker failed")
      worker.postMessage({type: "open", name} satisfies SqliteOpen)
    } catch (e) {
      fail(String(e))
    }

    follow(tab)
    shared?.postMessage({type: "leader", tab} satisfies SharedMessage)
  }

  if (shared && inbox) {
    shared.onmessage = ({data}: MessageEvent<SharedMessage>) => {
      switch (data.type) {
        case "leader":
          follow(data.tab)
          break
        case "ask":
          if (leading) {
            shared.postMessage({type: "leader", tab} satisfies SharedMessage)
          }
          break
        case "answered":
          answers.push(data)
          drain()
          break
      }
    }

    inbox.onmessage = ({data}: MessageEvent<InboxMessage>) => {
      switch (data.type) {
        case "request":
          if (leading) {
            run(data.request, data.from)
          }
          break
        case "response":
          if (calls.has(data.response.id)) {
            responses.set(data.response.id, data.response)
            drain()
          }
          break
      }
    }

    shared.postMessage({type: "ask"} satisfies SharedMessage)
  }

  // Hold the lock until the connection or the tab closes, which takes the worker with it
  if (typeof navigator !== "undefined" && navigator.locks) {
    navigator.locks
      .request(`welshman-sqlite:${name}`, {signal: lock.signal}, () => {
        lead()

        return new Promise<void>(resolve => {
          release = resolve
        })
      })
      .catch(noop)
  } else {
    lead()
  }

  const call = ((method: string, ...args: unknown[]) =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error("The sqlite connection is closed"))
      } else {
        const request = {id: `${tab}:${counter++}`, method, args}

        calls.set(request.id, {request, resolve, reject})
        send(request)
      }
    })) as SqliteRpc<M>

  const subscribe = (listener: (change: SqliteChange) => void) => {
    listeners.add(listener)

    return () => {
      listeners.delete(listener)
    }
  }

  const close = () => {
    closed = true
    lock.abort()
    release?.()
    worker?.terminate()
    shared?.close()
    inbox?.close()
    outboxes.forEach(channel => channel.close())
    listeners.clear()

    for (const {reject} of calls.values()) {
      reject(new Error("The sqlite connection is closed"))
    }

    calls.clear()
    responses.clear()
    answers.length = 0
  }

  return {call, subscribe, close}
}
