// The service entry, `@baryodev/barako-client/service`. It uses node:crypto, so it is its own entry
// and the main entry never imports it. Nothing here is exported from "@baryodev/barako-client".
export {
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  DELIVERY_HEADER,
  TENANT_HEADER,
  TOPIC_HEADER,
  MESSAGE_TYPE_HEADER,
  DEFAULT_TOLERANCE_SECONDS,
  computeSignature,
  signDelivery,
} from "./service/sign";
export type { Bytes, SignDeliveryInput } from "./service/sign";

export { verifyDelivery } from "./service/verify";
export type { DeliveryRefusal, DeliveryVerdict, HeaderSource, VerifyDeliveryInput } from "./service/verify";

export { parseMessage, tenantMatches } from "./service/message";
export type { ServiceMessage } from "./service/message";

export { SeenMessages } from "./service/seen";
export type { BeginResult, SeenMessagesOptions } from "./service/seen";
