// Adapted from svelte/store (MIT, Copyright (c) 2016-2025 Svelte Contributors)

export type Subscriber<T> = (value: T) => void

export type Unsubscriber = () => void

export type Updater<T> = (value: T) => T

export type StartStopNotifier<T> = (
  set: (value: T) => void,
  update: (fn: Updater<T>) => void,
) => void | (() => void)

export interface Readable<T> {
  subscribe(this: void, run: Subscriber<T>, invalidate?: () => void): Unsubscriber
}

export interface Writable<T> extends Readable<T> {
  set(this: void, value: T): void
  update(this: void, updater: Updater<T>): void
}

export type Stores = Readable<any> | [Readable<any>, ...Array<Readable<any>>] | Array<Readable<any>>

export type StoresValues<T> =
  T extends Readable<infer U> ? U : {[K in keyof T]: T[K] extends Readable<infer U> ? U : never}

type SubscribeInvalidateTuple<T> = [Subscriber<T>, () => void]

const noop = () => {}

// Objects and functions always notify, since they may have been mutated in place
const safeNotEqual = (a: unknown, b: unknown) =>
  a != a ? b == b : a !== b || (a !== null && typeof a === "object") || typeof a === "function"

// Shared across stores so a set inside a subscriber runs after the current round of notifications
const subscriberQueue: any[] = []

export function writable<T>(value?: T, start: StartStopNotifier<T> = noop): Writable<T> {
  let stop: Unsubscriber | undefined
  const subscribers = new Set<SubscribeInvalidateTuple<T>>()

  function set(newValue: T) {
    if (safeNotEqual(value, newValue)) {
      value = newValue

      if (stop) {
        const runQueue = !subscriberQueue.length

        for (const subscriber of subscribers) {
          subscriber[1]()
          subscriberQueue.push(subscriber, value)
        }

        if (runQueue) {
          for (let i = 0; i < subscriberQueue.length; i += 2) {
            subscriberQueue[i][0](subscriberQueue[i + 1])
          }

          subscriberQueue.length = 0
        }
      }
    }
  }

  function update(fn: Updater<T>) {
    set(fn(value as T))
  }

  function subscribe(run: Subscriber<T>, invalidate: () => void = noop) {
    const subscriber: SubscribeInvalidateTuple<T> = [run, invalidate]

    subscribers.add(subscriber)

    if (subscribers.size === 1) {
      stop = start(set, update) || noop
    }

    run(value as T)

    return () => {
      subscribers.delete(subscriber)

      if (subscribers.size === 0 && stop) {
        stop()
        stop = undefined
      }
    }
  }

  return {set, update, subscribe}
}

export function readable<T>(value?: T, start?: StartStopNotifier<T>): Readable<T> {
  return {subscribe: writable(value, start).subscribe}
}

export function derived<S extends Stores, T>(
  stores: S,
  fn: (
    values: StoresValues<S>,
    set: (value: T) => void,
    update: (fn: Updater<T>) => void,
  ) => Unsubscriber | void,
  initialValue?: T,
): Readable<T>
export function derived<S extends Stores, T>(
  stores: S,
  fn: (values: StoresValues<S>) => T,
  initialValue?: T,
): Readable<T>
export function derived<T>(stores: Stores, fn: (...args: any[]) => any, initialValue?: T) {
  const single = !Array.isArray(stores)
  const storesArray: Readable<any>[] = single ? [stores as Readable<any>] : (stores as any[])

  if (!storesArray.every(Boolean)) {
    throw new Error("derived() expects stores as input, got a falsy value")
  }

  const auto = fn.length < 2

  return readable(initialValue, (set, update) => {
    const values: unknown[] = []
    let started = false
    let pending = 0
    let cleanup: Unsubscriber = noop

    const sync = () => {
      if (!pending) {
        cleanup()

        const result = fn(single ? values[0] : values, set, update)

        if (auto) {
          set(result)
        } else {
          cleanup = typeof result === "function" ? result : noop
        }
      }
    }

    const unsubscribers = storesArray.map((store, i) =>
      store.subscribe(
        value => {
          values[i] = value
          pending &= ~(1 << i)

          if (started) {
            sync()
          }
        },
        () => {
          pending |= 1 << i
        },
      ),
    )

    started = true
    sync()

    return () => {
      unsubscribers.forEach(unsubscribe => unsubscribe())
      cleanup()

      // A notification already queued can still arrive after this derived store stopped
      started = false
    }
  })
}

export const readonly = <T>(store: Readable<T>): Readable<T> => ({subscribe: store.subscribe})

export const get = <T>(store: Readable<T>): T => {
  let value: T

  store.subscribe(_value => (value = _value))()

  return value!
}
