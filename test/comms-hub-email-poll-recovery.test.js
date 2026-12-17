import test from "node:test";
import assert from "node:assert/strict";
import { CommsHubEmailPollWorker } from "../services/comms-hub/workers/emailPollWorker.js";
import { CommsHubError } from "../services/comms-hub/errors.js";
import { OneComMailClient } from "../services/comms-hub/clients/oneComMailClient.js";
import { sha256Hex, stableId } from "../services/comms-hub/domain/ids.js";

const now = new Date("2026-11-30T12:00:00.000Z");
const raw = Buffer.from("Subject: private-fixture-enquiry\r\n\r\nRaw bytes to preserve privately.");

function fixture({ state = { last_uid: 95, uid_validity: 7 }, cursor = { highestUid: 100, uidValidity: 7 }, messages = [], receipt = true } = {}) {
  const calls = { fetch: [], persist: [], complete: [], fail: [], r2: [], quarantine: [], resolved: [] };
  const stateById = new Map();
  const context = {
    config: {
      emailPollWorkerEnabled: true, emailPollMs: 60_000, emailPollLeaseMs: 60_000, emailPollBatchSize: 3,
      emailStartupRecoveryUidLookback: 10, emailStartupRecoveryMaxAgeDays: 14,
      emailHistoricalBackfillEnabled: false, oneComEmailAccountKey: "info", oneComMailbox: "INBOX",
    },
    operationsRepository: {
      async claimEmailPollState() { return { attempts: 1, ...state }; },
      async completeEmailPollState(input) { calls.complete.push(input); return input; },
      async failEmailPollState(input) { calls.fail.push(input); return input; },
      async getQuarantineItem(id) { return stateById.get(id); },
    },
    oneComMail: {
      async getMailboxCursor() { return cursor; },
      async fetchMessages(input) {
        calls.fetch.push(input);
        const found = messages.find((message) => message.uid > input.afterUid);
        return { messages: found ? [found] : [], highestUid: cursor.highestUid, uidValidity: found?.uidValidity ?? cursor.uidValidity };
      },
    },
    emailService: {
      async persistFetched(input) {
        calls.persist.push(input);
        if (input.parsed?.errorCode) throw new CommsHubError(422, input.parsed.errorCode, "Private fixture detail.");
        return { id: input.parsed?.id, attachments: [] };
      },
    },
    privateR2: { async putBuffer(key, bytes, type, metadata) {
      calls.r2.push({ key, bytes, type, metadata });
      return { key };
    } },
    quarantineService: { async quarantine(input) {
      calls.quarantine.push(input);
      if (!receipt) return null;
      const id = stableId("qua", input.sourceType, input.sourceId);
      stateById.set(id, { id, status: "quarantined", payload_reference: input.payloadReference, metadata: input.metadata });
      return { id };
    }, async resolve(id, identity, decision) {
      calls.resolved.push({ id, identity, decision });
      const current = stateById.get(id);
      if (current) current.status = decision.disposition;
      return current;
    } },
  };
  return { calls, context, state, cursor, run: () => new CommsHubEmailPollWorker({ context }).runOnce({ now }) };
}

const pending = (uid, id, receivedAt = "2026-11-30T11:00:00.000Z") => ({ uid, parsed: { id, receivedAt } });

for (const [kind, oldUid, generation] of [["uidvalidity_recovery", 200, 8], ["mailbox_reset_recovery", 200, 7]]) {
  test(`${kind} processes recent messages and excludes older mail before committing a lower safe watermark`, async () => {
    const { calls, run } = fixture({
      state: { last_uid: oldUid, uid_validity: 7 }, cursor: { highestUid: 50, uidValidity: generation },
      messages: [pending(42, "too-old", "2026-08-01T11:00:00.000Z"), pending(45, "present")],
    });
    const result = await run();
    assert.equal(result.resetRecovery, kind);
    assert.deepEqual(calls.fetch.map((call) => call.afterUid), [40, 42, 45]);
    assert.deepEqual(calls.persist.map((call) => call.uid), [45]);
    assert.equal(result.processed, 1);
    assert.equal(calls.complete[0].lastUid, 50);
    assert.equal(calls.complete[0].uidValidity, generation);
  });
}

