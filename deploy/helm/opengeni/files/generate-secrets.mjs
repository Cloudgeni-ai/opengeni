// Creates the Secrets a self-hosted release needs and fills in keys that are
// missing. It never changes or removes a value that is already there, so it is
// safe on every install and upgrade. Runs as a Helm hook (generated-secrets.yaml)
// in the Opengeni API image with Bun and no other dependencies.
//
// The chart passes the plan in OPENGENI_SECRET_PLAN (JSON). Values that depend
// on each other (the database passwords inside connection strings, the NATS
// public key of its seed, the RPC secret inside garage.toml) are read back from
// whichever Secret already holds them, so a partial set is completed
// consistently rather than replaced.

import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const NKEY_PREFIX_SEED = 18 << 3;
const NKEY_PREFIX_ACCOUNT = 0;
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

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

const randomSecret = () => randomBytes(32).toString("base64url");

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

  const { postgres, garage, runtime, migrations } = plan;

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
      want(name, "OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD", randomSecret);
      want(name, "OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD", randomSecret);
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
