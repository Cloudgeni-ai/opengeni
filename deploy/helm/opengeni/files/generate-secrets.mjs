// Creates the Secrets a self-hosted release needs and fills in keys that are
// missing. It never changes or removes a value that is already there, so it is
// safe on every install and upgrade. Runs as a Helm hook (generated-secrets.yaml)
// in the Opengeni API image with Bun and no other dependencies.
//
// The chart passes the plan in OPENGENI_SECRET_PLAN (JSON). Values that depend
// on each other (the database passwords inside connection strings, the NATS
// public key of its seed, the RPC secret inside garage.toml, the compute API
// key in both its Secrets) are read back from whichever Secret already holds
// them, so a partial set is completed consistently rather than replaced.

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { readFileSync } from "node:fs";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const NKEY_PREFIX_SEED = 18 << 3;
const NKEY_PREFIX_ACCOUNT = 0;
const NKEY_PREFIX_CURVE = 23 << 3;
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

function base32(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function unbase32(text) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const char of text) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) {
      throw new Error("not base32");
    }
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function crc16(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function withChecksum(raw) {
  const crc = crc16(raw);
  return Buffer.concat([raw, Buffer.from([crc & 0xff, crc >> 8])]);
}

function ed25519PublicKey(seed) {
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  return Buffer.from(createPublicKey(privateKey).export({ format: "jwk" }).x, "base64url");
}

/** A NATS account key pair in nkey encoding (seed `SA…`, public key `A…`). */
export function natsAccountKeyPair(seed = randomBytes(32)) {
  const encodedSeed = base32(
    withChecksum(
      Buffer.concat([
        Buffer.from([
          NKEY_PREFIX_SEED | (NKEY_PREFIX_ACCOUNT >> 5),
          (NKEY_PREFIX_ACCOUNT & 31) << 3,
        ]),
        seed,
      ]),
    ),
  );
  return { seed: encodedSeed, publicKey: natsAccountPublicKey(encodedSeed) };
}

/** The public key of an nkey account seed; throws on anything else. */
export function natsAccountPublicKey(encodedSeed) {
  const raw = unbase32(encodedSeed.trim());
  const body = raw.subarray(0, raw.length - 2);
  const checksum = raw[raw.length - 2] | (raw[raw.length - 1] << 8);
  if (
    raw.length !== 36 ||
    checksum !== crc16(body) ||
    body[0] !== (NKEY_PREFIX_SEED | (NKEY_PREFIX_ACCOUNT >> 5)) ||
    body[1] !== (NKEY_PREFIX_ACCOUNT & 31) << 3
  ) {
    throw new Error("not a NATS account seed");
  }
  const publicKey = ed25519PublicKey(body.subarray(2));
  return base32(withChecksum(Buffer.concat([Buffer.from([NKEY_PREFIX_ACCOUNT]), publicKey])));
}

/**
 * A NATS curve (xkey) key pair in nkey encoding (seed `SX…`, public key `X…`):
 * nats-server seals auth-callout requests to the public key, and the responder
 * opens them with the seed.
 */
export function natsCurveKeyPair(seed = randomBytes(32)) {
  const encodedSeed = base32(
    withChecksum(
      Buffer.concat([
        Buffer.from([NKEY_PREFIX_SEED | (NKEY_PREFIX_CURVE >> 5), (NKEY_PREFIX_CURVE & 31) << 3]),
        seed,
      ]),
    ),
  );
  return { seed: encodedSeed, publicKey: natsCurvePublicKey(encodedSeed) };
}

/** The public key of an nkey curve seed; throws on anything else. */
export function natsCurvePublicKey(encodedSeed) {
  const raw = unbase32(encodedSeed.trim());
  const body = raw.subarray(0, raw.length - 2);
  const checksum = raw[raw.length - 2] | (raw[raw.length - 1] << 8);
  if (
    raw.length !== 36 ||
    checksum !== crc16(body) ||
    body[0] !== (NKEY_PREFIX_SEED | (NKEY_PREFIX_CURVE >> 5)) ||
    body[1] !== (NKEY_PREFIX_CURVE & 31) << 3
  ) {
    throw new Error("not a NATS curve seed");
  }
  const privateKey = createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, body.subarray(2)]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = Buffer.from(
    createPublicKey(privateKey).export({ format: "jwk" }).x,
    "base64url",
  );
  return base32(withChecksum(Buffer.concat([Buffer.from([NKEY_PREFIX_CURVE]), publicKey])));
}

