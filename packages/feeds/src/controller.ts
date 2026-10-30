import {
  inc,
  removeUndefined,
  call,
  defer,
  Deferred,
  memoize,
  omitVals,
  max,
  min,
  now,
} from "@welshman/lib"
import {EPOCH, trimFilters, guessFilterDelta, TrustedEvent, Filter} from "@welshman/util"
import {Tracker} from "@welshman/store"
import {Feed, FeedType, RequestItem} from "./core.js"
import {FeedCompiler, FeedCompilerOptions} from "./compiler.js"
import {countPage, requestPage} from "./request.js"

export type FeedControllerOptions = FeedCompilerOptions & {
  feed: Feed
  tracker?: Tracker
  onEvent?: (event: TrustedEvent) => void
  onExhausted?: () => void
  useWindowing?: boolean
}

export class FeedController {
  compiler: FeedCompiler

  constructor(readonly options: FeedControllerOptions) {
    this.compiler = new FeedCompiler(options)
  }

  getRequestItems = memoize(async () => {
    return this.compiler.canCompile(this.options.feed)
      ? this.compiler.compile(this.options.feed)
      : undefined
  })

  getLoader = memoize(async () => {
    const [type, ...feed] = this.options.feed
    const requestItems = await this.getRequestItems()

    if (requestItems) {
      return this._getRequestsLoader(requestItems)
    }

    switch (type) {
      case FeedType.Difference:
        return this._getDifferenceLoader(feed as Feed[])
      case FeedType.Intersection:
        return this._getIntersectionLoader(feed as Feed[])
      case FeedType.Union:
        return this._getUnionLoader(feed as Feed[])
      default:
        throw new Error(`Unable to convert feed of type ${type} to loader`)
    }
  })

  load = async (limit: number) => (await this.getLoader())(limit)

  getListener = memoize(async () => {
    const [type, ...feed] = this.options.feed
    const requestItems = await this.getRequestItems()

    if (requestItems) {
      return this._getRequestsListener(requestItems)
    }

    switch (type) {
      case FeedType.Difference:
        return this._getDifferenceListener(feed as Feed[])
      case FeedType.Intersection:
        return this._getIntersectionListener(feed as Feed[])
      case FeedType.Union:
        return this._getUnionListener(feed as Feed[])
      default:
        throw new Error(`Unable to convert feed of type ${type} to listener`)
    }
  })

  listen = () => {
    const promise = this.getListener().then(call)

    return () => promise.then(call)
  }

  async _getRequestsLoader(requests: RequestItem[]) {
    const seen = new Set()
    const exhausted = new Set()
    const loaders = await Promise.all(
      requests.map(request =>
        this._getRequestLoader(request, {
          onExhausted: () => exhausted.add(request),
          onEvent: e => {
            if (!seen.has(e.id)) {
              this.options.onEvent?.(e)
              seen.add(e.id)
            }
          },
        }),
      ),
    )

    return async (limit: number) => {
      await Promise.all(loaders.map(loader => loader(limit)))

      if (exhausted.size === requests.length) {
        this.options?.onExhausted?.()
      }
    }
  }

