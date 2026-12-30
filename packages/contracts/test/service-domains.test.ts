import { describe, expect, test } from "bun:test";
import { otherSignInHost } from "../src/service-domains";

const server = "https://mcp.example.com/mcp";

describe("otherSignInHost", () => {
  test("says nothing when the server and its sign-in belong together", () => {
    for (const signIn of [
      "https://mcp.example.com/authorize",
      "https://www.example.com/authorize",
      "https://auth.example.com:8443/authorize?resource=https://other.test",
      "https://EXAMPLE.com./authorize",
    ])
      expect(otherSignInHost(server, signIn)).toBeNull();
    expect(otherSignInHost("https://mcp.shop.com.ar/mcp", "https://id.shop.com.ar/a")).toBeNull();
  });

  test("names the full host of a sign-in on another site", () => {
    expect(otherSignInHost(server, "https://login.other.test/authorize")).toBe("login.other.test");
    expect(otherSignInHost(server, "https://example.com.other.test/authorize")).toBe(
      "example.com.other.test",
    );
    expect(otherSignInHost(server, "https://mcp.example.com@other.test/authorize")).toBe(
      "other.test",
    );
    expect(otherSignInHost("https://mcp.shop.com.ar/mcp", "https://bank.com.ar/a")).toBe(
      "bank.com.ar",
    );
  });

  test("tells tenants of one hosting domain apart", () => {
    expect(otherSignInHost("https://one.vercel.app/mcp", "https://one.vercel.app/a")).toBeNull();
    expect(otherSignInHost("https://one.vercel.app/mcp", "https://two.vercel.app/a")).toBe(
      "two.vercel.app",
    );
  });

  test("treats Google's account page as the sign-in of Google's APIs only", () => {
    const google = "https://accounts.google.com/o/oauth2/v2/auth";
    expect(otherSignInHost("https://gmailmcp.googleapis.com/mcp/v1", google)).toBeNull();
    expect(otherSignInHost(server, google)).toBe("accounts.google.com");
  });

  test("says nothing for a connector served through Nango, and only for those", () => {
    const start = "https://api.opengeni.test/v1/integrations/nango/connect?state=s";
    for (const fixed of [
      "https://gmailmcp.googleapis.com/mcp/v1",
      "https://nango.opengeni.invalid/tools/hubspot",
    ]) {
      expect(otherSignInHost(fixed, start)).toBeNull();
      expect(otherSignInHost(fixed, "https://api.opengeni.test/other")).toBe("api.opengeni.test");
    }
    for (const outside of [
      server,
      "https://gmailmcp.googleapis.com/other",
      "https://nango.opengeni.invalid.other.test/tools/hubspot",
    ])
      expect(otherSignInHost(outside, start)).toBe("api.opengeni.test");
  });

  test("tells sites under a country suffix apart", () => {
    for (const suffix of ["or.jp", "ne.jp", "go.kr", "me.uk"]) {
      expect(
        otherSignInHost(`https://a.one.${suffix}/mcp`, `https://b.one.${suffix}/a`),
      ).toBeNull();
      expect(otherSignInHost(`https://one.${suffix}/mcp`, `https://two.${suffix}/a`)).toBe(
        `two.${suffix}`,
      );
    }
  });

  test("compares IP addresses whole and ignores what it can't read", () => {
    expect(otherSignInHost("http://10.0.0.1:3000/mcp", "http://10.0.0.1:4000/a")).toBeNull();
    expect(otherSignInHost("http://10.0.0.1/mcp", "http://10.1.0.1/a")).toBe("10.1.0.1");
    expect(otherSignInHost("http://[::1]/mcp", "http://[::2]/a")).toBe("[::2]");
    expect(otherSignInHost("not a url", "https://other.test/a")).toBeNull();
    expect(otherSignInHost(server, "")).toBeNull();
  });
});
