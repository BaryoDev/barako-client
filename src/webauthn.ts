// WebAuthn glue. The server speaks JSON, with every binary value as base64url. A browser wants
// ArrayBuffers and hands back objects that do not stringify. These functions convert in both
// directions. Nothing here touches `navigator` until a function that needs it is called, so
// importing this file is safe in Node.

/** A credential descriptor as the server sends it: the id is base64url. */
export interface CredentialDescriptorJson {
  id: string;
  type: "public-key";
  transports?: string[];
}

/** `options` from `passkeys.registerStart`. Binary values are base64url strings. */
export interface CreationOptionsJson {
  rp: { id?: string; name: string };
  user: { id: string; name: string; displayName: string };
  challenge: string;
  pubKeyCredParams: Array<{ type: "public-key"; alg: number }>;
  timeout?: number;
  excludeCredentials?: CredentialDescriptorJson[];
  authenticatorSelection?: {
    authenticatorAttachment?: string;
    residentKey?: string;
    requireResidentKey?: boolean;
    userVerification?: string;
  };
  attestation?: string;
  extensions?: Record<string, unknown>;
}

/** `options` from `passkeys.signInStart` and `passkeys.mfaStart`. Binary values are base64url strings. */
export interface RequestOptionsJson {
  challenge: string;
  timeout?: number;
  rpId?: string;
  allowCredentials?: CredentialDescriptorJson[];
  userVerification?: string;
  extensions?: Record<string, unknown>;
}

/** What `passkeys.registerFinish` takes: the browser's `toJSON()` of a new credential. */
export interface RegistrationCredentialJson {
  id: string;
  rawId: string;
  type: "public-key";
  authenticatorAttachment?: string;
  response: { clientDataJSON: string; attestationObject: string; transports?: string[] };
  clientExtensionResults: Record<string, unknown>;
}

/** What `passkeys.signInFinish` and `passkeys.mfaFinish` take: the browser's `toJSON()` of an assertion. */
export interface AssertionCredentialJson {
  id: string;
  rawId: string;
  type: "public-key";
  authenticatorAttachment?: string;
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string | null };
  clientExtensionResults: Record<string, unknown>;
}

/** The transports the server accepts back. */
const TRANSPORTS = ["usb", "nfc", "ble", "smart-card", "hybrid", "internal"];

const B64URL = /^[A-Za-z0-9_-]*$/;

/** base64url (padding allowed or not) to bytes. Throws on a character outside the alphabet. */
export function base64UrlToBuffer(input: string): ArrayBuffer {
  if (typeof input !== "string") throw new Error("Not a base64url string.");
  const unpadded = withoutPadding(input);
  if (!B64URL.test(unpadded)) throw new Error("Not a base64url string.");
  const b64 = unpadded.replace(/-/g, "+").replace(/_/g, "/");
  if (b64.length % 4 === 1) throw new Error("Not a base64url string.");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer as ArrayBuffer;
}

/** The input without trailing "=" padding. A loop, so a long run of "=" costs linear time. */
function withoutPadding(input: string): string {
  let end = input.length;
  while (end > 0 && input.charCodeAt(end - 1) === 61) end--;
  return input.slice(0, end);
}

/** Bytes to base64url, without padding, as the server writes it. */
export function bufferToBase64Url(input: ArrayBuffer | ArrayBufferView): string {
  // isView, not instanceof ArrayBuffer: a buffer from another realm (an iframe, a vm context) fails
  // instanceof and would encode as an empty string.
  const bytes = ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : new Uint8Array(input);
  let bin = "";
  // In slices, so a large buffer does not overflow the argument limit of fromCharCode.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return withoutPadding(btoa(bin)).replace(/\+/g, "-").replace(/\//g, "_");
}

function descriptors(list?: CredentialDescriptorJson[]): PublicKeyCredentialDescriptor[] | undefined {
  return list?.map((d) => ({
    id: base64UrlToBuffer(d.id),
    type: d.type,
    ...(d.transports ? { transports: d.transports as AuthenticatorTransport[] } : {}),
  }));
}

/** The server's creation options as what `navigator.credentials.create({ publicKey })` takes. */
export function toCreationOptions(json: CreationOptionsJson): PublicKeyCredentialCreationOptions {
  const { challenge, user, excludeCredentials, ...rest } = json;
  return {
    ...rest,
    challenge: base64UrlToBuffer(challenge),
    user: { ...user, id: base64UrlToBuffer(user.id) },
    ...(excludeCredentials ? { excludeCredentials: descriptors(excludeCredentials) } : {}),
  } as PublicKeyCredentialCreationOptions;
}

