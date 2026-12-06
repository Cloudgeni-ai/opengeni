import { describe, expect, test } from "bun:test";
import type { PoolConfig } from "pg";

import {
  createManagedAuthDatabasePool,
  managedAuthConnectionConfig,
} from "../src/auth/managed-auth";

// Better Auth's `pg` pool reads OPENGENI_DATABASE_URL's sslmode as libpq does,
// like the application's own pools: `require` encrypts without verifying,
// `verify-full` verifies (a private CA comes from NODE_EXTRA_CA_CERTS).

const url = (query: string) => `postgres://app:pw@db.example.internal:5432/opengeni${query}`;

describe("Better Auth database TLS", () => {
  test("sslmode=require encrypts without verifying the certificate", () => {
    const config = managedAuthConnectionConfig(url("?sslmode=require"));
    expect(config.ssl).toEqual({ rejectUnauthorized: false });
    expect(config).toMatchObject({ host: "db.example.internal", database: "opengeni" });
  });

  test("sslmode=prefer also encrypts without verifying", () => {
    expect(managedAuthConnectionConfig(url("?sslmode=prefer")).ssl).toEqual({
      rejectUnauthorized: false,
    });
  });

  test("sslmode=verify-full verifies, and disable turns TLS off", () => {
    expect(managedAuthConnectionConfig(url("?sslmode=verify-full")).ssl).toEqual({});
    expect(managedAuthConnectionConfig(url("?sslmode=disable")).ssl).toBe(false);
    expect(managedAuthConnectionConfig(url("")).ssl).toBeUndefined();
  });

  test("sslmode=verify-ca without a URL CA still parses and verifies", () => {
    // Under libpq compatibility this throws without sslrootcert, which would
    // crash every API pod of an existing verify-ca deployment at startup.
    expect(managedAuthConnectionConfig(url("?sslmode=verify-ca")).ssl).toEqual({});
  });

  test("pg's own readings stay: no-verify and an explicit uselibpqcompat", () => {
    expect(managedAuthConnectionConfig(url("?sslmode=no-verify")).ssl).toEqual({
      rejectUnauthorized: false,
    });
    expect(managedAuthConnectionConfig(url("?uselibpqcompat=true&sslmode=require")).ssl).toEqual({
      rejectUnauthorized: false,
    });
  });

  test("the pool connects with those settings", async () => {
    const pool = createManagedAuthDatabasePool(url("?sslmode=require"));
    try {
      const options = (pool as unknown as { options: PoolConfig }).options;
      expect(options.ssl).toEqual({ rejectUnauthorized: false });
      expect(options.connectionString).toBeUndefined();
      expect(options.max).toBe(10);
    } finally {
      await pool.end();
    }
  });
});