const randomSecret = () => randomBytes(32).toString("base64url");
const randomHex = () => randomBytes(32).toString("hex");
const pkcs8 = (key) => key.export({ type: "pkcs8", format: "pem" });

// X.509 for compute-control's certificate Secrets, encoded here because the
// image has neither an X.509 library nor openssl: ECDSA P-256 with SHA-256,
// the extensions `compute-control new-host-authority` and opengeni-vm.sh give
// theirs.
const OID = {
  ecdsaWithSha256: "1.2.840.10045.4.3.2",
  organization: "2.5.4.10",
  commonName: "2.5.4.3",
  basicConstraints: "2.5.29.19",
  keyUsage: "2.5.29.15",
  extendedKeyUsage: "2.5.29.37",
  subjectAltName: "2.5.29.17",
  subjectKeyIdentifier: "2.5.29.14",
  authorityKeyIdentifier: "2.5.29.35",
  serverAuth: "1.3.6.1.5.5.7.3.1",
};
const TRUE = Buffer.from([0x01, 0x01, 0xff]);

function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  let length = Buffer.from([body.length]);
  if (body.length > 0x7f) {
    const hex = body.length.toString(16);
    const bytes = Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex");
    length = Buffer.concat([Buffer.from([0x80 | bytes.length]), bytes]);
  }
  return Buffer.concat([Buffer.from([tag]), length, body]);
}

const sequence = (...parts) => der(0x30, ...parts);

function oid(name) {
  const [first, second, ...rest] = OID[name].split(".").map(Number);
  const bytes = [40 * first + second];
  for (const arc of rest) {
    const groups = [arc & 0x7f];
    for (let high = arc >>> 7; high > 0; high >>>= 7) groups.unshift(0x80 | (high & 0x7f));
    bytes.push(...groups);
  }
  return der(0x06, Buffer.from(bytes));
}

const distinguishedName = (entries) =>
  sequence(
    ...entries.map(([type, value]) =>
      der(0x31, sequence(oid(type), der(0x0c, Buffer.from(value)))),
    ),
  );

// UTCTime through 2049, GeneralizedTime after (RFC 5280, 4.1.2.5).
function time(date) {
  const text = date.toISOString().replace(/[-:T]|\.\d+/gu, "");
  return date.getUTCFullYear() < 2050
    ? der(0x17, Buffer.from(text.slice(2)))
    : der(0x18, Buffer.from(text));
}

const extension = (name, value, critical = false) =>
  sequence(oid(name), ...(critical ? [TRUE] : []), der(0x04, value));

// RFC 5280's key identifier: SHA-1 of the public key, which for P-256 is the
// 65-byte point that ends its SubjectPublicKeyInfo.
const keyIdentifier = (publicKey) =>
  createHash("sha1")
    .update(publicKey.export({ type: "spki", format: "der" }).subarray(-65))
    .digest();

function certificate({ subject, issuer, publicKey, signingKey, extensions }) {
  const now = Date.now();
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const algorithm = sequence(oid("ecdsaWithSha256"));
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    algorithm,
    distinguishedName(issuer),
    // From five minutes back, for clocks a little behind, for ten years.
    sequence(time(new Date(now - 300_000)), time(new Date(now + 3650 * 86_400_000))),
    distinguishedName(subject),
    publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, sequence(...extensions)),
  );
  const body = sequence(
    tbs,
    algorithm,
    der(0x03, Buffer.from([0]), sign("sha256", tbs, signingKey)),
  );
  const lines = body
    .toString("base64")
    .match(/.{1,64}/gu)
    .join("\n");
  return `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`;
}

