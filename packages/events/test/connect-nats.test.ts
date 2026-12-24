import { expect, test } from "bun:test";
import { inspect } from "node:util";
import { createNatsEventBus } from "../src/index";

test.each(["nats://user:s3cretpw@bus:port", "nats://user:12/s3cretpw@bus:4222"])(
  "a malformed NATS URL is not repeated in the error: %s",
  async (url) => {
    const error = await createNatsEventBus(url).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toMatchObject({ code: "INVALID_OPENGENI_NATS_URL" });
    expect(inspect(error, { depth: 9, showHidden: true })).not.toMatch(/s3cretpw|bus:/);
  },
);

test("other connection errors pass through", async () => {
  const refused = Object.assign(new Error("refused"), { code: "CONNECTION_REFUSED" });
  await expect(
    createNatsEventBus("nats://bus:4222", undefined, { connect: () => Promise.reject(refused) }),
  ).rejects.toBe(refused);
});
