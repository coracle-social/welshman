import {AbstractAdapter} from "./adapter.js"
import type {Repository} from "@welshman/store"
import {Pool} from "./pool.js"

export type AdapterFactory = (url: string, context: NetContext) => AbstractAdapter | undefined

export type NetContext = {
  pool?: Pool
  repository?: Repository
  getAdapter?: AdapterFactory
}