/** A self-signed authority that issues end certificates only. */
export function certificateAuthority(commonName) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const subject = [
    ["organization", "Opengeni compute"],
    ["commonName", commonName],
  ];
  const keyId = keyIdentifier(publicKey);
  const crt = certificate({
    subject,
    issuer: subject,
    publicKey,
    signingKey: privateKey,
    extensions: [
      extension("basicConstraints", sequence(TRUE, der(0x02, Buffer.from([0]))), true),
      // keyCertSign and cRLSign.
      extension("keyUsage", der(0x03, Buffer.from([1, 0x06])), true),
      extension("subjectKeyIdentifier", der(0x04, keyId)),
    ],
  });
  return { subject, privateKey, keyId, crt, key: pkcs8(privateKey) };
}

/**
 * A server certificate for `host` (and its cluster.local name), plus the E2B
 * front door's `e2bDomain` and `*.e2bDomain` when given, from `authority`.
 */
export function serverCertificate(host, authority, e2bDomain) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const names = [
    ...new Set([
      host,
      ...(host.endsWith(".svc") ? [`${host}.cluster.local`] : []),
      ...(e2bDomain ? [e2bDomain, `*.${e2bDomain}`] : []),
    ]),
  ];
  const crt = certificate({
    subject: [["commonName", host]],
    issuer: authority.subject,
    publicKey,
    signingKey: authority.privateKey,
    extensions: [
      extension("basicConstraints", sequence(), true),
      // digitalSignature.
      extension("keyUsage", der(0x03, Buffer.from([7, 0x80])), true),
      extension("extendedKeyUsage", sequence(oid("serverAuth"))),
      extension("subjectAltName", sequence(...names.map((name) => der(0x82, Buffer.from(name))))),
      extension("authorityKeyIdentifier", sequence(der(0x80, authority.keyId))),
    ],
  });
  return { crt, key: pkcs8(privateKey) };
}

function garageToml(rpcSecret, apiPort) {
  return `metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "sqlite"

replication_factor = 1

rpc_bind_addr = "[::]:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "${rpcSecret}"

[s3_api]
s3_region = "us-east-1"
api_bind_addr = "[::]:${apiPort}"
root_domain = ".s3.garage.localhost"

[s3_web]
bind_addr = "[::]:3902"
root_domain = ".web.garage.localhost"
index = "index.html"

[admin]
api_bind_addr = "127.0.0.1:3903"
`;
}

