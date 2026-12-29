/**
 * Mail domain lists of the signup rules, as data, and the class of a domain.
 * Same classes as the database's signup_email_domain_kind (migration 1489);
 * signup-rules-postgres.test.ts compares the two for every name below, so a
 * change here needs the same change there until the service reads this file.
 */

/** Names that never belong to a person (documentation and testing). */
export const RESERVED_MAIL_TOP_LEVEL_DOMAINS = [
  "test",
  "example",
  "invalid",
  "localhost",
  "local",
] as const;
export const RESERVED_MAIL_DOMAINS = ["example.com", "example.net", "example.org"] as const;

/** Shared alias relays: many unrelated people receive mail through one name. */
export const SHARED_RELAY_MAIL_DOMAINS = [
  "simplelogin.com",
  "simplelogin.fr",
  "simplelogin.co",
  "simplelogin.io",
  "aleeas.com",
  "slmail.me",
  "slmails.com",
  "8alias.com",
  "silomails.com",
  "mozmail.com",
  "relay.firefox.com",
  "duck.com",
  "privaterelay.appleid.com",
  "passmail.net",
  "passmail.com",
  "passinbox.com",
] as const;

/** Relays that give each person a subdomain; the bare name is a shared relay. */
export const PERSONAL_RELAY_MAIL_DOMAINS = [
  "anonaddy.com",
  "anonaddy.me",
  "addy.io",
  "33mail.com",
] as const;

/** Dynamic DNS hosts: each subdomain is one person; the bare name is no one's. */
export const DYNAMIC_DNS_MAIL_DOMAINS = [
  "duckdns.org",
  "freeddns.org",
  "mywire.org",
  "ddnsfree.com",
  "ddnsgeek.com",
  "dynu.net",
  "giize.com",
  "gleeze.com",
  "kozow.com",
  "loseyourip.com",
  "ooguy.com",
  "theworkpc.com",
  "webredirect.org",
  "accesscam.org",
  "camdvr.org",
  "casacam.net",
  "ddns.net",
  "ddns.me",
  "no-ip.com",
  "no-ip.org",
  "no-ip.biz",
  "no-ip.info",
  "noip.me",
  "hopto.org",
  "zapto.org",
  "sytes.net",
  "myftp.org",
  "myftp.biz",
  "serveftp.com",
  "servebeer.com",
  "servehttp.com",
  "redirectme.net",
  "ddnsking.com",
  "dyndns.org",
  "dyndns.biz",
  "dyndns.info",
  "homeip.net",
  "dynv6.net",
  "dedyn.io",
  "nsupdate.info",
  "dynamic-dns.net",
  "mooo.com",
  "chickenkiller.com",
  "us.to",
  "strangled.net",
  "crabdance.com",
  "ignorelist.com",
  "jumpingcrab.com",
  "twilightparadox.com",
] as const;

/** Large mail providers that use one name in many countries (yahoo.co.uk). */
export const PUBLIC_MAIL_FIRST_LABELS = [
  "gmail",
  "googlemail",
  "hotmail",
  "outlook",
  "live",
  "msn",
  "yahoo",
  "ymail",
  "gmx",
  "yandex",
  "icloud",
] as const;

