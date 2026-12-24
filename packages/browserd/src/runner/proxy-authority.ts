export type PrivateProxyAuthority = {
  server: string;
  username: string | null;
  password: string | null;
};

export function privateProxyAuthority(value: string): PrivateProxyAuthority {
  if (Buffer.byteLength(value) > 16_384) throw new Error("proxy authority exceeds its envelope");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("proxy authority URL is invalid");
  }
  if (
    !["http:", "https:", "socks5:"].includes(url.protocol) ||
    !url.hostname ||
    (!url.port && url.protocol !== "http:" && url.protocol !== "https:") ||
    (url.pathname !== "" && url.pathname !== "/") ||
    url.search ||
    url.hash
  ) {
    throw new Error("proxy authority URL is invalid");
  }
  const hasUsername = url.username.length > 0;
  const hasPassword = url.password.length > 0;
  if (hasUsername !== hasPassword) {
    throw new Error("proxy authority credentials are incomplete");
  }
  const username = hasUsername ? decodeUrlCredential(url.username) : null;
  const password = hasPassword ? decodeUrlCredential(url.password) : null;
  if (username?.includes("\0") || password?.includes("\0")) {
    throw new Error("proxy authority credentials are invalid");
  }
  const server = `${url.protocol}//${url.host}`;
  return { server, username, password };
}

function decodeUrlCredential(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error("proxy authority credentials are invalid");
  }
}

export function supportedTimezone(value: string): string {
  if (Buffer.byteLength(value) > 128 || /[,\r\n\0]/u.test(value)) {
    throw new Error("browser timezone is invalid");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
  } catch {
    throw new Error("browser timezone is unsupported");
  }
  return value;
}