  async _getRequestLoader(
    {relays, filters}: RequestItem,
    {onEvent, onExhausted}: Pick<FeedControllerOptions, "onEvent" | "onExhausted">,
  ) {
    // Make sure we have some kind of filter to send if we've been given an empty one, as happens with relay feeds
    if (!filters || filters.length === 0) {
      filters = [{}]
    }

    const untils = filters.flatMap((filter: Filter) => (filter.until ? [filter.until] : []))
    const sinces = filters.flatMap((filter: Filter) => (filter.since ? [filter.since] : []))
    const maxUntil = untils.length === filters.length ? max(untils) : now()
    const minSince = sinces.length === filters.length ? min(sinces) : EPOCH
    const initialDelta = guessFilterDelta(filters)

    let promise: Deferred<void> | undefined
    let delta = initialDelta
    let widen = 1
    let pages = 0
    let since = this.options.useWindowing ? maxUntil - delta : 0
    let until = maxUntil
    let exhausted = false

    // Size the window to about a page of events by asking the relays how many are in it.
    // Counts are lower bounds, so the window errs wide, and relays that cannot count get
    // `widen` instead.
    const scaleWindow = async (limit: number) => {
      for (let attempt = 0; attempt < 3 && since > minSince; attempt++) {
        const total = await countPage(
          omitVals([undefined], {
            relays,
            router: this.options.router,
            signal: this.options.signal,
            context: this.options.context,
            filters: trimFilters(filters!.map((filter: Filter) => ({since, until, ...filter}))),
          }),
        )

        if (total === undefined) {
          delta = delta * widen
          since = Math.max(minSince, until - delta)

          return
        }

        if (total >= limit && total <= limit * 4) {
          return
        }

        delta = Math.max(1, Math.round((delta * limit * 2) / Math.max(total, 1)))
        since = Math.max(minSince, until - delta)
      }
    }

    const loadPage = async (limit: number) => {
      // The first page keeps the guessed window so no events wait on a count
      if (this.options.useWindowing && pages > 0) {
        await scaleWindow(limit)
      }

      pages += 1

      const requestFilters = filters!
        // Remove filters that don't fit our window
        .filter((filter: Filter) => {
          const filterSince = filter.since || minSince
          const filterUntil = filter.until || maxUntil

          return filterSince < until && filterUntil > since
        })
        // Modify the filters to define our window
        .map((filter: Filter) => ({since, until, limit, ...filter}))

      if (requestFilters.length === 0) {
        exhausted = true
        onExhausted?.()
      } else {
        let count = 0

        await requestPage(
          omitVals([undefined], {
            relays,
            router: this.options.router,
            autoClose: true,
            filters: trimFilters(requestFilters),
            signal: this.options.signal,
            tracker: this.options.tracker,
            context: this.options.context,
            onEvent: (event: TrustedEvent) => {
              count += 1
              until = Math.min(until, event.created_at - 1)
              onEvent?.(event)
            },
          }),
        )

        if (this.options.useWindowing) {
          // A full page may have been cut off by the limit, so only a short one reaching back
          // to the start proves there's nothing left
          if (since === minSince && count < limit) {
            exhausted = true
            onExhausted?.()
          }

          // Relays can't be relied upon to return events in descending order, so a window that
          // came back short is widened before the next one is asked for
          if (count < limit) {
            widen = Math.round(100 * (2 - inc(count) / inc(limit)))
            until = since
          } else {
            widen = 1
          }

          since = Math.max(minSince, until - delta)
        } else if (count === 0) {
          exhausted = true
          onExhausted?.()
        }
      }
    }

    return async (limit: number) => {
      if (promise || exhausted) {
        return promise
      }

      const current = defer<void>()

      promise = current

      // Settle even if the page fails, or every later load would wait on this one forever
      try {
        await loadPage(limit)
      } finally {
        promise = undefined
        current.resolve()
      }
    }
  }

  _getDifferenceLoader(feeds: Feed[]) {
    const exhausted = new Set<number>()
    const skip = new Set<string>()
    const events: TrustedEvent[] = []
    const seen = new Set()

    const controllers = feeds.map(
      (thisFeed: Feed, i: number) =>
        new FeedController({
          ...this.options,
          feed: thisFeed,
          onExhausted: () => exhausted.add(i),
          onEvent: (event: TrustedEvent) => {
            if (i === 0) {
              events.push(event)
            } else {
              skip.add(event.id)
            }
          },
        }),
    )

    return async (limit: number) => {
      await Promise.all(
        controllers.map(async (controller: FeedController, i: number) => {
          if (exhausted.has(i)) {
            return
          }

          await controller.load(limit)
        }),
      )

      for (const event of events.splice(0)) {
        if (!skip.has(event.id) && !seen.has(event.id)) {
          this.options.onEvent?.(event)
          seen.add(event.id)
        }
      }

      if (exhausted.size === controllers.length) {
        this.options.onExhausted?.()
      }
    }
  }

  _getIntersectionLoader(feeds: Feed[]) {
    const exhausted = new Set<number>()
    const counts = new Map<string, number>()
    const events: TrustedEvent[] = []
    const seen = new Set()

    const controllers = feeds.map(
      (thisFeed: Feed, i: number) =>
        new FeedController({
          ...this.options,
          feed: thisFeed,
          onExhausted: () => exhausted.add(i),
          onEvent: (event: TrustedEvent) => {
            events.push(event)
            counts.set(event.id, inc(counts.get(event.id)))
          },
        }),
    )

    return async (limit: number) => {
      await Promise.all(
        controllers.map(async (controller: FeedController, i: number) => {
          if (exhausted.has(i)) {
            return
          }

          await controller.load(limit)
        }),
      )

      for (const event of events.splice(0)) {
        if (counts.get(event.id) === controllers.length && !seen.has(event.id)) {
          this.options.onEvent?.(event)
          seen.add(event.id)
        }
      }

      if (exhausted.size === controllers.length) {
        this.options.onExhausted?.()
      }
    }
  }

