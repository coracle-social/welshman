import {filter, spec} from "@welshman/lib"
import type {Maybe} from "@welshman/lib"
import type {Filter, TrustedEvent} from "@welshman/util"
import {
  deriveEvents,
  deriveEventsArray,
  deriveEventsAsc,
  deriveEventsByIdByUrl,
  deriveEventsByIdForUrl,
  deriveEventsById,
  deriveEventsDesc,
  deriveIsDeleted,
  makeDeriveEvent,
  projection,
  derived,
} from "@welshman/store"
import type {AsyncProjection, EventsById, EventsByIdByUrl, Projection} from "@welshman/store"
import type {Relay} from "@welshman/domain"
import {Network} from "./network.js"
import {Relays} from "./relays.js"
import type {IApp} from "../app.js"

/** Views over the app's repository, each holding its last value until a read answers. */
export class Events {
  constructor(readonly app: IApp) {}

  byId = (filters: Filter[] = [{}]): AsyncProjection<EventsById> =>
    deriveEventsById({repository: this.app.repository, filters})

  all = (filters: Filter[] = [{}]): AsyncProjection<TrustedEvent[]> =>
    deriveEvents({repository: this.app.repository, filters})

  asc = (filters: Filter[] = [{}]): AsyncProjection<TrustedEvent[]> =>
    deriveEventsAsc(this.byId(filters))

  desc = (filters: Filter[] = [{}]): AsyncProjection<TrustedEvent[]> =>
    deriveEventsDesc(this.byId(filters))

  one = (idOrAddress: string, relays: string[] = []): AsyncProjection<Maybe<TrustedEvent>> =>
    makeDeriveEvent({
      repository: this.app.repository,
      includeDeleted: true,
      onDerive: (filters: Filter[], relays: string[]) =>
        this.app.use(Network).load({filters, relays}),
    })(idOrAddress, relays)

  isDeleted = (event: TrustedEvent): Projection<boolean> =>
    deriveIsDeleted(this.app.repository, event)

  // Scoped to one relay, via the tracker

  byIdForUrl = (url: string, filters: Filter[] = [{}]): AsyncProjection<EventsById> =>
    deriveEventsByIdForUrl({url, filters, repository: this.app.repository})

  forUrl = (url: string, filters: Filter[] = [{}]): AsyncProjection<TrustedEvent[]> =>
    deriveEventsArray(this.byIdForUrl(url, filters))

  byIdByUrl = (filters: Filter[] = [{}]): AsyncProjection<EventsByIdByUrl> =>
    deriveEventsByIdByUrl({filters, repository: this.app.repository})

  relaySignedForUrl = (url: string, filters: Filter[] = [{}]): AsyncProjection<TrustedEvent[]> => {
    const forUrl = this.forUrl(url, filters)
    const relaySigned = (events: TrustedEvent[]) =>
      filter(spec({pubkey: this.app.use(Relays).get(url)?.self}), events)

    return {
      ...projection(
        derived(
          [this.app.use(Relays).one(url), forUrl.$],
          ([$relay, $events]: [Maybe<Relay>, TrustedEvent[]]) =>
            filter(spec({pubkey: $relay?.self}), $events),
        ),
        () => relaySigned(forUrl.get()),
      ),
      load: async () => relaySigned(await forUrl.load()),
    }
  }
}