/** The server's request options as what `navigator.credentials.get({ publicKey })` takes. */
export function toRequestOptions(json: RequestOptionsJson): PublicKeyCredentialRequestOptions {
  const { challenge, allowCredentials, ...rest } = json;
  return {
    ...rest,
    challenge: base64UrlToBuffer(challenge),
    ...(allowCredentials ? { allowCredentials: descriptors(allowCredentials) } : {}),
  } as PublicKeyCredentialRequestOptions;
}

function attachment(cred: PublicKeyCredential): { authenticatorAttachment?: string } {
  return cred.authenticatorAttachment ? { authenticatorAttachment: cred.authenticatorAttachment } : {};
}

/** A new credential from `navigator.credentials.create` as the JSON `passkeys.registerFinish` takes.
 *  Built by hand, not with `toJSON()`, which older browsers do not have. */
export function registrationToJson(cred: PublicKeyCredential): RegistrationCredentialJson {
  const res = cred.response as AuthenticatorAttestationResponse;
  // The server reads the list into an enum and refuses a value it does not know, so a browser that
  // reports another one (an older name such as "cable") does not fail the registration.
  const transports = (typeof res.getTransports === "function" ? res.getTransports() : []).filter((t) =>
    TRANSPORTS.includes(t),
  );
  return {
    id: cred.id,
    rawId: bufferToBase64Url(cred.rawId),
    type: "public-key",
    ...attachment(cred),
    response: {
      clientDataJSON: bufferToBase64Url(res.clientDataJSON),
      attestationObject: bufferToBase64Url(res.attestationObject),
      ...(transports.length ? { transports } : {}),
    },
    clientExtensionResults: cred.getClientExtensionResults() as Record<string, unknown>,
  };
}

/** An assertion from `navigator.credentials.get` as the JSON the sign-in and MFA finish calls take. */
export function assertionToJson(cred: PublicKeyCredential): AssertionCredentialJson {
  const res = cred.response as AuthenticatorAssertionResponse;
  return {
    id: cred.id,
    rawId: bufferToBase64Url(cred.rawId),
    type: "public-key",
    ...attachment(cred),
    response: {
      clientDataJSON: bufferToBase64Url(res.clientDataJSON),
      authenticatorData: bufferToBase64Url(res.authenticatorData),
      signature: bufferToBase64Url(res.signature),
      // An empty handle is sent as null: "" is refused by the server. No handle at all is left out.
      ...(res.userHandle ? { userHandle: res.userHandle.byteLength ? bufferToBase64Url(res.userHandle) : null } : {}),
    },
    clientExtensionResults: cred.getClientExtensionResults() as Record<string, unknown>,
  };
}

/** True when this runtime can run a passkey ceremony: a browser that has `navigator.credentials`
 *  and `PublicKeyCredential`. False in Node and in a non-secure page. */
export function passkeysAvailable(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.credentials?.create === "function" &&
    typeof (globalThis as { PublicKeyCredential?: unknown }).PublicKeyCredential !== "undefined"
  );
}

function requireWebAuthn(): CredentialsContainer {
  if (!passkeysAvailable()) {
    throw new Error("WebAuthn is not available here. Passkeys need a browser on a secure page (https or localhost).");
  }
  return navigator.credentials;
}

/** Run the registration ceremony: `options` from `passkeys.registerStart`, the credential to pass to
 *  `passkeys.registerFinish`. Rejects when the user cancels (the browser's `NotAllowedError`) and
 *  throws a plain `Error` when WebAuthn is not available. */
export async function createPasskey(
  options: CreationOptionsJson,
  signal?: AbortSignal,
): Promise<RegistrationCredentialJson> {
  const credentials = requireWebAuthn();
  const cred = (await credentials.create({ publicKey: toCreationOptions(options), signal })) as PublicKeyCredential | null;
  if (!cred) throw new Error("The browser returned no credential.");
  return registrationToJson(cred);
}

/** Run the sign-in ceremony: `options` from `passkeys.signInStart` or `passkeys.mfaStart`, the
 *  credential to pass to the matching finish call. Same errors as `createPasskey`. */
export async function getPasskey(options: RequestOptionsJson, signal?: AbortSignal): Promise<AssertionCredentialJson> {
  const credentials = requireWebAuthn();
  const cred = (await credentials.get({ publicKey: toRequestOptions(options), signal })) as PublicKeyCredential | null;
  if (!cred) throw new Error("The browser returned no credential.");
  return assertionToJson(cred);
}