function postgresUrl({ user, password, host, port, database }) {
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`;
}

function passwordFromUrl(url) {
  try {
    const password = new URL(url).password;
    return password ? decodeURIComponent(password) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Plans the keys to add, given the plan and the Secrets that exist now
 * (`existing[name]` is a map of decoded values, or undefined when absent).
 * Returns `{ [secretName]: { [key]: value } }` with only keys that are missing.
 */
export function planSecretWrites(plan, existing) {
  const current = (name) => (name ? (existing[name] ?? {}) : {});
  const desired = {};
  const want = (name, key, value) => {
    if (!name || current(name)[key] !== undefined) {
      return;
    }
    desired[name] ??= {};
    if (desired[name][key] === undefined) {
      desired[name][key] = typeof value === "function" ? value() : value;
    }
  };
  const known = (name, key) => desired[name]?.[key] ?? current(name)[key];
  // Keys that only work together (a certificate and its key) are made together.
  const wantAll = (name, keys, make) => {
    const present = keys.filter((key) => current(name)[key] !== undefined);
    if (present.length === keys.length) {
      return;
    }
    if (present.length > 0) {
      throw new Error(
        `Secret ${name} has ${present.join(", ")} but not ${keys.filter((key) => !present.includes(key)).join(", ")}. Add the ones that belong with them, or remove them all to have a new set generated.`,
      );
    }
    const values = make();
    for (const key of keys) {
      want(name, key, values[key]);
    }
  };

  const { postgres, garage, runtime, migrations, compute } = plan;

  if (postgres) {
    const ownerPassword =
      current(postgres.secret)[postgres.passwordKey] ??
      passwordFromUrl(current(migrations?.secret).OPENGENI_MIGRATIONS_DATABASE_URL ?? "") ??
      randomSecret();
    const appPassword =
      current(migrations?.secret).OPENGENI_APP_DATABASE_PASSWORD ??
      passwordFromUrl(current(postgres.runtimeSecret)[postgres.runtimeUrlKey] ?? "") ??
      randomSecret();
    const database = { host: postgres.host, port: postgres.port, database: postgres.database };
    want(postgres.secret, postgres.passwordKey, ownerPassword);
    if (postgres.runtimeSecret) {
      want(
        postgres.runtimeSecret,
        postgres.runtimeUrlKey,
        postgresUrl({ ...database, user: postgres.appUser, password: appPassword }),
      );
    }
    if (migrations) {
      want(
        migrations.secret,
        "OPENGENI_MIGRATIONS_DATABASE_URL",
        postgresUrl({ ...database, user: postgres.owner, password: ownerPassword }),
      );
      want(migrations.secret, "OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES", postgres.appUser);
      want(migrations.secret, "OPENGENI_APP_DATABASE_USER", postgres.appUser);
      want(migrations.secret, "OPENGENI_APP_DATABASE_PASSWORD", appPassword);
    }
  }

  if (garage) {
    want(garage.secret, garage.accessKeyKey, () => `GK${randomBytes(16).toString("hex")}`);
    want(garage.secret, garage.secretKeyKey, () => randomBytes(32).toString("hex"));
    want(garage.secret, garage.rpcSecretKey, () => randomBytes(32).toString("hex"));
    want(
      garage.secret,
      "garage.toml",
      garageToml(known(garage.secret, garage.rpcSecretKey), garage.apiPort),
    );
  }

  if (runtime) {
    const name = runtime.secret;
    want(name, "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY", () => randomBytes(32).toString("base64"));
    want(name, "OPENGENI_DELEGATION_SECRET", randomSecret);
    if (runtime.managedAuth) {
      want(name, "OPENGENI_BETTER_AUTH_SECRET", randomSecret);
      // Email sign-up for the first account needs it (docs/self-hosting.md).
      want(name, "OPENGENI_FIRST_ACCOUNT_SETUP_CODE", () => randomBytes(12).toString("hex"));
    }
    if (runtime.integrations) {
      want(name, "OPENGENI_INTEGRATIONS_STATE_SECRET", randomSecret);
    }
    if (runtime.connectedMachines) {
      want(name, "OPENGENI_ENROLLMENT_SIGNING_SECRET", randomSecret);
      want(name, "OPENGENI_STREAM_TOKEN_SECRET", randomSecret);
      want(name, "OPENGENI_SELFHOSTED_RELAY_TOKEN_SECRET", () =>
        known(name, "OPENGENI_STREAM_TOKEN_SECRET"),
      );
      const seed = current(name).OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED;
      if (seed === undefined) {
        if (current(name).OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY !== undefined) {
          throw new Error(
            `Secret ${name} has OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY but no OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED. Add the seed that belongs to that key, or remove the key to have a new pair generated.`,
          );
        }
        const pair = natsAccountKeyPair();
        want(name, "OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED", pair.seed);
        want(name, "OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY", pair.publicKey);
      } else {
        want(name, "OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY", () => natsAccountPublicKey(seed));
      }
      // The shared control login of earlier releases is never generated: an
      // existing deployment keeps its value while it upgrades.
      want(name, "OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD", randomSecret);
      // One NATS login per component, each limited to its own subjects.
      want(name, "OPENGENI_NATS_API_PASSWORD", randomSecret);
      want(name, "OPENGENI_NATS_WORKER_PASSWORD", randomSecret);
      want(name, "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD", randomSecret);
      const xkeySeed = current(name).OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED;
      if (xkeySeed === undefined) {
        if (current(name).OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY !== undefined) {
          throw new Error(
            `Secret ${name} has OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY but no OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED. Add the seed that belongs to that key, or remove the key to have a new pair generated.`,
          );
        }
        const pair = natsCurveKeyPair();
        want(name, "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED", pair.seed);
        want(name, "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY", pair.publicKey);
      } else {
        want(name, "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY", () =>
          natsCurvePublicKey(xkeySeed),
        );
      }
      want(name, "OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY", () =>
        pkcs8(generateKeyPairSync("ed25519").privateKey),
      );
    }
  }

  if (compute) {
    const { database, keys, link, hostsTls, apiTls } = compute;
    if (database) {
      want(database.secret, database.key, randomHex);
    }
    if (keys) {
      // The opengeni team's key is both a line of the list and the runtime
      // Secret's OPENGENI_COMPUTE_API_KEY; a mismatch would only show as 401s.
      const team = keys.opengeniTeam;
      const fix = `put a line "${team} <key>" in Secret ${keys.secret} and the same key as OPENGENI_COMPUTE_API_KEY in Opengeni's runtime Secret (compute/docs/operations.md, The control service, step 2)`;
      const list = current(keys.secret)[keys.key];
      // Every key of the team: a rotation lists the old and the new one.
      const listed = (list ?? "")
        .split("\n")
        .map((line) => line.trim().split(/\s+/u))
        .filter(([name, key]) => name === team && key)
        .map(([, key]) => key);
      const runtimeKey = current(runtime?.secret).OPENGENI_COMPUTE_API_KEY;
      if (list === undefined && !runtime) {
        throw new Error(
          `Opengeni's runtime Secret is managed outside the chart, so the chart cannot give it a compute key: ${fix}.`,
        );
      }
      if (list !== undefined && listed.length === 0) {
        throw new Error(`Secret ${keys.secret} has no key of the ${team} team: ${fix}.`);
      }
      if (listed.length > 0 && runtimeKey !== undefined && !listed.includes(runtimeKey)) {
        throw new Error(
          `OPENGENI_COMPUTE_API_KEY in ${runtime.secret} is not one of the ${team} keys in Secret ${keys.secret}: ${fix}.`,
        );
      }
      const own = runtimeKey ?? listed[0] ?? randomHex();
      want(
        keys.secret,
        keys.key,
        () => `${keys.opengeniTeam} ${own}\n${keys.operatorTeam} ${randomHex()}`,
      );
      if (runtime) {
        want(runtime.secret, "OPENGENI_COMPUTE_API_KEY", own);
      }
    }
    if (link) {
      want(link.secret, link.key, () => pkcs8(generateKeyPairSync("ed25519").privateKey));
    }
    if (hostsTls) {
      wantAll(hostsTls.secret, ["ca.crt", "ca.key"], () => {
        const authority = certificateAuthority("Opengeni compute hosts");
        return { "ca.crt": authority.crt, "ca.key": authority.key };
      });
    }
    if (apiTls) {
      // The hosts' authority (generated or from the GCP root) has its own
      // ca.crt, so an API set can't be made into the same Secret.
      if (
        apiTls.secret === apiTls.hostsSecret &&
        ["tls.crt", "tls.key"].some((key) => current(apiTls.secret)[key] === undefined)
      ) {
        throw new Error(
          `computeControl.apiTls.secretName and hostsTls.secretName both name Secret ${apiTls.secret}: give apiTls its own Secret, since each has its own ca.crt.`,
        );
      }
      wantAll(apiTls.secret, ["tls.crt", "tls.key", "ca.crt"], () => {
        // The authority's key signs this one certificate and is not kept: a
        // new certificate comes with a new authority.
        const authority = certificateAuthority("Opengeni compute API");
        const server = serverCertificate(apiTls.host, authority, apiTls.e2bDomain);
        return { "tls.crt": server.crt, "tls.key": server.key, "ca.crt": authority.crt };
      });
    }
  }
  return desired;
}

