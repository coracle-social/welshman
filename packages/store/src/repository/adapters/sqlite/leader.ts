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

type ChannelMessage =
  | {type: "leader"; tab: string}
  | {type: "ask"}
  | {type: "request"; from: string; request: SqliteRequest}
  | {type: "reply"; to: string; reply: SqliteReply}
  | {type: "change"; change: SqliteChange}

/** Connect to sqlite database `name` through the tab that holds its lock and runs the worker. */
export const connectSqlite = <M extends SqliteExtension = Record<never, never>>({
  name,
  createWorker,
}: ConnectSqliteOptions): SqliteConnection<M> => {
  const tab = randomId()
  const calls = new Map<string, Call>()
  const listeners = new Set<(change: SqliteChange) => void>()
  const lock = new AbortController()
  const channel =
    typeof BroadcastChannel === "undefined"
      ? undefined
      : new BroadcastChannel(`welshman-sqlite:${name}`)
  let worker: Maybe<Worker>
  let leader: Maybe<string>
  let release: Maybe<() => void>
  let closed = false
  let counter = 0

  // Which tab asked each call the leader is running for others
  const askedBy = new Map<string, string>()

  const notify = (change: SqliteChange) => {
    for (const listener of listeners) {
      listener(change)
    }
  }

  // Until a leader is known, a call waits in `calls` for one to announce itself
  const send = (request: SqliteRequest) => {
    if (worker) {
      worker.postMessage(request)
    } else if (leader) {
      channel?.postMessage({type: "request", from: tab, request} satisfies ChannelMessage)
    }
  }

  const settle = (response: SqliteResponse) => {
    const call = calls.get(response.id)

    if (call) {
      calls.delete(response.id)

      if ("error" in response) {
        call.reject(new Error(response.error))
      } else {
        call.resolve(response.result)
      }
    }
  }

  // A tab hears a change it made itself as the answer to its call, and the rest as changes
  const receive = ({response, change}: SqliteReply, to: string) => {
    if (to === tab) {
      settle(response)
    } else if (change) {
      notify(change)
    }
  }

  // Resend unanswered calls to a new leader; a write the old one committed reports nothing new
  const follow = (tabThatLeads: string) => {
    if (leader !== tabThatLeads) {
      leader = tabThatLeads

      for (const call of calls.values()) {
        send(call.request)
      }
    }
  }

  const lead = () => {
    worker = createWorker()
    worker.postMessage({type: "open", name} satisfies SqliteOpen)

    worker.onmessage = ({data}: MessageEvent<SqliteReply>) => {
      const to = askedBy.get(data.response.id) ?? tab

      askedBy.delete(data.response.id)

      // The asker takes its answer from this, and every other tab the change
      if (to !== tab) {
        channel?.postMessage({type: "reply", to, reply: data} satisfies ChannelMessage)
      } else if (data.change) {
        channel?.postMessage({type: "change", change: data.change} satisfies ChannelMessage)
      }

      receive(data, to)
    }

    follow(tab)
    channel?.postMessage({type: "leader", tab} satisfies ChannelMessage)
  }

  if (channel) {
    channel.onmessage = ({data}: MessageEvent<ChannelMessage>) => {
      switch (data.type) {
        case "leader":
          follow(data.tab)
          break
        case "ask":
          if (worker) {
            channel.postMessage({type: "leader", tab} satisfies ChannelMessage)
          }
          break
        case "request":
          if (worker) {
            askedBy.set(data.request.id, data.from)
            worker.postMessage(data.request)
          }
          break
        case "reply":
          receive(data.reply, data.to)
          break
        case "change":
          notify(data.change)
          break
      }
    }

    channel.postMessage({type: "ask"} satisfies ChannelMessage)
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
    channel?.close()
    listeners.clear()

    for (const {reject} of calls.values()) {
      reject(new Error("The sqlite connection is closed"))
    }

    calls.clear()
  }

  return {call, subscribe, close}
}
