import { callOpts, type CallOptions } from "../http";
import type { Transport } from "../transport";
import { pathSegment } from "../path";
import type { AdminPasskey, Paged, PasskeysRemoved } from "../types";
import { allPages } from "./all-pages";

/** User administration. The caller needs `manage_users` in a global role, and a call on a user who holds
 *  a platform role needs a SuperAdmin. Every refusal is a `BarakoError`: 403 for a missing capability or
 *  a platform user, 404 for an unknown user or passkey, 400 for a call on yourself or a missing reason. */
export interface UsersResource {
  /** A user's passkeys in every tenant, newest first, for an administrator who must tell which to remove
   *  for someone who lost a device. Never the credential id or the key. Allowed on yourself. */
  listPasskeys(userId: string, opts?: CallOptions): Promise<AdminPasskey[]>;
  /** Remove one of a user's passkeys, in whichever tenant it was registered. `reason` is required (the
   *  server limits its length), is kept in the audit log and is never mailed. The user's sessions end
   *  and the owner is mailed. A passkey that is not the user's is a 404. Not allowed on yourself, use
   *  `passkeys.remove`. */
  removePasskey(userId: string, passkeyId: string, reason: string, opts?: CallOptions): Promise<void>;
  /** Remove every passkey a user holds, in every tenant. A user with none answers `{ removed: 0 }`, so
   *  the call can be repeated. Same `reason` and limits as `removePasskey`. */
  removePasskeys(userId: string, reason: string, opts?: CallOptions): Promise<PasskeysRemoved>;
}

function needReason(reason: string): string {
  if (typeof reason !== "string" || reason.trim() === "") {
    throw new Error("A reason is required to remove a passkey for another user.");
  }
  return reason;
}

export function usersResource(transport: Transport): UsersResource {
  return {
    listPasskeys: async (userId, opts) =>
      allPages((query) =>
        transport.request<Paged<AdminPasskey>>({
          method: "GET",
          path: `/api/users/${pathSegment(userId)}/passkeys`,
          query,
          ...callOpts(opts),
        }),
      ),

    removePasskey: async (userId, passkeyId, reason, opts) => {
      const body = { reason: needReason(reason) };
      await transport.request<void>({
        method: "DELETE",
        path: `/api/users/${pathSegment(userId)}/passkeys/${pathSegment(passkeyId)}`,
        body,
        ...callOpts(opts),
      });
    },

    removePasskeys: async (userId, reason, opts) =>
      transport.request<PasskeysRemoved>({
        method: "DELETE",
        path: `/api/users/${pathSegment(userId)}/passkeys`,
        body: { reason: needReason(reason) },
        ...callOpts(opts),
      }),
  };
}
