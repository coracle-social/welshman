import type {SignedEvent, Filter} from "@welshman/util"

// relay -> client

export enum RelayMessageType {
  Notice = "NOTICE",
  Notify = "NOTIFY",
  Auth = "AUTH",
  Closed = "CLOSED",
  Count = "COUNT",
  Eose = "EOSE",
  Event = "EVENT",
  NegMsg = "NEG-MSG",
  NegErr = "NEG-ERR",
  Ok = "OK",
}

export type RelayMessage = any[]

export type RelayNoticePayload = [string]

export type RelayNotifyPayload = [string]

export type RelayAuthPayload = [string]

export type RelayClosedPayload = [string, string]

export type RelayCountPayload = [string, {count: number; approximate?: boolean}]

export type RelayEosePayload = [string]

export type RelayEventPayload = [string, SignedEvent]

export type RelayNegErrPayload = [string, string]

export type RelayNegMsgPayload = [string, string]

export type RelayOkPayload = [string, boolean, string]

export type RelayNotice = [RelayMessageType.Notice, ...RelayNoticePayload]

export type RelayNotify = [RelayMessageType.Notify, ...RelayNotifyPayload]

export type RelayAuth = [RelayMessageType.Auth, ...RelayAuthPayload]

export type RelayClosed = [RelayMessageType.Closed, ...RelayClosedPayload]

export type RelayCount = [RelayMessageType.Count, ...RelayCountPayload]

export type RelayEose = [RelayMessageType.Eose, ...RelayEosePayload]

export type RelayEvent = [RelayMessageType.Event, ...RelayEventPayload]

export type RelayNegErr = [RelayMessageType.NegErr, ...RelayNegErrPayload]

export type RelayNegMsg = [RelayMessageType.NegMsg, ...RelayNegMsgPayload]

export type RelayOk = [RelayMessageType.Ok, ...RelayOkPayload]

export const isRelayNotice = (m: RelayMessage): m is RelayNotice => m[0] === RelayMessageType.Notice

export const isRelayNotify = (m: RelayMessage): m is RelayNotify => m[0] === RelayMessageType.Notify

export const isRelayAuth = (m: RelayMessage): m is RelayAuth => m[0] === RelayMessageType.Auth

export const isRelayClosed = (m: RelayMessage): m is RelayClosed => m[0] === RelayMessageType.Closed

export const isRelayCount = (m: RelayMessage): m is RelayCount => m[0] === RelayMessageType.Count

export const isRelayEose = (m: RelayMessage): m is RelayEose => m[0] === RelayMessageType.Eose

export const isRelayEvent = (m: RelayMessage): m is RelayEvent => m[0] === RelayMessageType.Event

export const isRelayNegErr = (m: RelayMessage): m is RelayNegErr => m[0] === RelayMessageType.NegErr

export const isRelayNegMsg = (m: RelayMessage): m is RelayNegMsg => m[0] === RelayMessageType.NegMsg

export const isRelayOk = (m: RelayMessage): m is RelayOk => m[0] === RelayMessageType.Ok

export enum RelayReasonPrefix {
  AuthRequired = "auth-required",
  Blocked = "blocked",
  Invalid = "invalid",
  Mute = "mute",
  Pow = "pow",
  RateLimited = "rate-limited",
  Restricted = "restricted",
  Unsupported = "unsupported",
}

export const matchReason = (prefix: RelayReasonPrefix, reason: string) =>
  new RegExp(`(^|\\s)${prefix}:`, "i").test(reason)

export const isTerminalReason = (reason = "") =>
  [
    RelayReasonPrefix.AuthRequired,
    RelayReasonPrefix.Blocked,
    RelayReasonPrefix.Invalid,
    RelayReasonPrefix.Mute,
    RelayReasonPrefix.Pow,
    RelayReasonPrefix.Restricted,
    RelayReasonPrefix.Unsupported,
  ].some(prefix => matchReason(prefix, reason))

