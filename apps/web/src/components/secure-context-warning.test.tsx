import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { SecureContextWarning, browserSecureContextIssue } from "./secure-context-warning";

const digest = () => undefined;
const originals = {
  window: Object.getOwnPropertyDescriptor(globalThis, "window"),
  crypto: Object.getOwnPropertyDescriptor(globalThis, "crypto"),
};

function openIn(browser: { isSecureContext: boolean; subtle?: object }) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { isSecureContext: browser.isSecureContext },
  });
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: { subtle: browser.subtle },
  });
}

afterEach(() => {
  for (const name of ["window", "crypto"] as const) {
    const original = originals[name];
    if (original) Object.defineProperty(globalThis, name, original);
    else Reflect.deleteProperty(globalThis, name);
  }
});

describe("secure context warning", () => {
  test("warns self-hosted deployments opened in an insecure browser context", () => {
    openIn({ isSecureContext: false, subtle: { digest } });
    expect(browserSecureContextIssue()).toBe("insecure_context");
    for (const mode of ["local", "configured"] as const) {
      const markup = renderToStaticMarkup(<SecureContextWarning productAccessMode={mode} />);
      expect(markup).toContain('role="alert"');
      expect(markup).toContain("Opengeni is open over HTTP");
    }
  });

  test("warns when Web Crypto is unavailable even if the browser reports a secure context", () => {
    openIn({ isSecureContext: true });
    expect(browserSecureContextIssue()).toBe("web_crypto_unavailable");
    expect(renderToStaticMarkup(<SecureContextWarning productAccessMode="local" />)).toContain(
      "does not expose secure cryptography",
    );
  });

  test("does not warn secure, non-browser, or managed surfaces", () => {
    expect(browserSecureContextIssue({})).toBeNull();
    openIn({ isSecureContext: true, subtle: { digest } });
    expect(renderToStaticMarkup(<SecureContextWarning productAccessMode="local" />)).toBe("");
    openIn({ isSecureContext: false, subtle: { digest } });
    expect(renderToStaticMarkup(<SecureContextWarning productAccessMode="managed" />)).toBe("");
  });
});
