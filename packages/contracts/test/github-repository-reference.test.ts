import { describe, expect, test } from "bun:test";
import {
  githubRepositoryReferencesInText,
  parseGitHubRepositoryReference,
} from "../src/github-repository-reference";

describe("parseGitHubRepositoryReference", () => {
  test("names a repository by owner/name or by any github.com link into it", () => {
    for (const value of [
      "codefreezefi/registration",
      "codefreezefi/registration.git",
      "codefreezefi/registration/",
      "https://github.com/codefreezefi/registration",
      "http://github.com/codefreezefi/registration",
      "https://www.github.com/codefreezefi/registration.git",
      "github.com/codefreezefi/registration",
      "https://github.com/codefreezefi/registration/pull/3",
      "https://github.com/codefreezefi/registration/issues/12#issuecomment-1",
      "https://github.com/codefreezefi/registration/blob/main/README.md",
      "https://github.com/codefreezefi/registration?tab=readme-ov-file",
    ]) {
      expect(parseGitHubRepositoryReference(value)).toEqual({
        owner: "codefreezefi",
        name: "registration",
        key: "codefreezefi/registration",
        tree: null,
      });
    }
  });

  test("keeps what a branch link names after /tree/", () => {
    expect(parseGitHubRepositoryReference("https://github.com/Acme/App/tree/main")?.tree).toBe(
      "main",
    );
    expect(
      parseGitHubRepositoryReference("https://github.com/Acme/App/tree/feature/login-form/")?.tree,
    ).toBe("feature/login-form");
    expect(parseGitHubRepositoryReference("https://github.com/Acme/App/tree/a%2Fb")?.tree).toBe(
      "a/b",
    );
    expect(parseGitHubRepositoryReference("https://github.com/Acme/App")?.key).toBe("acme/app");
  });

  test("names an enterprise managed user's repository (name_shortcode owner)", () => {
    expect(parseGitHubRepositoryReference("jdoe_acme/tools")?.key).toBe("jdoe_acme/tools");
    expect(parseGitHubRepositoryReference("https://github.com/jdoe_acme/tools")?.owner).toBe(
      "jdoe_acme",
    );
  });

  test("names nothing for other hosts, GitHub's own pages or malformed names", () => {
    for (const value of [
      "",
      "registration",
      "https://gitlab.com/codefreezefi/registration",
      "https://github.com/codefreezefi",
      "https://github.com/orgs/codefreezefi/repositories",
      "https://github.com/settings/installations",
      "see https://github.com/a/b",
      "https://github.com/a/b and more",
      "-bad/name",
      "owner/..",
      "a/b/c",
      "notgithub.com/a/b",
    ]) {
      expect(parseGitHubRepositoryReference(value)).toBeNull();
    }
  });
});

