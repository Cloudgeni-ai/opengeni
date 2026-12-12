import { describe, expect, test } from "bun:test";
import {
  GITHUB_GATEWAY_REQUEST_ENV,
  githubGatewayRequestEnvironment,
  takeGitHubGatewayRequest,
} from "../src/sandbox";

const PASS = "OPENGENI_PERSONAL_GIT_PASS_0";

describe("takeGitHubGatewayRequest", () => {
  test("a command without a request is untouched", () => {
    const environment = { [PASS]: "pass", GIT_CONFIG_COUNT: "0" };
    expect(takeGitHubGatewayRequest(environment)).toEqual({ environment, proxy: undefined });
  });

  test("a usable request names the origin and the pass variable, never the pass", () => {
    const taken = takeGitHubGatewayRequest({
      [PASS]: "pass",
      ...githubGatewayRequestEnvironment({ origin: "https://api.example.test", passEnv: PASS }),
    });
    expect(taken.environment).toEqual({ [PASS]: "pass" });
    expect(taken.proxy).toEqual({
      origin: "https://api.example.test",
      passEnv: PASS,
      unavailableMessage: "",
      pass: "",
    });
    expect(JSON.stringify(taken.proxy)).not.toContain('"pass":"pass"');
  });

  test("the proxy's own pass goes to the proxy, never into the environment", () => {
    const request = { origin: "https://api.example.test", passEnv: PASS, proxyPass: "proxy-pass" };
    const taken = takeGitHubGatewayRequest({
      [PASS]: "pass",
      ...githubGatewayRequestEnvironment(request),
    });
    expect(taken.environment).toEqual({ [PASS]: "pass" });
    expect(JSON.stringify(taken.environment)).not.toContain("proxy-pass");
    expect(taken.proxy?.pass).toBe("proxy-pass");
    // An unusable one is dropped: the proxy uses the command's pass.
    for (const proxyPass of ["a\r\nb", "", 42, "x".repeat(8_193)]) {
      const dropped = takeGitHubGatewayRequest({
        [PASS]: "pass",
        [GITHUB_GATEWAY_REQUEST_ENV]: JSON.stringify({ ...request, proxyPass }),
      });
      expect(dropped.proxy).toEqual({
        origin: "https://api.example.test",
        passEnv: PASS,
        unavailableMessage: "",
        pass: "",
      });
    }
  });

  test("an unavailable identity keeps its actionable message", () => {
    const taken = takeGitHubGatewayRequest(
      githubGatewayRequestEnvironment({ unavailableMessage: "Reconnect Your GitHub." }),
    );
    expect(taken.environment).toEqual({});
    expect(taken.proxy).toEqual({
      origin: "",
      passEnv: "",
      unavailableMessage: "Reconnect Your GitHub.",
      pass: "",
    });
  });

  test.each([
    ["malformed JSON", "{", { [PASS]: "pass" }],
    ["not an object", "42", { [PASS]: "pass" }],
    [
      "an http origin",
      JSON.stringify({ origin: "http://api.example.test", passEnv: PASS }),
      { [PASS]: "pass" },
    ],
    [
      "userinfo in the origin",
      JSON.stringify({ origin: "https://u:p@api.example.test", passEnv: PASS }),
      { [PASS]: "pass" },
    ],
    [
      "a pass that is not in the environment",
      JSON.stringify({ origin: "https://api.example.test", passEnv: PASS }),
      {},
    ],
  ])("%s fails closed instead of using the machine's login", (_name, encoded, rest) => {
    const taken = takeGitHubGatewayRequest({ ...rest, [GITHUB_GATEWAY_REQUEST_ENV]: encoded });
    expect(taken.environment).toEqual(rest);
    expect(taken.proxy?.origin).toBe("");
    expect(taken.proxy?.unavailableMessage).toContain("Your GitHub");
  });
});
