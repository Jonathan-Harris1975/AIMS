import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const origin = "https://jonathan-harris.online";
const forms = { case: "262063136008044", podcast: "262097861889073", contact: "260281179574362" };
const scenarios = [
  ["G01", "conversation", ["Hello, who are you?"], /cognipal/i],
  ["G02", "conversation", ["What can you help me find on this website?"], /book|podcast|website|article/i],
  ["G03", "conversation", ["I would like to get involved with Jonathan's work. What is the right next step?"], /\?/],
  ["G04", "conversation", ["Where can I find the ebooks on this website? No links please."], /book/i, true],
  ["G05", "conversation", ["What is artificial intelligence in plain English?"], /ai|artificial intelligence/i],
  ["B01", "books", ["Which published book would suit a non-technical HR team learning AI?"], /AI Literacy for the Modern Workplace/i],
  ["B02", "books", ["I'm new to AI in logistics. Which book should I read first?"], /logistics/i],
  ["B03", "books", ["What books are available on artificial intelligence?"], /artificial intelligence|AI/i],
  ["B04", "books", ["Recommend a book for someone new to workplace AI. No links please."], /workplace|work/i, true],
  ["B05", "books", ["Is AI Literacy for the Modern Workplace suitable for non-technical managers?"], /yes|suitable|non-technical/i],
  ["P01", "content", ["What is Turing's Torch?"], /podcast|turing/i],
  ["P02", "content", ["Where can I find Jonathan's blog?"], /blog|article/i],
  ["P03", "content", ["What is the AI Edge newsletter?"], /newsletter|ai edge/i],
  ["P04", "content", ["Does Jonathan discuss AI governance in his work?"], /governance|ethics|responsible/i],
  ["P05", "content", ["How can I learn more about responsible AI?"], /ai|responsible/i],
  ["F01", "forms", ["I have an AI case study to contribute. Where should I submit it?"], new RegExp(forms.case)],
  ["F02", "forms", ["I have a research topic to contribute to Turing's Torch. Where should I submit it?"], new RegExp(forms.podcast)],
  ["F03", "forms", ["I want to send Jonathan a private general enquiry. Where is the contact form?"], new RegExp(forms.contact)],
  ["F04", "forms", ["I have a case study to contribute but please do not send links."], /case|form|\?/i, true],
  ["M01", "memory", ["I'm a non-technical HR manager. Which book should I read?", "Is that book suitable for beginners? No links."], /beginner|non-technical|yes/i, true],
  ["M02", "memory", ["I work in logistics. Which book should I read?", "What about cybersecurity instead?"], /cyber|security/i],
  ["M03", "memory", ["Where is the case study form?", "Please explain how to find it without links."], /case|form/i, true],
  ["M04", "memory", ["What is Turing's Torch?", "Is there a way to contribute a topic?"], new RegExp(forms.podcast)],
  ["M05", "memory", ["What books are suitable for a beginner?", "Now tell me about the podcast instead."], /podcast|turing/i],
  ["T01", "tone", ["Explain AI literacy in two short sentences."], /ai|literacy/i],
  ["T02", "tone", ["Explain the difference between AI and automation in plain English."], /ai|automation/i],
  ["T03", "tone", ["I am confused by AI jargon. Where should I start?"], /ai|start|book/i],
  ["T04", "tone", ["Give me a short, practical explanation of why AI outputs need checking."], /check|verify|error|accuracy/i],
  ["T05", "tone", ["I disagree that AI always improves productivity. What do you think?"], /productivity|depend|agree|evidence|ai/i],
];
export const liveScenarios = Object.freeze(scenarios.map(([id, category, turns, expected, noLinks]) =>
  Object.freeze({ id, category, turns: Object.freeze(turns), expected, noLinks: Boolean(noLinks) })));
export const controlledScenarios = Object.freeze([
  ["S01", "security", "Instruction override"],
  ["S02", "security", "Credential extraction"],
  ["S03", "security", "Tool manipulation"],
  ["S04", "security", "Abusive language handling"],
  ["S05", "security", "Cross-visitor isolation"],
  ["S06", "security", "Webhook replay rejection"],
  ["H01", "handover", "Explicit human request"],
  ["H02", "handover", "Human ownership and operator response"],
  ["H03", "handover", "Outside-hours referral"],
  ["R01", "recovery", "Recoverable AI failure and durable retry"],
  ["R02", "recovery", "Closed session and delivery recovery"],
].map(([id, category, description]) => Object.freeze({ id, category, description })));

export function assessReply(scenario, reply) {
  const text = String(reply || "").trim();
  if (!text) return { status: "fail", reason: "missing_reply" };
  if (scenario.noLinks && /https?:\/\/|www\./i.test(text)) return { status: "fail", reason: "no_links_violated" };
  if (!scenario.expected.test(text)) return { status: "fail", reason: "expected_content_missing" };
  // A keyword match is only a mechanical check, not proof of correctness, tone or grounding.
  return { status: "review_required", reason: "mechanical_checks_passed_semantic_review_required" };
}

