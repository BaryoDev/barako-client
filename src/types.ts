// Types mirroring the barakoCMS API surface. Hand-written for v0.1; a future version may generate
// these from the API's OpenAPI document so they can't drift.

/** Content lifecycle status. The API sends and accepts these names. */
export enum ContentStatus {
  Draft = "Draft",
  Published = "Published",
  Archived = "Archived",
  Scheduled = "Scheduled",
}

/** How visible a field or entry is. The API sends and accepts these names. */
export enum SensitivityLevel {
  Public = "Public",
  Sensitive = "Sensitive",
  Hidden = "Hidden",
  Members = "Members",
}

/** How a field value is masked for callers who may not read it in full. */
export enum FieldMask {
  Default = "Default",
  Remove = "Remove",
  Redact = "Redact",
  Last4 = "Last4",
}

/** A single content entry. `data` is the typed-per-content-type field bag. */
export interface Content {
  id: string;
  contentType: string;
  data: Record<string, unknown>;
  status: ContentStatus;
  version: number;
  sensitivity?: SensitivityLevel;
  createdAt?: string;
  updatedAt?: string;
}

/** A page of results from a list endpoint. */
export interface Paged<T> {
  items: T[];
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface FieldDefinition {
  name: string;
  displayName: string;
  type: string;
  isRequired: boolean;
  defaultValue?: unknown;
  validationRules?: Record<string, unknown>;
  sensitivity?: SensitivityLevel;
  visibleToRoles?: string[];
  mask?: FieldMask;
}

export interface ContentTypeDefinition {
  id?: string;
  name: string;
  displayName: string;
  description?: string;
  fields: FieldDefinition[];
  createdAt?: string;
  updatedAt?: string;
}

/** The token pair returned by login / refresh / switch-tenant. */
export interface AuthTokens {
  token: string;
  expiry: string;
  refreshToken: string;
  refreshTokenExpiry: string;
  /** True when the password was right but the device needs approval: no tokens issued, an OTP was
   *  emailed. Collect the code and call `auth.verifyEmailCode(email, code, approvalChallenge)`. This is
   *  the name the server sends. */
  requiresDeviceApproval?: boolean;
  /** Human-readable note, such as the device approval prompt. */
  message?: string;
  /** On a device approval, the address the code went to. */
  email?: string;
  /** On a device approval, send it back with the code to `auth.verifyEmailCode`. */
  approvalChallenge?: string;
  /** @deprecated The server never sent this name. `auth.login` sets it from `requiresDeviceApproval`
   *  so code that reads it works, but read `requiresDeviceApproval`. */
  deviceApprovalRequired?: boolean;
  /** True when the first factor was right but the account has MFA enrolled: no tokens issued. Finish
   *  with `mfaChallengeToken`, at `passkeys.mfaStart` and `passkeys.mfaFinish` when `mfaMethods`
   *  holds `"passkey"`. Set by the password, magic link and passkey sign-in calls. */
  requiresMfa?: boolean;
  /** The token that goes with `requiresMfa`. */
  mfaChallengeToken?: string;
  /** The second factors that can answer `mfaChallengeToken`: `"totp"` and, when offered, `"passkey"`. */
  mfaMethods?: string[];
  /** True when the tenant requires MFA and the account has not set it up. The token only works to enrol. */
  mfaEnrollmentRequired?: boolean;
}

/** What `GET /api/auth/methods` lists. Ids only, such as `password`, `email-code`, `magic-link` and
 *  `passkey`. A module can add more. */
export interface SignInMethods {
  methods: string[];
}

/** The answer to an email code request. It is the same whether or not the address is registered. */
export interface EmailCodeRequested {
  message: string;
}

/** The answer to a magic link request. It is the same whether or not the address is registered. */
export interface MagicLinkRequested {
  message: string;
}

/** What `POST /api/auth/mfa/step-up` returns. Send the token as `stepUp` to a passkey call. */
export interface StepUpToken {
  stepUpToken: string;
  expiresAt: string;
}

/** A passkey the signed-in user holds in this tenant. The credential id and the key are never returned. */
export interface Passkey {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  transports: string[];
}

/** Proof that the caller owns the account, asked when a passkey is added or removed. Send
 *  `currentPassword` for an account with a password and no MFA, `stepUp` (from `auth.stepUp`) for an
 *  account with MFA. An account with neither needs a sign-in from the last few minutes and sends
 *  nothing. */
export interface PasskeyProof {
  currentPassword?: string;
  stepUp?: string;
}

/** A passkey as an administrator sees it: the user's passkeys in every tenant, so `tenant` says where it was
 *  registered. The credential id and the key are never returned. */
export interface AdminPasskey {
  id: string;
  name: string;
  tenant: string;
  createdAt: string;
  lastUsedAt: string | null;
  transports: string[];
}

/** The answer of removing all of a user's passkeys. */
export interface PasskeysRemoved {
  removed: number;
}

export interface TenantSummary {
  slug: string;
  name: string;
  logoUrl?: string | null;
  branding?: Record<string, string>;
}

/** One field a write would change. Names match the server's FieldDiff. */
export interface FieldDiff {
  field: string;
  /** What it holds now, or null when it is new. */
  from?: unknown;
  /** What it would hold, or null when the write leaves it out. */
  to?: unknown;
}

/** The answer to a dry-run create or update: nothing was stored. */
export interface DryRunResult {
  dryRun: true;
  changes: FieldDiff[];
  id?: string;
  version?: number;
}

/** One field added to a content type (POST /api/content-types/{name}/fields). Only what a caller
 *  needs to add a plain field. The server checks every rule. */
export interface AddFieldInput {
  fieldName: string;
  /** Any name the server's field type registry accepts, such as `text`, `int` or `choice`. */
  type: string;
  displayName?: string;
  isRequired?: boolean;
  defaultValue?: unknown;
  /** Required for a `reference`. */
  referenceType?: string;
  /** Required for a `choice`. */
  options?: Array<{ value: string; label?: string }>;
  multiple?: boolean;
  /** For an `array`, the type every item is. */
  itemType?: string;
}

/** The answer to an add-field call. */
export interface AddFieldResult {
  contentType: string;
  /** The name of the field this call added. */
  added: string;
  /** Every field the type has now, in order. */
  fields: string[];
}

/** A field as a content reader sees it (GET /api/contents/types/{name}). */
export interface ReadableField {
  name: string;
  type: string;
  isRequired: boolean;
  validationRules: Record<string, unknown>;
  options?: unknown;
  multiple: boolean;
  itemType?: string | null;
  referenceType?: string | null;
  defaultValue?: unknown;
  jsonSchema?: unknown;
  currency?: string | null;
  scale?: number | null;
  computed?: unknown;
  /** Where the block schema of a blocks field is served. */
  blockSchema?: string | null;
}

export interface ReadableContentType {
  name: string;
  displayName: string;
  description: string;
  isSingleton: boolean;
  fields: ReadableField[];
  lifecycle?: unknown;
  uniqueness?: unknown;
}

export interface CreateContentInput {
  contentType: string;
  data: Record<string, unknown>;
  status?: ContentStatus;
  sensitivity?: SensitivityLevel;
}

export interface UpdateContentInput {
  data: Record<string, unknown>;
  status?: ContentStatus;
}

export interface ListContentQuery {
  contentType?: string;
  page?: number;
  pageSize?: number;
  status?: ContentStatus;
  /** Text search across entry values. */
  search?: string;
}

export interface ContentVersion {
  version: number;
  status: ContentStatus;
  updatedAt?: string;
  data?: Record<string, unknown>;
}

// --- Public delivery (anonymous, published-only) -------------------------------

/** A published entry from the public delivery API. Only public fields are present. */
export interface PublicContent {
  id: string;
  contentType: string;
  slug?: string | null;
  data: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
}

export interface MenuItem {
  label: string;
  url: string;
  openInNewTab?: boolean;
  children?: MenuItem[];
}

/** A navigation menu from the public delivery API. */
export interface PublicMenu {
  slug: string;
  name: string;
  items: MenuItem[];
}

/** A configuration document: a `version` and one key per section, as `config.export` returns it. An
 *  export also holds `exportedAt`, `gaps` and `withheld`, which an apply reads and ignores. */
export interface ConfigDocument {
  version: number;
  [section: string]: unknown;
}

export interface ConfigExportOptions {
  /** Only these sections. Left out, every section an export holds by default. */
  sections?: string[];
  /** Only these content types in `contentTypes` and `contents`. Left out, every type. */
  types?: string[];
}

export interface ConfigApplyOptions {
  /** Allow the changes a plan marks `destructive`. Left out, an apply holding one is refused. */
  allowDestructive?: boolean;
}

/** One change a plan holds. `kind` is `create`, `change` or `destructive`. */
export interface ConfigChange {
  key: string;
  kind: "create" | "change" | "destructive";
  summary: string;
  details: string[];
}

export interface ConfigSectionPlan {
  section: string;
  changes: ConfigChange[];
  errors: string[];
  refusals: string[];
  /** What stored state stops the section being applied now. */
  conflicts: string[];
  notes: string[];
}

/** What a document would do, or did, section by section (the answer of `config.plan` and `config.apply`). */
export interface ConfigPlan {
  /** True when the changes were committed. A plan never is. */
  applied: boolean;
  hasDestructiveChanges: boolean;
  /** Nothing would change. What a second plan after an apply says. */
  isEmpty: boolean;
  /** Why the document itself cannot be read. */
  errors: string[];
  /** What this key may not do that the document asks for. */
  refusals: string[];
  sections: ConfigSectionPlan[];
}