test("a poison sender or parse failure is archived privately before later mail is processed", async () => {
  const senderPoison = { uid: 96, raw, parsed: { errorCode: "email_sender_missing" } };
  const parsePoison = { uid: 97, raw: Buffer.from("An unreadable second message."), parseFailed: true };
  const { calls, context, run } = fixture({ messages: [senderPoison, parsePoison, pending(98, "legitimate")] });
  const sequencing = [];
  const persist = context.emailService.persistFetched;
  context.emailService.persistFetched = async (input) => { sequencing.push("persist-" + input.uid); return persist(input); };
  const quarantine = context.quarantineService.quarantine;
  context.quarantineService.quarantine = async (input) => { sequencing.push("quarantine-" + input.metadata.uid); return quarantine(input); };
  const result = await run();
  assert.deepEqual(sequencing, ["persist-96", "quarantine-96", "quarantine-97", "persist-98"]);
  assert.equal(result.quarantinedCount, 2);
  assert.equal(result.processed, 1);
  assert.equal(calls.complete[0].lastUid, 98);
  assert.deepEqual(calls.quarantine.map((item) => item.sourceType), ["email_poll_message", "email_poll_message"]);
  assert.equal(calls.r2[0].bytes.toString(), raw.toString());
  assert.equal(calls.r2[0].type, "application/octet-stream");
  assert.equal(calls.r2[0].metadata.sha256, sha256Hex(raw));
  assert.match(calls.r2[0].key, /^quarantine\/email\/eml_[a-z0-9]+\.eml$/);
  assert.equal(calls.quarantine[0].payloadReference, calls.r2[0].key);
  assert.ok(!JSON.stringify(calls.quarantine).includes("private-fixture-enquiry"));
  assert.ok(calls.fetch.every((call) => call.limit === 1 && call.includeRaw));
});

test("a recovered mailbox poll automatically resolves only the mailbox-level quarantine", async () => {
  const { calls, context, run } = fixture({ messages: [] });
  const id = stableId("qua", "email_poll", "info:INBOX");
  context.operationsRepository.getQuarantineItem = async (quarantineId) => quarantineId === id
    ? { id, status: "quarantined", source_type: "email_poll" }
    : null;

  const result = await run();

  assert.equal(result.processed, 0);
  assert.equal(calls.resolved.length, 1);
  assert.equal(calls.resolved[0].id, id);
  assert.equal(calls.resolved[0].decision.disposition, "resolved");
  assert.match(calls.resolved[0].decision.reason, /caught up through UID 95/);
});

test("a recovered copy under a new UID generation reuses the same private receipt", async () => {
  const item = { uid: 96, raw, parsed: { errorCode: "email_sender_missing" } };
  const { calls, cursor, run } = fixture({ messages: [item] });
  await run();
  item.uid = 8;
  cursor.uidValidity = 9;
  cursor.highestUid = 10;
  await run();
  assert.equal(calls.quarantine.filter((item) => item.sourceType === "email_poll_message").length, 1);
  assert.equal(calls.r2[0].key, calls.r2[1].key);
  assert.equal(calls.complete.at(-1).lastUid, 10);
});

test("temporary provider or data failures keep the original watermark and are not treated as poison", async () => {
  const item = { uid: 96, raw, parsed: { errorCode: "d1_temporary_unavailable" } };
  const { calls, run } = fixture({ messages: [item, pending(97, "legitimate")] });
  await assert.rejects(run, { code: "d1_temporary_unavailable" });
  assert.equal(calls.complete.length, 0);
  assert.deepEqual(calls.persist.map((call) => call.uid), [96]);
  assert.deepEqual(calls.r2, []);
  assert.equal(calls.quarantine[0].sourceType, "email_poll");
});

test("unconfirmed durable quarantine never advances past the poison message", async () => {
  const { calls, run } = fixture({ receipt: false, messages: [{ uid: 96, raw, parseFailed: true }, pending(97, "legitimate")] });
  await assert.rejects(run, { code: "email_poll_quarantine_unconfirmed" });
  assert.equal(calls.complete.length, 0);
  assert.deepEqual(calls.persist, []);
  assert.equal(calls.fail.length, 1);
  assert.equal(calls.r2.length, 1);
});

test("a generation change between cursor read and message fetch stops before processing the wrong UID", async () => {
  const { calls, run } = fixture({ messages: [{ ...pending(96, "wrong generation"), uidValidity: 8 }] });
  await assert.rejects(run, { code: "email_poll_generation_changed_during_fetch" });
  assert.equal(calls.complete.length, 0);
  assert.deepEqual(calls.persist, []);
});

