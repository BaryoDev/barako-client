export { createClient } from "./client";
export type { ClientConfig, BarakoClient } from "./client";

export { BarakoError } from "./errors";
export type { BarakoErrorCode } from "./errors";

export { SUPPORTED_CONTRACT } from "./contract";
export type { ContractMismatch, ContractSurface } from "./contract";
export type { CallOptions, Timeouts } from "./http";
export type { Slice, SliceRequest, SliceRequestOptions } from "./slice";

export { memoryStore, browserStore, tenantOfToken } from "./auth";
export type { TokenStore, Authenticator } from "./auth";

export type { AuthResource } from "./resources/auth";
export type { PasskeysResource, PasskeyStarted } from "./resources/passkeys";
export type { UsersResource } from "./resources/users";
export type { MeResource } from "./resources/me";
export type { ContentsResource, WriteResult, RollbackResult } from "./resources/contents";
export type { ContentTypesResource } from "./resources/content-types";
export type { ConfigResource } from "./resources/config";
export type { BlocksResource } from "./resources/blocks";
export type { PagesResource } from "./resources/pages";
export type {
  PublicResource,
  PublicListQuery,
  PublicFilter,
  PublicFilterOp,
  PublicFilterValue,
  PublicSort,
  PublicBySlugOptions,
} from "./resources/public";

export {
  base64UrlToBuffer,
  bufferToBase64Url,
  toCreationOptions,
  toRequestOptions,
  registrationToJson,
  assertionToJson,
  passkeysAvailable,
  createPasskey,
  getPasskey,
} from "./webauthn";
export type {
  AssertionCredentialJson,
  CreationOptionsJson,
  CredentialDescriptorJson,
  RegistrationCredentialJson,
  RequestOptionsJson,
} from "./webauthn";

export { BUILTIN_RESOURCES, RESOURCE_VERBS, checkResourceDefinitions, routeLabel, verbsOf } from "./resources";
export type {
  ResourceCallOptions,
  ResourceDefinition,
  ResourceMethod,
  ResourceRoute,
  ResourceVerb,
  ResourcesApi,
} from "./resources";

export * from "./types";
