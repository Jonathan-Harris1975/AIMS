import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const sessionDir = await mkdtemp(join(tmpdir(), "aims-kdp-test-"));
process.env.KDP_SESSION_DIR = sessionDir;
const { classifyKdpLoginPage } = await import("../services/kdp/engine/login.ts");
const { saveSessionState, sessionExists, sessionFilePath } = await import("../services/kdp/engine/session.ts");

test.after(() => rm(sessionDir, { recursive: true, force: true }));

test("login challenge diagnostics are actionable but do not echo provider text", () => {
  const confidential = " 789012 alice@example.invalid";
  for (const [text, stage, expected] of [
    ["Robot check", "email", /authorized Amazon session/],
    ["Verify your identity", "password", /does not support/],
    ["Approve the notification", "verification", /does not support/],
    ["The verification code is invalid", "verification", /invalid or expired/],
    ["Your password is incorrect", "password", /configured KDP credentials/],
    ["Service unavailable", "password", /provider status/],
  ]) {
    const result = classifyKdpLoginPage(text + confidential, stage);
    assert.match(result, expected);
    assert.doesNotMatch(result, /789012|alice@example/);
  }
  assert.equal(classifyKdpLoginPage("Verify your identity. Enter your code", "otp_submit", true), null);
  assert.equal(classifyKdpLoginPage("Enter your code", "verification", true), null);
});

test("private storage atomically replaces complete session state and retains old state on serialization failure", async () => {
  assert.equal(await sessionExists(), false);
  const first = { cookies: [], origins: [] };
  await saveSessionState(first);
  assert.equal(await sessionExists(), true);
  assert.equal((await stat(sessionDir)).mode & 0o777, 0o700);
  assert.equal((await stat(sessionFilePath())).mode & 0o777, 0o600);
  const broken = {};
  broken.self = broken;
  await assert.rejects(saveSessionState(broken), TypeError);
  assert.deepEqual(JSON.parse(await readFile(sessionFilePath(), "utf8")), first);
  const next = { ...first, origins: [{ origin: "https://example.invalid", localStorage: [] }] };
  await saveSessionState(next);
  assert.deepEqual(JSON.parse(await readFile(sessionFilePath(), "utf8")), next);
  assert.deepEqual(await readdir(sessionDir), ["amazon-kdp.json"]);
});