async function kubernetes() {
  const directory = "/var/run/secrets/kubernetes.io/serviceaccount";
  const token = readFileSync(`${directory}/token`, "utf8").trim();
  const ca = readFileSync(`${directory}/ca.crt`, "utf8");
  const namespace =
    process.env.POD_NAMESPACE || readFileSync(`${directory}/namespace`, "utf8").trim();
  const host = process.env.KUBERNETES_SERVICE_HOST || "kubernetes.default.svc";
  const port = process.env.KUBERNETES_SERVICE_PORT || "443";
  const base = `https://${host.includes(":") ? `[${host}]` : host}:${port}/api/v1/namespaces/${namespace}/secrets`;
  const request = async (method, path, body, contentType = "application/json") => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(body ? { "content-type": contentType } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      tls: { ca },
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  return { namespace, request };
}

function decode(secret) {
  return Object.fromEntries(
    Object.entries(secret?.data ?? {}).map(([key, value]) => [
      key,
      Buffer.from(value, "base64").toString("utf8"),
    ]),
  );
}

function encode(values) {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, Buffer.from(value).toString("base64")]),
  );
}

async function main() {
  const plan = JSON.parse(process.env.OPENGENI_SECRET_PLAN ?? "{}");
  const { namespace, request } = await kubernetes();
  const names = [
    ...new Set(
      [
        plan.postgres?.secret,
        plan.postgres?.runtimeSecret,
        plan.garage?.secret,
        plan.runtime?.secret,
        plan.migrations?.secret,
        ...Object.values(plan.compute ?? {}).map((part) => part.secret),
      ].filter(Boolean),
    ),
  ];
  const existing = {};
  const versions = {};
  for (const name of names) {
    const response = await request("GET", `/${name}`);
    if (response.status === 200) {
      existing[name] = decode(response.body);
      versions[name] = response.body.metadata.resourceVersion;
    } else if (response.status !== 404) {
      throw new Error(
        `reading Secret ${namespace}/${name} failed with HTTP ${response.status}: ${response.body?.message ?? ""}`,
      );
    }
  }
  const writes = planSecretWrites(plan, existing);
  for (const name of names) {
    const keys = Object.keys(writes[name] ?? {}).sort();
    if (keys.length === 0) {
      console.log(`Secret ${name}: complete, unchanged`);
      continue;
    }
    const data = encode(writes[name]);
    const response = existing[name]
      ? await request(
          "PATCH",
          `/${name}`,
          { metadata: { resourceVersion: versions[name] }, data },
          "application/merge-patch+json",
        )
      : await request("POST", "", {
          apiVersion: "v1",
          kind: "Secret",
          type: "Opaque",
          metadata: {
            name,
            labels: { "app.kubernetes.io/managed-by": "opengeni-generated-secrets" },
            annotations: {
              "opengeni.ai/generated-secrets":
                "Created by the Opengeni chart. Not deleted by helm uninstall: it holds the passwords of the release's data.",
            },
          },
          data,
        });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        `${existing[name] ? "updating" : "creating"} Secret ${namespace}/${name} failed with HTTP ${response.status}: ${response.body?.message ?? ""}`,
      );
    }
    console.log(`Secret ${name}: ${existing[name] ? "added" : "created with"} ${keys.join(", ")}`);
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(
      `Generating Opengeni secrets failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}