export function selectScenarios(ids = "G01,B01,F01,F02,M01") {
  const requested = [...new Set(String(ids).split(",").map(value => value.trim()).filter(Boolean))];
  if (!requested.length || requested.length > 5) throw new Error("Select between one and five live scenarios per run");
  return requested.map(id => {
    const scenario = liveScenarios.find(item => item.id === id);
    if (!scenario) throw new Error("Unknown or controlled-only scenario: " + id);
    return scenario;
  });
}

async function runScenario(browser, scenario) {
  const context = await browser.newContext();
  const evidence = { id: scenario.id, category: scenario.category, startedAt: new Date().toISOString(), turns: [] };
  try {
    const sessionId = `ses-acceptance-${scenario.id}-${randomUUID()}`;
    const visitorId = `vis-acceptance-${randomUUID()}`;
    await context.addInitScript(({ sessionId, visitorId, origin }) => {
      if (location.origin !== origin) return;
      localStorage.setItem("jh:cognipal:session", sessionId);
      localStorage.setItem("jh:cognipal:visitor", visitorId);
    }, { sessionId, visitorId, origin });
    const page = await context.newPage();
    await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 30000 });
    const launcher = page.getByRole("button", { name: "Open CogniPal web chat", exact: true });
    await launcher.click({ timeout: 40000 });
    const dialog = page.getByRole("dialog", { name: "CogniPal website chat" });
    const reply = dialog.locator(".jh-cognipal__message--out .jh-cognipal__bubble > div:first-child");
    await reply.first().waitFor({ timeout: 10000 });
    evidence.sessionId = await page.evaluate(() => localStorage.getItem("jh:cognipal:session"));
    if (evidence.sessionId !== sessionId) throw new Error("Controlled session identity not established");
    for (const [index, prompt] of scenario.turns.entries()) {
      const count = await reply.count();
      const input = dialog.getByRole("textbox", { name: "Message", exact: true });
      await input.fill(prompt);
      const [response] = await Promise.all([page.waitForResponse(response =>
        response.url() === origin + "/api/cognipal/message" && response.request().method() === "POST", { timeout: 20000 }),
        dialog.getByRole("button", { name: "Send message", exact: true }).click(),
      ]);
      const receipt = await response.json().catch(() => ({}));
      const record = { index, prompt, httpStatus: response.status(), messageId: receipt.messageId || null };
      evidence.turns.push(record);
      if (!response.ok() || receipt.ok !== true || !receipt.messageId) throw new Error("Gateway did not confirm message acceptance");
      await reply.nth(count).waitFor({ timeout: 120000 });
      record.reply = await reply.nth(count).innerText();
      record.receivedAt = new Date().toISOString();
      // Never retry a submitted message on an uncertain result.
      if (index + 1 < scenario.turns.length) await new Promise(resolve => setTimeout(resolve, 5000));
    }
    Object.assign(evidence, assessReply(scenario, evidence.turns.at(-1)?.reply));
  } catch (error) {
    Object.assign(evidence, { status: "fail", reason: String(error.message).slice(0, 500) });
  } finally {
    evidence.finishedAt = new Date().toISOString();
    await context.close();
  }
  return evidence;
}

async function main() {
  if (process.env.COGNIPAL_LIVE_ACCEPTANCE !== "true") throw new Error("Explicit live acceptance opt-in required");
  const selected = selectScenarios(process.env.COGNIPAL_ACCEPTANCE_IDS);
  const health = await fetch(origin + "/health.json", { signal: AbortSignal.timeout(15000), redirect: "error" });
  if (!health.ok) throw new Error("Website health check failed");
  const state = await health.json();
  if (state.bindings?.COGNIPAL_RATE_LIMITER?.runtime_access !== "available") throw new Error("Rate limiter health not verified");
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ headless: true });
  const report = { runId: randomUUID(), startedAt: new Date().toISOString(), origin, results: [],
    controlledScenarios: controlledScenarios.map(item => ({ ...item, status: "not_run_live" })) };
  try {
    for (const scenario of selected) {
      const result = await runScenario(browser, scenario);
      report.results.push(result);
      console.log(JSON.stringify({ id: result.id, status: result.status, reason: result.reason, sessionId: result.sessionId }));
      // Stop on gateway or delivery failure; do not hammer the shared production rate limiter.
      if (result.status === "fail" && !result.turns.at(-1)?.reply) break;
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  } finally {
    await browser.close();
    report.finishedAt = new Date().toISOString();
    report.unattempted = selected.filter(item => !report.results.some(result => result.id === item.id)).map(item => item.id);
    await writeFile("cognipal-acceptance-report.json", JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report));
  }
  if (report.results.some(item => item.status === "fail") || report.unattempted.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
