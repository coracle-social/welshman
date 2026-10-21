import {npubEncode} from "nostr-tools/nip19"
import {ellipsize, isPojo, parseJson} from "@welshman/lib"
import type {Maybe} from "@welshman/lib"
import {PROFILE, getLnUrl, indexers} from "@welshman/util"
import {EventReader} from "../core/EventReader.js"
import {EventWriter} from "../core/EventWriter.js"
import {EventQuery} from "../core/EventQuery.js"
import {KindFactory} from "../core/Kind.js"
import type {KindContext} from "../core/Kind.js"

export const parseLnUrl = (values: Record<string, any> = {}): Maybe<string> => {
  for (const key of ["lud06", "lud16"] as const) {
    if (typeof values[key] === "string") {
      const lnurl = getLnUrl(values[key]!)

      if (lnurl) {
        return lnurl
      }
    }
  }
}

export const displayPubkey = (pubkey: string) => {
  const d = npubEncode(pubkey)

  return d.slice(0, 8) + "…" + d.slice(-5)
}

// NIP-01 kind-0 profile metadata.
export class ProfileReader extends EventReader {
  readonly values: Record<string, any> = {}

  parse() {
    const json = parseJson(this.event.content)

    if (isPojo(json)) {
      const {display_name, ...values} = json

      Object.assign(this.values, values)

      // display_name is a deprecated alias for name; fold it in so a rewrite drops it
      if (!this.values.name && typeof display_name === "string") {
        this.values.name = display_name
      }
    }

    return this
  }

  name(): Maybe<string> {
    return this.values.name
  }

  nip05(): Maybe<string> {
    return this.values.nip05
  }

  lnurl(): Maybe<string> {
    return parseLnUrl(this.values)
  }

  about(): Maybe<string> {
    return this.values.about
  }

  banner(): Maybe<string> {
    return this.values.banner
  }

  picture(): Maybe<string> {
    return this.values.picture
  }

  website(): Maybe<string> {
    return this.values.website
  }

  display() {
    const name = this.name()

    return name ? ellipsize(name, 60).trim() : displayPubkey(this.event.pubkey)
  }
}

export class ProfileWriter extends EventWriter<ProfileReader> {
  values: Record<string, any> = {}

  constructor(kind: number, context: KindContext, reader?: ProfileReader) {
    super(kind, context, reader)

    this.values = {...(reader?.values ?? {})}
  }

  update(values: Record<string, any>) {
    Object.assign(this.values, values)

    return this
  }

  setName(name: string) {
    this.values.name = name

    return this
  }

  setNip05(nip05: string) {
    this.values.nip05 = nip05

    return this
  }

  setAbout(about: string) {
    this.values.about = about

    return this
  }

  setBanner(banner: string) {
    this.values.banner = banner

    return this
  }

  setPicture(picture: string) {
    this.values.picture = picture

    return this
  }

  setWebsite(website: string) {
    this.values.website = website

    return this
  }

  renderContent() {
    return JSON.stringify(this.values)
  }
}

export class ProfileQuery extends EventQuery {
  protected renderRoutes() {
    return [...this.authorRoutes(), indexers()]
  }
}

export const Profile = new KindFactory({
  kind: PROFILE,
  reader: ProfileReader,
  writer: ProfileWriter,
  query: ProfileQuery,
})
