import tls from "node:tls";
import { CommsHubError } from "../errors.js";
import { buildRawEmail, parseRawEmail } from "../domain/email.js";
import { classifySmtpSendFailure, deliveryStatusParameters } from "../domain/smtp.js";
import { recordProviderOutcome } from "../../shared/utils/operationalExcellence.js";

function quoteImap(value) {
  return `"${String(value ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function text(value, maximum = 1000) {
  return String(value ?? "").trim().slice(0, maximum);
}

class BufferedSocketReader {
  constructor(socket, timeoutMs) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.chunks = [];
    this.length = 0;
    this.ended = false;
    this.error = null;
    this.waiters = new Set();
    socket.on("data", (chunk) => {
      const value = Buffer.from(chunk);
      if (!value.length) return;
      this.chunks.push(value);
      this.length += value.length;
      this.wake();
    });
    socket.on("end", () => { this.ended = true; this.wake(); });
    socket.on("close", () => { this.ended = true; this.wake(); });
    socket.on("error", (error) => { this.error = error; this.wake(); });
  }

  wake() {
    for (const resolve of this.waiters) resolve();
    this.waiters.clear();
  }

  async waitForData(previousLength = this.length) {
    if (this.error) throw this.error;
    if (this.length > previousLength || this.ended) return;
    await new Promise((resolve, reject) => {
      let timer;
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      this.waiters.add(done);
      timer = setTimeout(() => {
        this.waiters.delete(done);
        reject(new Error("Socket read timed out."));
      }, this.timeoutMs);
    });
    if (this.error) throw this.error;
  }

  findCrlf() {
    let offset = 0;
    let previousWasCr = false;
    for (const chunk of this.chunks) {
      for (let index = 0; index < chunk.length; index += 1) {
        const byte = chunk[index];
        if (previousWasCr && byte === 10) return offset - 1;
        previousWasCr = byte === 13;
        offset += 1;
      }
    }
    return -1;
  }

  consume(length) {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.length) {
      throw new Error("Socket buffer consume length is invalid.");
    }
    if (length === 0) return Buffer.alloc(0);
    const output = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length) {
      const chunk = this.chunks[0];
      const needed = length - written;
      if (chunk.length <= needed) {
        chunk.copy(output, written);
        written += chunk.length;
        this.chunks.shift();
      } else {
        chunk.copy(output, written, 0, needed);
        this.chunks[0] = chunk.subarray(needed);
        written += needed;
      }
    }
    this.length -= length;
    return output;
  }

  startsWith(bytes) {
    const expected = Buffer.from(bytes);
    if (this.length < expected.length) return false;
    let matched = 0;
    for (const chunk of this.chunks) {
      const take = Math.min(chunk.length, expected.length - matched);
      if (!chunk.subarray(0, take).equals(expected.subarray(matched, matched + take))) return false;
      matched += take;
      if (matched === expected.length) return true;
    }
    return false;
  }

  discardPrefix(bytes) {
    const expected = Buffer.from(bytes);
    if (!this.startsWith(expected)) return false;
    this.consume(expected.length);
    return true;
  }

  async readLine() {
    while (true) {
      const index = this.findCrlf();
      if (index >= 0) {
        const line = this.consume(index).toString("utf8");
        this.consume(2);
        return line;
      }
      if (this.error) throw this.error;
      if (this.ended) throw new Error("Socket ended before a complete line was received.");
      const previousLength = this.length;
      await this.waitForData(previousLength);
    }
  }

  async readBytes(length) {
    while (this.length < length) {
      if (this.error) throw this.error;
      if (this.ended) throw new Error("Socket ended before the declared literal was received.");
      const previousLength = this.length;
      await this.waitForData(previousLength);
    }
    return this.consume(length);
  }
}

function createTlsSocket({ host, port, servername, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host,
      port,
      servername: servername || host,
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("TLS connection timed out."));
    }, timeoutMs);
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      socket.setTimeout(timeoutMs, () => socket.destroy(new Error("Socket operation timed out.")));
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

class ImapSession {
  constructor(socket, timeoutMs) {
    this.socket = socket;
    this.reader = new BufferedSocketReader(socket, timeoutMs);
    this.sequence = 0;
    this.stage = "connected";
  }

  async greeting() {
    this.stage = "greeting";
    const line = await this.reader.readLine();
    if (!/^\*\s+(OK|PREAUTH)\b/i.test(line)) throw new Error(`Unexpected IMAP greeting: ${line.slice(0, 200)}`);
    return line;
  }

  async command(command) {
    this.sequence += 1;
    const commandText = String(command || "").trim();
    const upper = commandText.toUpperCase();
    this.stage = upper.startsWith("UID SEARCH") ? "uid_search"
      : upper.startsWith("UID FETCH") ? "uid_fetch"
        : upper.startsWith("UID COPY") ? "uid_copy"
        : upper.startsWith("UID STORE") ? "uid_store"
        : upper.startsWith("LOGIN") ? "login"
          : upper.startsWith("LIST") ? "list"
          : upper.startsWith("EXAMINE") ? "examine"
            : upper.startsWith("SELECT") ? "select"
              : upper.startsWith("EXPUNGE") ? "expunge"
            : upper.startsWith("LOGOUT") ? "logout"
              : upper.split(/\s+/)[0].toLowerCase() || "command";
    const tag = `A${String(this.sequence).padStart(4, "0")}`;
    this.socket.write(`${tag} ${command}\r\n`);
    const lines = [];
    const literals = [];
    while (true) {
      const line = await this.reader.readLine();
      lines.push(line);
      const literalMatch = line.match(/\{(\d+)\}$/);
      if (literalMatch) {
        const length = Number(literalMatch[1]);
        if (!Number.isSafeInteger(length) || length < 0 || length > 50_000_000) throw new Error("Invalid IMAP literal length.");
        literals.push(await this.reader.readBytes(length));
        this.reader.discardPrefix("\r\n");
      }
      if (line.startsWith(`${tag} `)) {
        if (!new RegExp(`^${tag} OK\\b`, "i").test(line)) {
          throw new Error(`IMAP command failed: ${line.slice(0, 500)}`);
        }
        return { lines, literals };
      }
    }
  }

  close() {
    this.socket.end();
  }
}

async function readSmtpResponse(reader) {
  const lines = [];
  let code = 0;
  while (true) {
    const line = await reader.readLine();
    lines.push(line);
    const match = line.match(/^(\d{3})([ -])(.*)$/);
    if (!match) throw new Error(`Invalid SMTP response: ${line.slice(0, 200)}`);
    code = Number(match[1]);
    if (match[2] === " ") return { code, lines, message: lines.join("\n") };
  }
}

class SmtpResponseError extends Error {
  constructor(response, stage = 'smtp') {
    super(`SMTP command failed (${response.code}): ${response.message.slice(0, 500)}`);
    this.name = 'SmtpResponseError';
    this.smtpCode = Number(response.code) || 0;
    this.smtpStage = stage;
    this.response = response;
  }
}

async function smtpCommand(socket, reader, command, expectedCodes, stage = 'smtp') {
  if (command !== null) socket.write(`${command}\r\n`);
  const response = await readSmtpResponse(reader);
  if (!expectedCodes.includes(response.code)) throw new SmtpResponseError(response, stage);
  return response;
}

export class OneComMailClient {
  constructor(config) {
    this.config = config;
  }

  assertConfigured() {
    const required = [
      this.config.oneComEmailAccountKey,
      this.config.oneComEmailAddress,
      this.config.oneComEmailUsername,
      this.config.oneComEmailPassword,
      this.config.oneComImapHost,
      this.config.oneComSmtpHost,
    ];
    if (required.some((value) => !text(value))) {
      throw new CommsHubError(503, "onecom_email_unconfigured", "one.com email credentials or endpoints are not configured.", {
        failureClass: "permanent",
        publicMessage: "Email integration is not configured.",
      });
    }
  }

  async withImapSession(callback) {
    this.assertConfigured();
    const startedAt = Date.now();
    let socket;
    let session;
    let providerStage = "tls_connect";
    try {
      socket = await createTlsSocket({
        host: this.config.oneComImapHost,
        port: this.config.oneComImapPort,
        servername: this.config.oneComImapHost,
        timeoutMs: this.config.oneComEmailTimeoutMs,
      });
      session = new ImapSession(socket, this.config.oneComEmailTimeoutMs);
      providerStage = "greeting";
      await session.greeting();
      providerStage = "login";
      await session.command(`LOGIN ${quoteImap(this.config.oneComEmailUsername)} ${quoteImap(this.config.oneComEmailPassword)}`);
      providerStage = "mailbox_operation";
      const result = await callback(session);
      providerStage = "logout";
      await session.command("LOGOUT").catch(() => null);
      session.close();
      recordProviderOutcome({ routeKey: "comms-hub:email-imap", provider: "one.com-imap", ok: true, durationMs: Date.now() - startedAt, status: "success" });
      return result;
    } catch (cause) {
      socket?.destroy();
      recordProviderOutcome({ routeKey: "comms-hub:email-imap", provider: "one.com-imap", ok: false, durationMs: Date.now() - startedAt, status: session?.stage || providerStage || "failed" });
      const error = new CommsHubError(502, "onecom_imap_failed", "one.com IMAP operation failed.", {
        cause,
        retryable: true,
        failureClass: "temporary",
        publicMessage: "Email inbox is temporarily unavailable.",
      });
      error.providerStage = session?.stage || providerStage;
      throw error;
    }
  }

  async listMailboxes() {
    return this.withImapSession(async (session) => {
      // RFC 6154 special-use flags let the server identify Trash and Junk
      // without relying on provider-specific or localised mailbox names. Older
      // IMAP servers may reject RETURN (SPECIAL-USE), so retain a plain LIST
      // fallback and let the caller fail closed if the required flags are absent.
      let result;
      try {
        result = await session.command('LIST "" "*" RETURN (SPECIAL-USE)');
      } catch {
        result = await session.command('LIST "" "*"');
      }
      return result.lines.filter((line) => /^\* LIST\b/i.test(line)).map((line) => {
        const match = line.match(/^\* LIST \(([^)]*)\) (?:"([^"]*)"|NIL) (.+)$/i);
        if (!match) return null;
        let name = match[3].trim();
        if (name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        const flags = match[1].split(/\s+/).filter(Boolean);
        return { name, delimiter: match[2] || null, selectable: !flags.some((flag) => /\\Noselect/i.test(flag)), flags };
      }).filter(Boolean);
    });
  }

  async moveMessage({ mailbox = "INBOX", uid, destination }) {
    const messageUid = Number(uid);
    if (!Number.isSafeInteger(messageUid) || messageUid < 1) throw new CommsHubError(400, "email_uid_invalid", "Email UID is invalid.");
    if (!String(destination || "").trim()) throw new CommsHubError(400, "email_destination_missing", "Destination folder is required.");
    return this.withImapSession(async (session) => {
      await session.command(`SELECT ${quoteImap(mailbox)}`);
      await session.command(`UID COPY ${messageUid} ${quoteImap(destination)}`);
      await session.command(`UID STORE ${messageUid} +FLAGS.SILENT (\\Deleted)`);
      await session.command("EXPUNGE");
      return { uid: messageUid, mailbox, destination };
    });
  }

  async moveMessages({ mailbox = "INBOX", uids, destination }) {
    const requested = [...new Set((Array.isArray(uids) ? uids : [])
      .map(Number)
      .filter((uid) => Number.isSafeInteger(uid) && uid > 0))]
      .sort((left, right) => left - right);
    if (!requested.length || requested.length > 250) {
      throw new CommsHubError(400, "email_uids_invalid", "Email UIDs must contain between 1 and 250 valid values.");
    }
    const destinationName = String(destination || "").trim();
    if (!destinationName) throw new CommsHubError(400, "email_destination_missing", "Destination folder is required.");
    return this.withImapSession(async (session) => {
      await session.command(`SELECT ${quoteImap(mailbox)}`);
      const requestedSet = requested.join(",");
      const search = await session.command(`UID SEARCH UID ${requestedSet}`);
      const present = [...new Set(search.lines
        .filter((line) => /^\* SEARCH\b/i.test(line))
        .flatMap((line) => line.replace(/^\* SEARCH\s*/i, "").split(/\s+/))
        .map(Number)
        .filter((uid) => requested.includes(uid)))]
        .sort((left, right) => left - right);
      if (present.length) {
        const presentSet = present.join(",");
        // Deletion is attempted only after the server confirms the copy.
        await session.command(`UID COPY ${presentSet} ${quoteImap(destinationName)}`);
        await session.command(`UID STORE ${presentSet} +FLAGS.SILENT (\\Deleted)`);
        await session.command("EXPUNGE");
      }
      const found = new Set(present);
      return {
        mailbox,
        destination: destinationName,
        movedUids: present,
        missingUids: requested.filter((uid) => !found.has(uid)),
      };
    });
  }

  async deleteMessage({ mailbox = "INBOX", uid }) {
    const messageUid = Number(uid);
    if (!Number.isSafeInteger(messageUid) || messageUid < 1) throw new CommsHubError(400, "email_uid_invalid", "Email UID is invalid.");
    return this.withImapSession(async (session) => {
      await session.command(`SELECT ${quoteImap(mailbox)}`);
      await session.command(`UID STORE ${messageUid} +FLAGS.SILENT (\\Deleted)`);
      await session.command("EXPUNGE");
      return { uid: messageUid, mailbox };
    });
  }

  async deleteAllMessages({ mailbox }) {
    const mailboxName = String(mailbox || "").trim();
    if (!mailboxName) throw new CommsHubError(400, "email_mailbox_missing", "Email mailbox is required.");
    return this.withImapSession(async (session) => {
      await session.command(`SELECT ${quoteImap(mailboxName)}`);
      const search = await session.command("UID SEARCH ALL");
      const uids = search.lines
        .filter((line) => /^\* SEARCH\b/i.test(line))
        .flatMap((line) => line.replace(/^\* SEARCH\s*/i, "").split(/\s+/))
        .map(Number)
        .filter((value) => Number.isSafeInteger(value) && value > 0);

      // Keep commands bounded for large folders. A retry is safe: already
      // expunged UIDs simply no longer appear in the next SEARCH result.
      const batchSize = 250;
      for (let index = 0; index < uids.length; index += batchSize) {
        const uidSet = uids.slice(index, index + batchSize).join(",");
        await session.command(`UID STORE ${uidSet} +FLAGS.SILENT (\\Deleted)`);
      }
      if (uids.length) await session.command("EXPUNGE");
      return {
        mailbox: mailboxName,
        deletedCount: uids.length,
        batches: Math.ceil(uids.length / batchSize),
      };
    });
  }

  async getMailboxCursor({ mailbox = "INBOX" } = {}) {
    return this.withImapSession(async (session) => {
      const selected = await session.command(`EXAMINE ${quoteImap(mailbox)}`);
      const uidValidityLine = selected.lines.find((line) => /UIDVALIDITY/i.test(line)) || "";
      const uidValidity = Number(uidValidityLine.match(/UIDVALIDITY\s+(\d+)/i)?.[1] || 0) || null;

      // UIDNEXT is monotonic for a mailbox generation. Unlike "highest UID
      // currently returned by SEARCH", it does not move backwards when a mail
      // client/rule moves or expunges recent messages. That makes UIDNEXT - 1
      // the safe watermark for our no-historical-backfill boundary.
      const uidNextLine = selected.lines.find((line) => /UIDNEXT/i.test(line)) || "";
      const uidNext = Number(uidNextLine.match(/UIDNEXT\s+(\d+)/i)?.[1] || 0) || null;
      if (uidNext) return { mailbox, uidValidity, highestUid: Math.max(uidNext - 1, 0), uidNext, cursorSource: "uidnext" };

      // Standards-compliant servers normally advertise UIDNEXT. Keep a
      // conservative SEARCH fallback for providers that omit it.
      const search = await session.command("UID SEARCH ALL");
      const searchLine = search.lines.find((line) => /^\* SEARCH\b/i.test(line)) || "";
      const uids = searchLine.replace(/^\* SEARCH\s*/i, "").split(/\s+/).map(Number).filter((value) => Number.isInteger(value) && value > 0);
      return {
        mailbox,
        uidValidity,
        highestUid: uids.length ? Math.max(...uids) : 0,
        uidNext: null,
        cursorSource: "search_fallback",
      };
    });
  }

  async fetchMessages({ mailbox = "INBOX", afterUid = 0, limit = 25, includeRaw = false } = {}) {
    // Raw evidence is available only to the one-message-at-a-time poll path.
    const boundedLimit = includeRaw ? 1 : Math.min(Math.max(Number(limit) || 25, 1), 100);
    return this.withImapSession(async (session) => {
      const selected = await session.command(`EXAMINE ${quoteImap(mailbox)}`);
      const uidValidityLine = selected.lines.find((line) => /UIDVALIDITY/i.test(line)) || "";
      const uidValidity = Number(uidValidityLine.match(/UIDVALIDITY\s+(\d+)/i)?.[1] || 0) || null;
      const search = await session.command(`UID SEARCH UID ${Math.max(Number(afterUid) + 1, 1)}:*`);
      const searchLine = search.lines.find((line) => /^\* SEARCH\b/i.test(line)) || "";
      const uids = searchLine.replace(/^\* SEARCH\s*/i, "").split(/\s+/).map(Number).filter((value) => Number.isInteger(value) && value > afterUid).sort((a, b) => a - b).slice(0, boundedLimit);
      const messages = [];
      for (const uid of uids) {
        const fetched = await session.command(`UID FETCH ${uid} (UID BODY.PEEK[])`);
        const raw = fetched.literals[0];
        if (!raw) {
          if (!includeRaw) continue;
          // A UID can disappear between SEARCH and FETCH. Confirm explicit
          // absence in the same generation; a tagged OK alone proves nothing.
          const reopened = await session.command(`EXAMINE ${quoteImap(mailbox)}`);
          const sameGeneration = uidValidity && reopened.lines.some(line =>
            Number(line.match(/UIDVALIDITY\s+(\d+)/i)?.[1]) === uidValidity);
          const result = { mailbox, uidValidity, messages, highestUid: Number(afterUid) || 0 };
          if (sameGeneration) {
            const confirmation = await session.command(`UID SEARCH UID ${uid}`);
            const lines = confirmation.lines.filter(line => /^\* SEARCH\b/i.test(line));
            if (lines.length === 1 && /^\* SEARCH\s*$/i.test(lines[0])) {
              return { ...result, confirmedAbsentUid: uid };
            }
          }
          return { ...result, unavailableBodyUid: uid };
        }
        session.stage = "message_parse";
        let parsed;
        try {
          parsed = parseRawEmail(raw);
        } catch (error) {
          if (!includeRaw) throw error;
          messages.push({ uid, raw, parseFailed: true });
          continue;
        }
        messages.push({ uid, parsed, ...(includeRaw ? { raw } : {}) });
      }
      return { mailbox, uidValidity, messages, highestUid: uids.length ? Math.max(...uids) : Number(afterUid) || 0 };
    });
  }

  async sendMessage({ to, cc = [], subject, bodyText, bodyHtml = null, inReplyTo = "", references = [], attachments = [], messageId = "", requestDeliveryStatus = false }) {
    this.assertConfigured();
    const recipientList = [...new Set([...to, ...cc].map((value) => String(value || "").trim().toLowerCase()).filter(Boolean))];
    if (!recipientList.length) throw new CommsHubError(400, "email_recipients_missing", "At least one email recipient is required.");
    const built = buildRawEmail({
      from: this.config.oneComEmailAddress,
      to,
      cc,
      subject,
      bodyText,
      bodyHtml,
      inReplyTo,
      references,
      attachments,
      messageId,
    });
    const startedAt = Date.now();
    let socket;
    let providerStage = "tls_connect";
    let deliveryUncertain = false;
    try {
      socket = await createTlsSocket({
        host: this.config.oneComSmtpHost,
        port: this.config.oneComSmtpPort,
        servername: this.config.oneComSmtpHost,
        timeoutMs: this.config.oneComEmailTimeoutMs,
      });
      const reader = new BufferedSocketReader(socket, this.config.oneComEmailTimeoutMs);
      providerStage = "greeting";
      await smtpCommand(socket, reader, null, [220], providerStage);
      providerStage = "ehlo";
      const ehlo = await smtpCommand(socket, reader, `EHLO ${this.config.oneComSmtpEhloName}`, [250], providerStage);
      const dsn = deliveryStatusParameters(ehlo, requestDeliveryStatus);
      const authPayload = Buffer.from(`\0${this.config.oneComEmailUsername}\0${this.config.oneComEmailPassword}`, "utf8").toString("base64");
      providerStage = "auth";
      await smtpCommand(socket, reader, `AUTH PLAIN ${authPayload}`, [235], providerStage);
      providerStage = "mail_from";
      await smtpCommand(socket, reader, `MAIL FROM:<${this.config.oneComEmailAddress}>${dsn.mailFrom}`, [250], providerStage);
      providerStage = "rcpt_to";
      for (const recipient of recipientList) {
        await smtpCommand(socket, reader, `RCPT TO:<${recipient}>${dsn.rcptTo}`, [250, 251], providerStage);
      }
      providerStage = "data_command";
      await smtpCommand(socket, reader, "DATA", [354], providerStage);
      const dotStuffed = built.raw.replace(/(^|\r\n)\./g, "$1..");
      providerStage = "data_response";
      deliveryUncertain = true;
      socket.write(`${dotStuffed.replace(/\r?\n/g, "\r\n").replace(/\r\n$/, "")}\r\n.\r\n`);
      const dataResponse = await readSmtpResponse(reader);
      deliveryUncertain = false;
      if (dataResponse.code !== 250) throw new SmtpResponseError(dataResponse, providerStage);
      providerStage = "quit";
      await smtpCommand(socket, reader, "QUIT", [221], providerStage).catch(() => null);
      socket.end();
      recordProviderOutcome({ routeKey: "comms-hub:email-smtp", provider: "one.com-smtp", ok: true, durationMs: Date.now() - startedAt, status: "success" });
      return Object.freeze({
        provider: "one.com",
        messageId: built.messageId,
        acceptedRecipients: recipientList,
        response: dataResponse.message,
        dsnRequested: dsn.requested,
      });
    } catch (cause) {
      socket?.destroy();
      recordProviderOutcome({ routeKey: "comms-hub:email-smtp", provider: "one.com-smtp", ok: false, durationMs: Date.now() - startedAt, status: providerStage || "failed" });
      const smtpCode = cause instanceof SmtpResponseError ? cause.smtpCode : 0;
      const classification = classifySmtpSendFailure({ smtpCode, deliveryUncertain });
      const error = new CommsHubError(classification.statusCode, "onecom_smtp_failed", "one.com SMTP operation failed.", {
        cause,
        retryable: classification.retryable,
        failureClass: classification.failureClass,
        publicMessage: classification.publicMessage,
      });
      error.providerStage = providerStage;
      error.providerStatusCode = smtpCode || null;
      error.deliveryUncertain = deliveryUncertain;
      throw error;
    }
  }
}

export default OneComMailClient;