test("the IMAP adapter returns raw bytes only when asked and does not mark the message read", async () => {
  const client = new OneComMailClient({});
  const commands = [];
  client.withImapSession = async (callback) => callback({
    async command(command) {
      commands.push(command);
      if (command.startsWith("EXAMINE")) return { lines: ["* OK [UIDVALIDITY 7]"] };
      if (command.startsWith("UID SEARCH")) return { lines: ["* SEARCH 96 97"] };
      return { literals: [raw] };
    },
  });
  const requested = await client.fetchMessages({ afterUid: 95, limit: 25, includeRaw: true });
  const ordinary = await client.fetchMessages({ afterUid: 95, limit: 1 });
  assert.equal(requested.messages.length, 1);
  assert.ok(requested.messages[0].raw.equals(raw));
  assert.equal(requested.messages[0].parsed.from, null);
  assert.equal("raw" in ordinary.messages[0], false);
  assert.ok(commands.includes("UID FETCH 96 (UID BODY.PEEK[])"));
});

test("confirmed expunge in the same generation does not strand the next UID", async () => {
  const { calls, context, state, run } = fixture();
  const commands = [];
  const client = new OneComMailClient({});
  client.getMailboxCursor = context.oneComMail.getMailboxCursor;
  client.withImapSession = async callback => callback({
    async command(command) {
      commands.push(command);
      if (command.startsWith("EXAMINE")) return { lines: ["* OK [UIDVALIDITY 7]"] };
      if (command === "UID SEARCH UID 96:*") return { lines: ["* SEARCH 96 97"] };
      if (command === "UID FETCH 96 (UID BODY.PEEK[])") return { lines: ["A4 OK FETCH"], literals: [] };
      if (command === "UID SEARCH UID 96") return { lines: ["* SEARCH"] };
      if (command === "UID SEARCH UID 97:*") return { lines: ["* SEARCH 97"] };
      if (command === "UID FETCH 97 (UID BODY.PEEK[])") return { literals: [raw] };
      if (command === "UID SEARCH UID 98:*") return { lines: ["* SEARCH"] };
      throw new Error("Unexpected IMAP command.");
    },
  });
  context.oneComMail = client;
  const result = await run();
  assert.equal(result.processed, 1);
  assert.deepEqual(calls.persist.map(x => x.uid), [97]);
  assert.equal(calls.complete[0].lastUid, 97);
  assert.deepEqual(calls.quarantine, []);
  assert.equal(commands.filter(x => x === "UID FETCH 97 (UID BODY.PEEK[])").length, 1);
  assert.ok(commands.includes("UID SEARCH UID 96"));
  state.last_uid = calls.complete[0].lastUid;
  assert.equal((await run()).processed, 0);
  assert.deepEqual(calls.persist.map(x => x.uid), [97]);
});

for (const scenario of ["present", "no search response", "generation changed"]) {
  test(`no body and ${scenario} retries without advancing the UID or fetching later mail`, async () => {
    const { calls, context, run } = fixture();
    const commands = [];
    const client = new OneComMailClient({});
    client.getMailboxCursor = context.oneComMail.getMailboxCursor;
    client.withImapSession = async callback => {
      let examines = 0;
      return callback({ async command(command) {
        commands.push(command);
        if (command.startsWith("EXAMINE")) {
          examines += 1;
          return { lines: [scenario === "generation changed" && examines === 2 ? "* OK [UIDVALIDITY 8]" : "* OK [UIDVALIDITY 7]"] };
        }
        if (command === "UID SEARCH UID 96:*") return { lines: ["* SEARCH 96 97"] };
        if (command === "UID FETCH 96 (UID BODY.PEEK[])") return { literals: [] };
        if (command === "UID SEARCH UID 96") return { lines: scenario === "present" ? ["* SEARCH 96"] : [] };
        throw new Error("Unexpected IMAP command.");
      } });
    };
    context.oneComMail = client;
    await assert.rejects(run, { code: "email_poll_message_body_unavailable" });
    assert.equal(calls.complete.length, 0);
    assert.equal(calls.fail.length, 1);
    assert.deepEqual(calls.persist, []);
    assert.ok(!commands.includes("UID FETCH 97 (UID BODY.PEEK[])"));
    assert.equal(calls.quarantine[0].errorCode, "email_poll_message_body_unavailable");
  });
}

test("an explicitly empty initial UID search remains an ordinary successful poll", async () => {
  const { calls, context, run } = fixture();
  const client = new OneComMailClient({});
  client.getMailboxCursor = context.oneComMail.getMailboxCursor;
  client.withImapSession = async callback => callback({
    async command(command) {
      if (command.startsWith("EXAMINE")) return { lines: ["* OK [UIDVALIDITY 7]"] };
      assert.equal(command, "UID SEARCH UID 96:*");
      return { lines: ["* SEARCH"] };
    },
  });
  context.oneComMail = client;
  assert.equal((await run()).processed, 0);
  assert.equal(calls.complete[0].lastUid, 95);
  assert.deepEqual(calls.quarantine, []);
});
