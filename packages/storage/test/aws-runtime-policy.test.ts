import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Every S3 request the storage layer can send needs an IAM action, and the AWS
 * Terraform root's runtime role must grant each one: a missing action makes
 * that request fail with AccessDenied on AWS only (S3-compatible servers that
 * do not enforce IAM never show it). The storage layer reaches S3 only through
 * the commands provider-sdk-s3.ts re-exports, so a command added there without
 * a row here, or a row whose action the policy lacks, fails this test.
 */
const IAM_ACTION_BY_COMMAND: Record<string, string> = {
  PutObjectCommand: "s3:PutObject",
  GetObjectCommand: "s3:GetObject",
  HeadObjectCommand: "s3:GetObject",
  DeleteObjectCommand: "s3:DeleteObject",
  ListObjectsV2Command: "s3:ListBucket",
  // Starting, sending and completing parts are all authorized as PutObject.
  CreateMultipartUploadCommand: "s3:PutObject",
  UploadPartCommand: "s3:PutObject",
  CompleteMultipartUploadCommand: "s3:PutObject",
  AbortMultipartUploadCommand: "s3:AbortMultipartUpload",
  ListPartsCommand: "s3:ListMultipartUploadParts",
};

const repositoryRoot = join(import.meta.dir, "..", "..", "..");

function reexportedCommands(): string[] {
  const source = readFileSync(join(import.meta.dir, "..", "src", "provider-sdk-s3.ts"), "utf8");
  return [...source.matchAll(/\b([A-Za-z0-9]+Command)\b/gu)].map((match) => match[1]!);
}

function runtimePolicyActions(): Set<string> {
  const terraform = readFileSync(join(repositoryRoot, "deploy", "terraform", "aws", "main.tf"));
  const text = terraform.toString("utf8");
  const start = text.indexOf('data "aws_iam_policy_document" "runtime"');
  expect(start).toBeGreaterThanOrEqual(0);
  // The runtime policy document runs until the next top-level block.
  const rest = text.slice(start + 1);
  const end = rest.search(/\n(resource|data|locals|module|output|variable) /u);
  const block = end === -1 ? rest : rest.slice(0, end);
  return new Set([...block.matchAll(/"(s3:[A-Za-z*]+)"/gu)].map((match) => match[1]!));
}

describe("AWS runtime role", () => {
  test("grants the IAM action of every S3 request the storage layer sends", () => {
    const commands = [...new Set(reexportedCommands())];
    expect(commands.length).toBeGreaterThan(0);
    const granted = runtimePolicyActions();
    const missing = commands.flatMap((command) => {
      const action = IAM_ACTION_BY_COMMAND[command];
      if (action === undefined) return [`${command}: no IAM action recorded in this test`];
      return granted.has(action) ? [] : [`${command}: ${action} is not granted`];
    });
    expect(missing).toEqual([]);
  });

  test("grants the actions part uploads need", () => {
    const granted = runtimePolicyActions();
    for (const action of ["s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"]) {
      expect(granted.has(action)).toBe(true);
    }
  });
});