// client -> relay

export enum ClientMessageType {
  Auth = "AUTH",
  Close = "CLOSE",
  Count = "COUNT",
  Event = "EVENT",
  NegClose = "NEG-CLOSE",
  NegOpen = "NEG-OPEN",
  Req = "REQ",
}

export type ClientMessage = any[]

export type ClientAuthPayload = [string]

export type ClientClosePayload = [string]

export type ClientCountPayload = [string, ...Filter[]]

export type ClientEventPayload = [SignedEvent]

export type ClientNegClosePayload = [string]

export type ClientNegOpenPayload = [string, Filter, string]

export type ClientReqPayload = [string, ...Filter[]]

export type ClientAuth = [ClientMessageType.Auth, ...ClientAuthPayload]

export type ClientClose = [ClientMessageType.Close, ...ClientClosePayload]

export type ClientCount = [ClientMessageType.Count, ...ClientCountPayload]

export type ClientEvent = [ClientMessageType.Event, ...ClientEventPayload]

export type ClientNegClose = [ClientMessageType.NegClose, ...ClientNegClosePayload]

export type ClientNegOpen = [ClientMessageType.NegOpen, ...ClientNegOpenPayload]

export type ClientReq = [ClientMessageType.Req, ...ClientReqPayload]

export const isClientAuth = (m: ClientMessage): m is ClientAuth => m[0] === ClientMessageType.Auth

export const isClientClose = (m: ClientMessage): m is ClientClose =>
  m[0] === ClientMessageType.Close

export const isClientCount = (m: ClientMessage): m is ClientCount =>
  m[0] === ClientMessageType.Count

export const isClientEvent = (m: ClientMessage): m is ClientEvent =>
  m[0] === ClientMessageType.Event

export const isClientNegClose = (m: ClientMessage): m is ClientNegClose =>
  m[0] === ClientMessageType.NegClose

export const isClientNegOpen = (m: ClientMessage): m is ClientNegOpen =>
  m[0] === ClientMessageType.NegOpen

export const isClientReq = (m: ClientMessage): m is ClientReq => m[0] === ClientMessageType.Req

// priority

export const MessagePriority = Symbol("MessagePriority")

export const DEFAULT_PRIORITY = 0

export const setPriority = <T extends ClientMessage>(
  message: T,
  priority = DEFAULT_PRIORITY,
): T => {
  if (priority !== DEFAULT_PRIORITY) {
    ;(message as any)[MessagePriority] = priority
  }

  return message
}

export const getPriority = (message: ClientMessage): number =>
  (message as any)[MessagePriority] ?? DEFAULT_PRIORITY

export const copyPriority = <T extends ClientMessage>(message: T, source: ClientMessage): T =>
  setPriority(message, getPriority(source))

// multiplexing

export const MessageMultiplex = Symbol("MessageMultiplex")

/** Passing false sends a REQ as it was asked for, rather than merged with others by `socketPolicyMultiplex`. */
export const setMultiplex = <T extends ClientMessage>(message: T, multiplex = true): T => {
  if (!multiplex) {
    ;(message as any)[MessageMultiplex] = false
  }

  return message
}

export const getMultiplex = (message: ClientMessage): boolean =>
  (message as any)[MessageMultiplex] ?? true

export const copyMultiplex = <T extends ClientMessage>(message: T, source: ClientMessage): T =>
  setMultiplex(message, getMultiplex(source))

// subscriptions

export const MessageSubscriptions = Symbol("MessageSubscriptions")

/** Records the subscriptions a merged REQ answers for. */
export const setSubscriptions = (req: ClientReq, ids: string[]) => {
  ;(req as any)[MessageSubscriptions] = ids

  return req
}

/** The subscriptions a REQ answers for: its own, or its members' when it was merged. */
export const getSubscriptions = (req: ClientReq): string[] =>
  (req as any)[MessageSubscriptions] ?? [req[1]]