describe("githubRepositoryReferencesInText", () => {
  test("finds the repositories a message names, in order, once each", () => {
    const text =
      "Fix the date bug in http://github.com/codefreezefi/registration. Also look at " +
      "codefreezefi/codefreeze.fi, and https://github.com/codefreezefi/registration/pull/3 again.";
    expect(githubRepositoryReferencesInText(text).map((reference) => reference.key)).toEqual([
      "codefreezefi/registration",
      "codefreezefi/codefreeze.fi",
    ]);
  });

  test("a branch link wins over an earlier plain mention", () => {
    const [reference] = githubRepositoryReferencesInText(
      "acme/app: push to https://github.com/acme/app/tree/release-2",
    );
    expect(reference).toEqual({
      owner: "acme",
      name: "app",
      key: "acme/app",
      tree: "release-2",
    });
  });

  test("ignores paths, addresses and links that are not github.com repositories", () => {
    const text = [
      "edit apps/api/src/index.ts and ./scripts/run.sh",
      "mail me@example.com/x",
      "https://example.com/acme/app",
      "https://github.com/orgs/acme",
      "C:/Users/me",
    ].join("\n");
    expect(githubRepositoryReferencesInText(text)).toEqual([]);
  });

  test("bare words with owner/name shape are only candidates", () => {
    // The caller checks every candidate against what is installed.
    expect(githubRepositoryReferencesInText("use and/or, see acme/app").map((r) => r.key)).toEqual([
      "and/or",
      "acme/app",
    ]);
  });

  test("bare names in code or quotes are not requests; links there still are", () => {
    const text = [
      "push this to acme/api",
      "> earlier: use acme/quoted",
      "run `git clone acme/inline` and",
      "```",
      "error: acme/fenced not found",
      "see https://github.com/acme/linked",
      "```",
      "```",
      "unclosed acme/pasted",
    ].join("\n");
    expect(githubRepositoryReferencesInText(text, 10).map((r) => r.key)).toEqual([
      "acme/api",
      "acme/linked",
    ]);
  });

  test("a bare owner with `_` is not a candidate, but a link or explicit name with one is", () => {
    expect(githubRepositoryReferencesInText("see my_dir/file and jdoe_acme/app")).toEqual([]);
    expect(
      githubRepositoryReferencesInText("https://github.com/jdoe_acme/app").map((r) => r.key),
    ).toEqual(["jdoe_acme/app"]);
  });

  test("stops at the limit", () => {
    const text = Array.from({ length: 9 }, (_, index) => `https://github.com/o/r${index}`).join(
      " ",
    );
    expect(githubRepositoryReferencesInText(text, 3).map((r) => r.name)).toEqual([
      "r0",
      "r1",
      "r2",
    ]);
  });

  test("finds SSH remotes and a trailing slash, but not other hosts that end in github.com", () => {
    const text = [
      "origin  git@github.com:acme/api.git (push)",
      "clone ssh://git@github.com/acme/tools.git",
      "and look at acme/web/ too",
      "not notgithub.com/acme/fake or mygithub.com/acme/fake2",
      "nor gist.github.com/acme/0123abcd",
    ].join("\n");
    expect(githubRepositoryReferencesInText(text, 10).map((r) => r.key)).toEqual([
      "acme/api",
      "acme/tools",
      "acme/web",
    ]);
  });

  test("names nothing inside another host's link, even where its path or query holds a repository", () => {
    const text = [
      "https://evil.example/github.com/acme/app",
      "https://evil.example/r?to=github.com/acme/app2",
      "https://evil.example/r?repo=acme/app3",
      "https://evil.example/?r=git@github.com:acme/app4.git",
      "evil.example/github.com/acme/app5",
      "but https://github.com/acme/real and acme/also",
    ].join("\n");
    expect(githubRepositoryReferencesInText(text, 10).map((r) => r.key)).toEqual([
      "acme/real",
      "acme/also",
    ]);
  });

  test("reads every link with a scheme whole: github.com with a user or port names it, a bracket or quote never ends another host's link", () => {
    expect(
      githubRepositoryReferencesInText(
        "see https://user@github.com/acme/app and (https://github.com:443/acme/web). Also https://github.com./acme/api",
        10,
      ).map((r) => r.key),
    ).toEqual(["acme/app", "acme/web", "acme/api"]);
    const foreign = [
      "https://evil.example/a(github.com/acme/x1)",
      "https://evil.example/a[x]github.com/acme/x2",
      "https://evil.example/a'github.com/acme/x3",
    ].join("\n");
    expect(githubRepositoryReferencesInText(foreign, 10)).toEqual([]);
    // Links joined by a comma are read one by one.
    expect(
      githubRepositoryReferencesInText(
        "https://github.com/acme/app,https://evil.example/acme/other",
        10,
      ).map((r) => r.key),
    ).toEqual(["acme/app"]);
    // A Markdown link ends at its closing parenthesis; GitHub-looking text
    // inside one foreign destination still names nothing.
    expect(
      githubRepositoryReferencesInText(
        "[docs](https://example.com/guide),[repo](https://github.com/acme/widget) and [x](https://example.com/a(github.com/acme/hidden))",
        10,
      ).map((r) => r.key),
    ).toEqual(["acme/widget"]);
    // Parentheses inside a destination are part of it.
    expect(
      githubRepositoryReferencesInText(
        "[docs](https://evil.example/wiki/Foo_(bar)?r=https://github.com/acme/app) then [repo](https://github.com/acme/real)",
        10,
      ).map((r) => r.key),
    ).toEqual(["acme/real"]);
    // Right after a closed foreign link, a trailing-dot host or a port still names its repository.
    expect(
      githubRepositoryReferencesInText(
        "[docs](https://example.com/guide),[repo](https://github.com./acme/widget) and [d](https://example.com/g),[r](https://github.com:443/acme/port)",
        10,
      ).map((r) => r.key),
    ).toEqual(["acme/widget", "acme/port"]);
    // Commas inside a Markdown destination don't split it.
    expect(
      githubRepositoryReferencesInText(
        "[compare](https://example.com/compare?urls=https://example.com/a,https://github.com/acme/widget)",
        10,
      ),
    ).toEqual([]);
    // Right after a long destination, a link joined by a comma is still read.
    expect(
      githubRepositoryReferencesInText(
        `[compare](https://example.test/compare?state=${"x".repeat(2_050)}),https://github.com/acme/widget`,
        10,
      ).map((r) => r.key),
    ).toEqual(["acme/widget"]);
    // A quoted link without a scheme is read whole up to its closer.
    expect(
      githubRepositoryReferencesInText(
        'Inspect "github.com/acme/widget/tree/feature(foo)"',
        10,
      ).map((r) => r.tree),
    ).toEqual(["feature(foo)"]);
    // A branch with parentheses keeps them inside a Markdown destination.
    expect(
      githubRepositoryReferencesInText(
        "[branch](https://github.com/acme/widget/tree/feature(foo))",
        10,
      ).map((r) => [r.key, r.tree]),
    ).toEqual([["acme/widget", "feature(foo)"]]);
    // A closed link keeps trailing punctuation in its branch; prose drops it.
    expect(
      githubRepositoryReferencesInText(
        "[branch](https://github.com/acme/widget/tree/release!) and https://github.com/acme/other/tree/dev!",
        10,
      ).map((r) => r.tree),
    ).toEqual(["release!", "dev"]);
    // A closed link still drops `.` and `:`, which no branch ends with.
    expect(
      githubRepositoryReferencesInText(
        "[a](https://github.com/acme/app.) and [b](https://github.com/acme/web/tree/main.)",
        10,
      ).map((r) => [r.key, r.tree]),
    ).toEqual([
      ["acme/app", null],
      ["acme/web", "main"],
    ]);
    // A quoted link without a scheme is closed too; unquoted it is prose.
    expect(
      githubRepositoryReferencesInText(
        'Inspect "github.com/acme/widget/tree/release!" and github.com/acme/other/tree/dev!',
        10,
      ).map((r) => r.tree),
    ).toEqual(["release!", "dev"]);
    // A destination too long to find its closer names nothing, even after a comma.
    expect(
      githubRepositoryReferencesInText(
        `[compare](https://example.test/compare?state=${"x".repeat(2_050)}&urls=https://example.test/a,https://github.com/acme/widget)`,
        10,
      ),
    ).toEqual([]);
    // A link cut by the length limit is not read half.
    const link = "https://github.com/acme/widget/tree/release";
    expect(
      githubRepositoryReferencesInText(`${" ".repeat(65_536 - link.length)}${link}-2026`, 10),
    ).toEqual([]);
    // A branch link whose branch can't be decoded names nothing.
    expect(
      githubRepositoryReferencesInText(
        "https://github.com/acme/widget/tree/%FF and [b](https://github.com/acme/other/tree/%E0%A4)",
        10,
      ),
    ).toEqual([]);
    // A branch link keeps its ref.
    expect(
      githubRepositoryReferencesInText("https://github.com/acme/app/tree/release/2026", 10).map(
        (r) => r.tree,
      ),
    ).toEqual(["release/2026"]);
  });

  test("reads a long text of links glued together in linear time", () => {
    const glued = [
      "(https://e.example/a)".repeat(50_000),
      "https://e.example/a,".repeat(50_000),
      "(https://e.example/a,".repeat(50_000),
      '"github.com/a/b(x'.repeat(60_000),
      `https://e.example/${".".repeat(1_000_000)}x`,
      `[x](https://e.example/${"(".repeat(1_000_000)}`,
    ];
    for (const text of glued) {
      const started = performance.now();
      expect(githubRepositoryReferencesInText(`${text} acme/app`, 10)).toEqual([]);
      expect(performance.now() - started).toBeLessThan(1_000);
    }
    // A repository named early in a long message is still found.
    expect(
      githubRepositoryReferencesInText(
        `see https://github.com/acme/app ${"(https://e.example/a)".repeat(50_000)}`,
        10,
      ).map((r) => r.key),
    ).toEqual(["acme/app"]);
  });

  test("reads dense links without a scheme, with non-ASCII text, in linear time", () => {
    // One whitespace-free run of about 60 KB, then the rest of the message.
    const run = (unit: string, extra: string) =>
      `${unit.repeat(Math.floor(60_000 / unit.length))}${extra} done`;
    const dense = [
      run("(github.com/a", ""),
      run("(github.com/a", "中"),
      run("(github.com/a", "é".repeat(5)),
      run("(github.com/a", "中".repeat(5)),
      run("[github.com/a", "é"),
      run("中(github.com/a", ""),
    ];
    for (const text of dense) {
      const started = performance.now();
      githubRepositoryReferencesInText(text, 10);
      expect(performance.now() - started).toBeLessThan(50);
    }
  });
});
