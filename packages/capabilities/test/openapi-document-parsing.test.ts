import { describe, expect, test } from "bun:test";

import { parseOpenApiDocument } from "../src";

const YAML_DOCUMENT = `
openapi: 3.0.3
info: { title: Orders, version: "1" }
x-shared: &shared
  description: OK
paths:
  /orders:
    get:
      responses:
        "200":
          <<: *shared
        404: { description: Missing }
    post:
      description: |
        First line
        Second line
      responses: {}
`;

describe("OpenAPI document formats", () => {
  test("reads YAML with anchors, merge keys, numeric keys and block text", () => {
    const document = parseOpenApiDocument(YAML_DOCUMENT);
    expect(document.openapi).toBe("3.0.3");
    expect(document.paths).toEqual({
      "/orders": {
        get: {
          responses: { "200": { description: "OK" }, "404": { description: "Missing" } },
        },
        post: { description: "First line\nSecond line\n", responses: {} },
      },
    });
  });

  test("reads JSON", () => {
    const source = { openapi: "3.1.0", info: { title: "Orders", version: "1" }, paths: {} };
    expect(parseOpenApiDocument(JSON.stringify(source))).toEqual(source);
  });

  test.each(["!!js/regexp /a/", "!!js/undefined ''", "!custom value"])(
    "accepts only standard YAML types: %s",
    (value) => {
      expect(() =>
        parseOpenApiDocument(`openapi: 3.0.3\ninfo: { title: ${value} }\npaths: {}\n`),
      ).toThrow("OpenAPI document is not valid JSON or YAML");
    },
  );
});
