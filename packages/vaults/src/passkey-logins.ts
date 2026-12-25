/** A login as a new passkey is matched against it. */
export interface PasskeyLoginCandidate {
  websites: readonly string[];
  username: string | null;
  /** Password managers sign in with one passkey per login. */
  hasPasskey: boolean;
}

function hostOf(website: string): string | null {
  try {
    const url = new URL(website.includes("://") ? website : `https://${website}`);
    return url.hostname.toLowerCase().replace(/\.$/u, "") || null;
  } catch {
    return null;
  }
}

/** One of the two is the other or a subdomain of it. */
function sameSite(host: string, rpId: string): boolean {
  return host === rpId || host.endsWith(`.${rpId}`) || rpId.endsWith(`.${host}`);
}

function accountKey(name: string | null): string {
  return (name ?? "").normalize("NFC").trim().toLowerCase();
}

/**
 * The login a new passkey belongs on: the only one for the same site and the
 * same account, when it has no passkey yet. Null when none or several fit, or
 * when the site gave the passkey no account name.
 */
export function loginForPasskey<T extends PasskeyLoginCandidate>(
  logins: readonly T[],
  passkey: { rpId: string; userName: string | null },
): T | null {
  const account = accountKey(passkey.userName);
  if (!account) return null;
  const rpId = passkey.rpId.toLowerCase();
  const fitting = logins.filter(
    (login) =>
      accountKey(login.username) === account &&
      login.websites.some((website) => {
        const host = hostOf(website);
        return host !== null && host.includes(".") && sameSite(host, rpId);
      }),
  );
  const [only, another] = fitting;
  return only && !another && !only.hasPasskey ? only : null;
}
