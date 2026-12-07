import { afterEach, describe, expect, test } from "bun:test";
import { SesClient } from "../src/aws-ses";

const credentials = async () => ({
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  sessionToken: "session-token",
});

const email = {
  from: "Opengeni <opengeni@example.test>",
  to: "person@recipient.test",
  subject: "Reset your password",
  text: "Reset: https://opengeni.test/reset?token=PRIVATE",
  html: '<a href="https://opengeni.test/reset?token=PRIVATE">Reset</a>',
};

// A local SES v2 endpoint that records what it was sent.
let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
});
function sesEndpoint(answer: (request: Request, body: any) => Response) {
  const requests: { request: Request; body: any }[] = [];
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = JSON.parse(await request.text());
      requests.push({ request, body });
      return answer(request, body);
    },
  });
  return { requests, url: `http://127.0.0.1:${server.port}` };
}

describe("Amazon SES v2 SendEmail", () => {
  test("sends a signed SendEmail request and returns the message id", async () => {
    const ses = sesEndpoint(() => Response.json({ MessageId: "ses-message-1" }));
    const client = new SesClient({ region: "eu-west-1", endpointUrl: ses.url, credentials });

    const result = await client.send({ ...email, configurationSet: "opengeni" });

    expect(result).toEqual({ kind: "sent", messageId: "ses-message-1" });
    expect(ses.requests).toHaveLength(1);
    const [{ request, body }] = ses.requests;
    expect(new URL(request.url).pathname).toBe("/v2/email/outbound-emails");
    expect(request.method).toBe("POST");
    const authorization = request.headers.get("authorization") ?? "";
    expect(authorization).toStartWith("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/");
    expect(authorization).toContain("/eu-west-1/ses/aws4_request");
    expect(request.headers.get("x-amz-security-token")).toBe("session-token");
    expect(body).toEqual({
      FromEmailAddress: email.from,
      Destination: { ToAddresses: [email.to] },
      Content: {
        Simple: {
          Subject: { Data: email.subject, Charset: "UTF-8" },
          Body: {
            Text: { Data: email.text, Charset: "UTF-8" },
            Html: { Data: email.html, Charset: "UTF-8" },
          },
        },
      },
      ConfigurationSetName: "opengeni",
    });
  });

  test("an SES error keeps only the AWS error type, never its message", async () => {
    const ses = sesEndpoint(() =>
      Response.json(
        { message: "Email address is not verified: person@recipient.test" },
        { status: 400, headers: { "x-amzn-errortype": "MessageRejected:http://internal/" } },
      ),
    );
    const client = new SesClient({ region: "eu-west-1", endpointUrl: ses.url, credentials });
    expect(await client.send(email)).toEqual({
      kind: "answered",
      statusCode: 400,
      errorName: "MessageRejected",
    });
  });

  test("reads the error type from the body when the header is missing", async () => {
    const ses = sesEndpoint(() =>
      Response.json({ __type: "com.amazonaws#AccessDeniedException" }, { status: 403 }),
    );
    const client = new SesClient({ region: "eu-west-1", endpointUrl: ses.url, credentials });
    expect(await client.send(email)).toMatchObject({ errorName: "AccessDeniedException" });
  });

  test("missing AWS credentials never contact SES", async () => {
    const ses = sesEndpoint(() => Response.json({ MessageId: "never" }));
    const client = new SesClient({
      region: "eu-west-1",
      endpointUrl: ses.url,
      credentials: async () => {
        const error = new Error("Could not load credentials from any providers");
        error.name = "CredentialsProviderError";
        throw error;
      },
    });
    expect(await client.send(email)).toEqual({
      kind: "no_credentials",
      errorName: "CredentialsProviderError",
    });
    expect(ses.requests).toHaveLength(0);
  });

  test("a lost connection is no answer", async () => {
    const client = new SesClient({
      region: "eu-west-1",
      endpointUrl: "http://127.0.0.1:1",
      credentials,
    });
    expect((await client.send(email)).kind).toBe("no_answer");
  });

  test("a credentials lookup that never answers is dropped, and the next send recovers", async () => {
    const ses = sesEndpoint(() => Response.json({ MessageId: "after-recovery" }));
    let lookups = 0;
    const client = new SesClient({
      region: "eu-west-1",
      endpointUrl: ses.url,
      credentialsTimeoutMs: 50,
      credentials: () => {
        lookups += 1;
        return lookups === 1 ? new Promise(() => {}) : credentials();
      },
    });
    expect(await client.send(email)).toEqual({
      kind: "no_credentials",
      errorName: "CredentialsTimeout",
    });
    expect(ses.requests).toHaveLength(0);
    expect(await client.send(email)).toEqual({ kind: "sent", messageId: "after-recovery" });
    expect(lookups).toBe(2);
  });
});
