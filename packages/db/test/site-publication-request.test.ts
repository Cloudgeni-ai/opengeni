import { expect, test } from "bun:test";
import {
  sameSitePublicationRequest,
  sitePublicationRequest,
} from "../src/site-publication-request";

test("publication retry compares upload identity, metadata and tools without content hashes", () => {
  const input = {
    uploadId: "upload-1",
    title: "Dashboard",
    description: null,
    requestedTools: [{ serverId: "one", toolName: "read" }],
  };
  const receipt = sitePublicationRequest(input);
  expect(sameSitePublicationRequest(receipt, input)).toBe(true);
  expect(
    sameSitePublicationRequest(Object.fromEntries(Object.entries(receipt).reverse()), input),
  ).toBe(true);
  for (const changed of [
    { uploadId: "upload-2" },
    { title: "Other" },
    { description: "Changed" },
    { requestedTools: [] },
  ]) {
    expect(sameSitePublicationRequest(receipt, { ...input, ...changed })).toBe(false);
  }
  // A receipt from before apps had icons has no such field and still matches.
  expect(receipt).not.toHaveProperty("avatar");
  const avatar = { kind: "emoji", emoji: "📊", hue: 210 } as const;
  expect(sameSitePublicationRequest(receipt, { ...input, avatar })).toBe(false);
  const iconReceipt = sitePublicationRequest({ ...input, avatar });
  expect(sameSitePublicationRequest(iconReceipt, { ...input, avatar })).toBe(true);
  expect(sameSitePublicationRequest(iconReceipt, { ...input, avatar: null })).toBe(false);
  expect(sameSitePublicationRequest(null, input)).toBe(true);
  expect(sameSitePublicationRequest(sitePublicationRequest({}), { description: null })).toBe(false);
});
