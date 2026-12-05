/**
 * Whether a hostname names a Kubernetes Service inside the cluster
 * (`<service>.<namespace>.svc`, or the same under `.svc.cluster.local`).
 * Such names resolve only in the cluster's own DNS, never on the public
 * internet, so the API and the self-hosted app runtime may talk over plain
 * HTTP to them (their requests are HMAC-signed either way). See
 * docs/self-hosted-app-runtime.md.
 */
export function isClusterLocalServiceHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/u, "");
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.svc(?:\.cluster\.local)?$/u.test(
    host,
  );
}