/** Other mail providers open to anyone. */
export const PUBLIC_MAIL_DOMAINS = [
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "protonmail.ch",
  "pm.me",
  "rocketmail.com",
  "web.de",
  "ya.ru",
  "mail.ru",
  "inbox.ru",
  "list.ru",
  "bk.ru",
  "rambler.ru",
  "ukr.net",
  "qq.com",
  "163.com",
  "126.com",
  "yeah.net",
  "sina.com",
  "sina.cn",
  "foxmail.com",
  "aliyun.com",
  "zoho.com",
  "zohomail.com",
  "fastmail.com",
  "hey.com",
  "tutanota.com",
  "tutanota.de",
  "tuta.io",
  "tutamail.com",
  "naver.com",
  "hanmail.net",
  "daum.net",
  "kakao.com",
  "seznam.cz",
  "libero.it",
  "orange.fr",
  "free.fr",
  "laposte.net",
  "t-online.de",
  "freenet.de",
  "wp.pl",
  "o2.pl",
  "interia.pl",
  "rediffmail.com",
  "mail.com",
  "email.com",
  "comcast.net",
  "verizon.net",
  "att.net",
  "sbcglobal.net",
  "btinternet.com",
  "shaw.ca",
  "rogers.com",
  "bigpond.com",
  "optusnet.com.au",
  "virginmedia.com",
  "sky.com",
  "bluewin.ch",
  "telenet.be",
  "skynet.be",
  "ziggo.nl",
  "kpnmail.nl",
  "online.no",
  "uol.com.br",
  "bol.com.br",
  "terra.com.br",
  "139.com",
  "sohu.com",
  "posteo.de",
  "mailbox.org",
  "mail.de",
  "aim.com",
  "cox.net",
  "charter.net",
  "earthlink.net",
  "juno.com",
  "sfr.fr",
  "wanadoo.fr",
  "virgilio.it",
  "alice.it",
  "tiscali.it",
  "onet.pl",
  "op.pl",
  "centrum.cz",
  "email.cz",
  "abv.bg",
  "xs4all.nl",
  "telia.com",
] as const;

export type SignupMailDomainKind =
  | "public"
  | "relay"
  | "personal_relay"
  | "academic"
  | "company"
  | "reserved"
  | "unknown";

const has = (names: readonly string[], name: string) => names.includes(name);
/** The listed name that `domain` is a subdomain of, if any. */
const parentIn = (names: readonly string[], domain: string) =>
  names.find((name) => domain.endsWith(`.${name}`)) ?? null;

/** The grouping key of a mail domain: lowercase, without a trailing dot. */
export function signupMailDomainKey(domain: string | null | undefined): string {
  return (domain ?? "")
    .replace(/^ +| +$/gu, "")
    .replace(/\.+$/u, "")
    .toLowerCase();
}

export function signupMailDomainKind(domain: string | null | undefined): SignupMailDomainKind {
  const name = signupMailDomainKey(domain);
  if (!/^[a-z0-9.-]+$/u.test(name) || !name.includes(".")) return "unknown";
  if (
    has(RESERVED_MAIL_TOP_LEVEL_DOMAINS, name.slice(name.lastIndexOf(".") + 1)) ||
    has(RESERVED_MAIL_DOMAINS, name) ||
    parentIn(RESERVED_MAIL_DOMAINS, name)
  )
    return "reserved";
  if (parentIn(PERSONAL_RELAY_MAIL_DOMAINS, name) || parentIn(DYNAMIC_DNS_MAIL_DOMAINS, name))
    return "personal_relay";
  if (has(DYNAMIC_DNS_MAIL_DOMAINS, name)) return "unknown";
  if (
    has(PERSONAL_RELAY_MAIL_DOMAINS, name) ||
    has(SHARED_RELAY_MAIL_DOMAINS, name) ||
    parentIn(SHARED_RELAY_MAIL_DOMAINS, name)
  )
    return "relay";
  if (/(?:^|\.)edu(?:\.[a-z]{2})?$/u.test(name) || /\.ac\.[a-z]{2}$/u.test(name)) return "academic";
  if (has(PUBLIC_MAIL_FIRST_LABELS, name.split(".")[0]!) || has(PUBLIC_MAIL_DOMAINS, name))
    return "public";
  return "company";
}

/** The relay, per-person relay or dynamic DNS host behind a domain, else null. */
export function signupMailDomainProvider(domain: string | null | undefined): string | null {
  const name = signupMailDomainKey(domain);
  for (const names of [
    SHARED_RELAY_MAIL_DOMAINS,
    PERSONAL_RELAY_MAIL_DOMAINS,
    DYNAMIC_DNS_MAIL_DOMAINS,
  ]) {
    if (has(names, name)) return name;
    const parent = parentIn(names, name);
    if (parent) return parent;
  }
  return null;
}
