import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ManagedAuthPanel } from "./managed-auth-panel";
import { SignedOutPage } from "./signed-out-page";

test("Sign up (Start free lands on it) leads with the engineering jobs around the existing form", () => {
  const html = renderToStaticMarkup(
    <SignedOutPage>
      <ManagedAuthPanel
        initialMode="signup"
        presentation="embedded"
        socialProviders={["google", "github"]}
        onSocialSubmit={async () => undefined}
        onSubmit={async () => undefined}
      />
    </SignedOutPage>,
  );
  expect(html).toContain("Always-on agents for your engineering team.");
  expect(html).toContain("You decide what they can do.");
  expect(html).toContain("Investigates alerts and finds the cause");
  expect(html).toContain("Finds wasted spend and slow builds");
  expect(html).toContain("Reviews pull requests");
  expect(html).not.toContain("Hand off real work.");
  expect(html).not.toContain("inbox");
  expect(html).not.toContain("Pick up");
  // Model subscriptions are optional, so the general pitch does not promise them.
  expect(html).not.toContain("subscription");
  expect(html.match(/<li\b/g)).toHaveLength(3);
  expect(html.match(/<h1\b/g)).toHaveLength(1);
  // One upright sans headline: no second (serif or italic) font for its second sentence.
  expect(html).toMatch(
    /<h1 [^>]*class="[^"]*font-display[^"]*">Always-on agents for your engineering team\. You decide what they can do\.<\/h1>/,
  );
  expect(html).not.toContain("font-serif");
  expect(html).not.toContain("<em");
  // On a phone only the headline, a size smaller, sits above the form; the jobs show from 721px.
  expect(html).toMatch(
    /<h1 id="signed-out-heading" class="text-\[32px\] tracking-\[-1px\] [^"]*leading-\[1\.08\][^"]*min-\[721px\]:text-\[48px\]/,
  );
  expect(html).toContain('<ul class="mt-8 space-y-4 hidden min-[721px]:block">');
  expect(html).toContain('<h2 class="text-base font-semibold">Create account</h2>');
  expect(html).toContain("Continue with Google");
  expect(html).toContain("Continue with GitHub");
  expect(html).toContain("managed-auth-email");
  // The page follows the system's light or dark: no Appearance menu. With no
  // legal links there is no footer at all, so no slogan or second wordmark.
  expect(html).not.toContain("Appearance");
  expect(html).not.toContain("One workspace.");
  expect(html).not.toContain("<footer");
});

test("Sign in, the default, shows the same pitch; only the form differs", () => {
  const html = renderToStaticMarkup(
    <SignedOutPage>
      <ManagedAuthPanel
        presentation="embedded"
        socialProviders={["google", "github"]}
        onSocialSubmit={async () => undefined}
        onSubmit={async () => undefined}
      />
    </SignedOutPage>,
  );
  expect(html).toMatch(
    /<h1 id="signed-out-heading" class="text-\[32px\] tracking-\[-1px\] [^"]*font-display[^"]*">Always-on agents for your engineering team\. You decide what they can do\.<\/h1>/,
  );
  expect(html).not.toContain("Pick up");
  expect(html).not.toContain("Hand off real work.");
  expect(html).toContain('<ul class="mt-8 space-y-4 hidden min-[721px]:block">');
  expect(html).toContain("Investigates alerts and finds the cause");
  expect(html).toContain("Finds wasted spend and slow builds");
  expect(html).toContain("Reviews pull requests");
  expect(html.match(/<li\b/g)).toHaveLength(3);
  expect(html.match(/<h1\b/g)).toHaveLength(1);
  expect(html).toContain('<h2 class="text-base font-semibold">Sign in</h2>');
  expect(html).toContain("Continue with Google");
  expect(html).toContain("Continue with GitHub");
  expect(html).toContain("managed-auth-email");
  expect(html).toContain("Forgot password?");
  expect(html).not.toContain("Appearance");
  expect(html).not.toContain("One workspace.");
  expect(html).toContain("min-h-0 flex-1 overflow-y-auto");
  expect(html).not.toContain("max-w-sm");
});

test("the Excel pitch speaks to Excel users and keeps the same form and links", () => {
  const html = renderToStaticMarkup(
    <SignedOutPage pitch="excel" supportEmail="support@opengeni.ai">
      <ManagedAuthPanel
        presentation="embedded"
        socialProviders={["google", "github"]}
        onSocialSubmit={async () => undefined}
        onSubmit={async () => undefined}
      />
    </SignedOutPage>,
  );
  expect(html).toContain("Your Opengeni agents,");
  expect(html).toContain("right inside Excel.");
  // The add-in's window keeps its full headline and list at every width.
  expect(html).toContain('class="text-[40px] tracking-[-1.5px] font-display leading-[1.08]');
  expect(html).toContain('<ul class="mt-8 space-y-4">');
  expect(html).toContain(
    "Sign in to connect the add-in. Then ask in plain words and watch the agent work in your open workbook.",
  );
  expect(html).toContain("Builds tables, formulas and summaries in your sheets");
  expect(html).toContain("Cleans up messy data and formats sheets");
  expect(html).toContain("Explains what is in a workbook");
  expect(html).not.toContain("Hand off real work.");
  expect(html).not.toContain("Get it back done.");
  expect(html.match(/<li\b/g)).toHaveLength(3);
  expect(html.match(/<h1\b/g)).toHaveLength(1);
  expect(html).toContain("Continue with Google");
  expect(html).toContain("Contact support");
});