  _getUnionLoader(feeds: Feed[]) {
    const exhausted = new Set<number>()
    const seen = new Set()

    const controllers = feeds.map(
      (thisFeed: Feed, i: number) =>
        new FeedController({
          ...this.options,
          feed: thisFeed,
          onExhausted: () => exhausted.add(i),
          onEvent: (event: TrustedEvent) => {
            if (!seen.has(event.id)) {
              this.options.onEvent?.(event)
              seen.add(event.id)
            }
          },
        }),
    )

    return async (limit: number) => {
      await Promise.all(
        controllers.map(async (controller: FeedController, i: number) => {
          if (exhausted.has(i)) {
            return
          }

          await controller.load(limit)
        }),
      )

      if (exhausted.size === controllers.length) {
        this.options.onExhausted?.()
      }
    }
  }

  async _getRequestsListener(requests: RequestItem[]) {
    const seen = new Set()
    const listeners = await Promise.all(
      requests.map(request =>
        this._getRequestListener(request, {
          onEvent: e => {
            if (!seen.has(e.id)) {
              this.options.onEvent?.(e)
              seen.add(e.id)
            }
          },
        }),
      ),
    )

    return () => {
      const unsubscribers = listeners.map(call)

      return () => unsubscribers.forEach(call)
    }
  }

  async _getRequestListener(
    {relays, filters}: RequestItem,
    {onEvent}: Pick<FeedControllerOptions, "onEvent">,
  ) {
    // Make sure we have some kind of filter to send if we've been given an empty one, as happens with relay feeds
    if (!filters || filters.length === 0) {
      filters = [{}]
    }

    return () => {
      const controller = new AbortController()
      const signal = AbortSignal.any(removeUndefined([controller.signal, this.options.signal]))
      const requestFilters = filters!.map((filter: Filter) => ({...filter, limit: 0}))

      requestPage(
        omitVals([undefined], {
          relays,
          router: this.options.router,
          signal,
          onEvent: (event: TrustedEvent) => onEvent?.(event),
          filters: trimFilters(requestFilters),
          tracker: this.options.tracker,
          context: this.options.context,
        }),
      )

      return () => controller.abort()
    }
  }

  _getDifferenceListener(feeds: Feed[]) {
    const skip = new Set<string>()

    const controllers = feeds.map(
      (thisFeed: Feed, i: number) =>
        new FeedController({
          ...this.options,
          feed: thisFeed,
          onEvent: (event: TrustedEvent) => {
            if (i === 0 && !skip.has(event.id)) {
              this.options.onEvent?.(event)
            } else {
              skip.add(event.id)
            }
          },
        }),
    )

    return () => {
      const unsubscribers = controllers.map(controller => controller.listen())

      return () => unsubscribers.forEach(call)
    }
  }

  _getIntersectionListener(feeds: Feed[]) {
    const counts = new Map<string, number>()

    const controllers = feeds.map(
      (thisFeed: Feed, i: number) =>
        new FeedController({
          ...this.options,
          feed: thisFeed,
          onEvent: (event: TrustedEvent) => {
            const count = inc(counts.get(event.id))

            if (count === feeds.length) {
              this.options.onEvent?.(event)
            }

            counts.set(event.id, count)
          },
        }),
    )

    return () => {
      const unsubscribers = controllers.map(controller => controller.listen())

      return () => unsubscribers.forEach(call)
    }
  }

  _getUnionListener(feeds: Feed[]) {
    const seen = new Set()

    const controllers = feeds.map(
      (thisFeed: Feed, i: number) =>
        new FeedController({
          ...this.options,
          feed: thisFeed,
          onEvent: (event: TrustedEvent) => {
            if (!seen.has(event.id)) {
              this.options.onEvent?.(event)
              seen.add(event.id)
            }
          },
        }),
    )

    return () => {
      const unsubscribers = controllers.map(controller => controller.listen())

      return () => unsubscribers.forEach(call)
    }
  }
}