test("legal links render only when the deployment configures them", () => {
  const unconfigured = renderToStaticMarkup(
    <SignedOutPage>
      <ManagedAuthPanel presentation="embedded" onSubmit={async () => undefined} />
    </SignedOutPage>,
  );
  expect(unconfigured).not.toContain('aria-label="Legal and support"');
  expect(unconfigured).not.toContain(">Privacy<");
  expect(unconfigured).not.toContain(">Terms<");
  expect(unconfigured).not.toContain("Contact support");

  const configured = renderToStaticMarkup(
    <SignedOutPage
      legalLinks={{
        privacyPolicyUrl: "https://opengeni.ai/privacy",
        termsOfServiceUrl: "https://opengeni.ai/terms",
      }}
      supportEmail="support@opengeni.ai"
    >
      <ManagedAuthPanel presentation="embedded" onSubmit={async () => undefined} />
    </SignedOutPage>,
  );
  expect(configured).toContain('aria-label="Legal and support"');
  // The footer holds only the links: the header already carries the wordmark.
  expect(configured.match(/<footer[\s\S]*<\/footer>/)?.[0]).not.toContain(">Opengeni<");
  expect(configured).toMatch(/<a href="https:\/\/opengeni\.ai\/privacy"[^>]*>Privacy<\/a>/);
  expect(configured).toMatch(/<a href="https:\/\/opengeni\.ai\/terms"[^>]*>Terms<\/a>/);
  expect(configured).toContain('rel="noopener noreferrer"');
  // A mailto link opens the mail client in place, not a blank tab.
  expect(configured).toMatch(
    /<a href="mailto:support@opengeni\.ai" class="[^"]*">Contact support<\/a>/,
  );

  const privacyOnly = renderToStaticMarkup(
    <SignedOutPage legalLinks={{ privacyPolicyUrl: "https://example.test/privacy" }}>
      <ManagedAuthPanel presentation="embedded" onSubmit={async () => undefined} />
    </SignedOutPage>,
  );
  expect(privacyOnly).toContain(">Privacy<");
  expect(privacyOnly).not.toContain(">Terms<");
  expect(privacyOnly).not.toContain("Contact support");
});

test("provider configuration and invitation precedence remain owned by the form", () => {
  const unconfigured = renderToStaticMarkup(
    <SignedOutPage>
      <ManagedAuthPanel presentation="embedded" onSubmit={async () => undefined} />
    </SignedOutPage>,
  );
  expect(unconfigured).not.toContain("Continue with Google");
  expect(unconfigured).not.toContain("Continue with Apple");
  const invited = renderToStaticMarkup(
    <SignedOutPage>
      <ManagedAuthPanel
        presentation="embedded"
        invitation={{ organizationName: "Example team", targetEmail: "invitee@example.test" }}
        socialProviders={["google", "github"]}
        onSocialSubmit={async () => undefined}
        onSubmit={async () => undefined}
      />
    </SignedOutPage>,
  );
  expect(invited).toContain("invitee@example.test");
  expect(invited).toContain("Example team");
  expect(invited).not.toContain("Continue with Google");
  expect(invited).not.toContain("Continue with GitHub");
});

test("configured Apple and Microsoft are available in both hosted sign-in and sign-up", () => {
  for (const initialMode of ["signin", "signup"] as const) {
    const rendered = renderToStaticMarkup(
      <ManagedAuthPanel
        initialMode={initialMode}
        socialProviders={["google", "github", "apple", "microsoft"]}
        onSocialSubmit={async () => undefined}
        onSubmit={async () => undefined}
      />,
    );
    expect(rendered).toContain("Continue with Apple");
    expect(rendered).toContain("Continue with Microsoft");
  }
});

test("on Opengeni Console's host, sign-in is Console's own", () => {
  const html = renderToStaticMarkup(
    <SignedOutPage pitch="console">
      <ManagedAuthPanel presentation="embedded" onSubmit={async () => undefined} />
    </SignedOutPage>,
  );
  expect(html).toContain(">Console</span>");
  expect(html).toContain("Your product&#x27;s agents,");
  expect(html).toContain("Your users&#x27; questions and answers");
  expect(html).not.toContain("Hand off real work.");
  expect(html).not.toContain("One workspace.");
  expect(html).toMatch(/<footer[\s\S]*For teams that build with Opengeni\.[\s\S]*<\/footer>/);
  expect(html).toContain("Forgot password?");
});

test("the pitch and header are the same on Sign in and Sign up", () => {
  const page = (mode: "signin" | "signup") =>
    renderToStaticMarkup(
      <SignedOutPage>
        <ManagedAuthPanel
          presentation="embedded"
          initialMode={mode}
          onSubmit={async () => undefined}
        />
      </SignedOutPage>,
    );
  const around = (html: string) =>
    html.replace(/<div class="w-full min-w-0 justify-self-center[\s\S]*$/, "");
  const signIn = page("signin");
  const signUp = page("signup");
  expect(signIn).toContain('<h2 class="text-base font-semibold">Sign in</h2>');
  expect(signUp).toContain('<h2 class="text-base font-semibold">Create account</h2>');
  expect(around(signIn)).toBe(around(signUp));
  expect(around(signIn)).toContain("Always-on agents for your engineering team.");
});
