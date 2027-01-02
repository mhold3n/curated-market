// The adapter's side of T2's node protocol. docs/PROTOCOL.md says what each part is for.
import { connect, headers } from "@nats-io/transport-node";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const PROTOCOL = 1;
export const WIRE = 524_288; // the most one message may be, with its headers
export const PART = 368_640; // bytes of an answer in one part
const MOST_ANSWER = 16 * 1024 ** 2;
const AT_ONCE = 16;
const LONGEST_ID = 200;
const MOST_PAD = 2_000_000;
const EVENT = /^[a-z][a-z0-9_.-]{0,99}$/;
const EVENT_BYTES = 8192;
const KEPT = 30 * 24 * 3600; // seconds an outcome is kept
const MOST_HANDED = Number(process.env.T2_HANDED_GB ?? 4) * 1024 ** 3; // bytes in this node's volume
const HANDED = Number(process.env.T2_HANDED_SECONDS ?? 3600);
const STATE = process.env.T2_STATE ?? "/journal";
const OUT = process.env.T2_OUT ?? "/out";
const IN = process.env.T2_IN ?? "/in";
const NAME = /^[a-z][a-z0-9-]*$/;
const WAITS_FOR = ["clock", "authority", "lifecycle"];

export class Refusal extends Error {}
export class Uncertain extends Refusal {
  constructor(operation) { super("outcome uncertain"); this.operation = operation; }
}
export class NotDone extends Error {}
/** A value in an answer or a question that is handed over as a file. */
export class File { constructor(path, type) { this.path = path; this.type = type; } }

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// ---- messages ------------------------------------------------------------------------------------

export function build(who, subject, priority, body) {
  const run_id = body.run_id ?? who.run;
  const trace_id = createHash("md5").update(run_id ?? "").digest("hex");
  const message = {
    ...body, meaning: subject, priority, sender: who.name, node_id: who.name, boot: who.boot,
    cycle: who.cycle, update: who.update, expires_cycle: who.cycle + 3, run_id, trace_id,
  };
  return { data: Buffer.from(JSON.stringify(message)), trace: `00-${trace_id}-${randomBytes(8).toString("hex")}-01` };
}

export const size = (data, trace) => data.length + Buffer.byteLength(`NATS/1.0\r\ntraceparent: ${trace}\r\n\r\n`);

export function read(data) {
  const message = JSON.parse(Buffer.from(data).toString("utf8"));
  const whole = isObject(message) && ["run_id", "node_id", "trace_id"].every((key) => message[key]);
  if (!whole || typeof message.sender !== "string" || !Number.isInteger(message.cycle)) throw new Error("not a message");
  // An answer carries the same run, so it must be one that can be sent.
  if (typeof message.run_id !== "string" || message.run_id.length > LONGEST_ID || !message.run_id.isWellFormed()) throw new Error("its run is no run");
  return message;
}

export function split(answer) {
  if (!isObject(answer)) throw new TypeError("an answer is an object");
  const whole = Buffer.from(JSON.stringify(answer));
  if (whole.length > MOST_ANSWER) throw new Refusal("the answer is too large for messages; it must be a file");
  const parts = Math.ceil(whole.length / PART);
  const digest = sha256(whole);
  return Array.from({ length: parts }, (_, part) => (
    { part, parts, sha256: digest, data: whole.subarray(part * PART, (part + 1) * PART).toString("base64") }));
}

/** Puts one answer together again. Nothing incomplete or changed ever comes out. */
export class Parts {
  #have = new Map();
  #about;
  add({ part, parts, sha256: digest, data }) {
    if (!Number.isInteger(part) || !Number.isInteger(parts) || typeof digest !== "string") throw new Error("a part without its place");
    if (part < 0 || part >= parts || parts > MOST_ANSWER / PART + 1) throw new Error("a part outside its answer");
    const about = `${parts} ${digest}`;
    if (this.#about && this.#about !== about) throw new Error("a part of another answer");
    const bytes = typeof data === "string" ? Buffer.from(data, "base64") : null;
    if (bytes?.toString("base64") !== data) throw new Error("a part that is not base64");
    this.#about = about;
    this.#have.set(part, bytes);
    if (this.#have.size < parts) return undefined;
    const whole = Buffer.concat(Array.from({ length: parts }, (_, number) => this.#have.get(number)));
    if (sha256(whole) !== digest) throw new Error("the parts are not the answer that was sent");
    const answer = JSON.parse(whole.toString("utf8"));
    if (!isObject(answer)) throw new Error("an answer that is not an object");
    return answer;
  }
}

// ---- files -----------------------------------------------------------------------------------------

/** Copies an open file to `folder`, under its digest once it is whole. */
async function copy(from, folder, { most = Infinity, name = (digest) => digest, check = () => {} } = {}) {
  fs.mkdirSync(folder, { recursive: true });
  const partial = join(folder, `${randomBytes(8).toString("hex")}.partial`);
  const to = await open(partial, "wx");
  try {
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const piece of from.createReadStream({ start: 0, autoClose: false, highWaterMark: 1024 ** 2 })) {
      hash.update(piece);
      if ((bytes += piece.length) > most) break;
      await to.writeFile(piece);
    }
    await to.sync();
    const digest = hash.digest("hex");
    check(digest, bytes);
    const path = join(folder, name(digest));
    fs.renameSync(partial, path);
    return { digest, bytes, path };
  } finally {
    await to.close();
    fs.rmSync(partial, { force: true });
  }
}

const filesIn = (folder) => (fs.existsSync(folder) ? fs.readdirSync(folder).map((name) => join(folder, name)) : []);

/** Hands a file to one reader, and gives the reference to send. */
export async function give(path, reader, type, out = OUT) {
  if (!NAME.test(reader)) throw new Error("not a node's name");
  const from = await open(path);
  try {
    const held = filesIn(out).flatMap(filesIn).reduce((sum, file) => sum + fs.statSync(file).size, 0);
    if (held + (await from.stat()).size > MOST_HANDED) throw new Refusal("no room to hand over a file");
    const { digest, bytes } = await copy(from, join(out, reader)); // again, so its hour starts again
    return { file: { sha256: digest, bytes, type } };
  } finally {
    await from.close();
  }
}

/** A checked copy, in `into`, of a file that `giver` handed over. Remove it when you are done. */
export async function take(reference, giver, into, from = join(IN, giver)) {
  const { sha256: digest, bytes } = reference?.file ?? {};
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest) || digest.length !== 64 || !Number.isInteger(bytes)) throw new Refusal("not a reference to a file");
  let file;
  try {
    file = await open(join(from, digest), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (problem) {
    throw new Refusal(problem.code === "ENOENT" ? "the file is gone; hand it over again" : "not a plain file");
  }
  try {
    const wrong = () => { throw new Refusal("not the file that was promised"); };
    const about = await file.stat();
    if (!about.isFile() || about.size !== bytes) wrong();
    const check = (found, length) => found === digest && length === bytes || wrong();
    return (await copy(file, into, { most: bytes, name: () => `${randomBytes(8).toString("hex")}.taken`, check })).path;
  } finally {
    await file.close();
  }
}

function tidyHanded(now, starting = false) {
  for (const file of filesIn(OUT).flatMap(filesIn)) {
    const old = file.endsWith(".partial") ? starting : fs.statSync(file).mtimeMs / 1000 + HANDED < now;
    if (old) fs.rmSync(file, { force: true });
  }
}

// ---- what happens once --------------------------------------------------------------------------------

const ordered = (value) => Array.isArray(value) ? value.map(ordered)
  : isObject(value) ? Object.keys(value).sort().map((key) => [key, ordered(value[key])]).concat("object") : value;
/** What was asked, without who asked or when. */
export const same = (action, args) => sha256(JSON.stringify([action, ordered(args)]));

/** What this node was asked to do and did, so that nothing is done twice. Never leaves this file. */
export class Operations {
  constructor(state) {
    this.kept = join(state, "kept");
    this.db = new DatabaseSync(join(state, "operations.db"));
    this.db.exec(`PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS operations (operation TEXT PRIMARY KEY, action TEXT, digest TEXT, status TEXT,
        outcome TEXT, replaced_by TEXT DEFAULT '', provider TEXT, most REAL, at REAL, paid INTEGER);
      UPDATE operations SET status = 'uncertain' WHERE status = 'started' AND paid`);
  }
  find({ operation, action, args }) {
    const row = this.db.prepare("SELECT * FROM operations WHERE operation = ?").get(operation);
    if (!row) return undefined;
    if (row.action !== action || row.digest !== same(action, args)) throw new Refusal("this operation ID was used for something else");
    if (row.outcome === null) return { ...row };
    const [plain, files] = JSON.parse(row.outcome);
    for (const [key, [name, type]] of Object.entries(files)) plain[key] = new File(join(this.kept, name), type);
    return { ...row, outcome: plain };
  }
  begin(ask, { effect, provider = "", most = 0 }) {
    this.db.exec("BEGIN");
    if (ask.after) this.db.prepare("UPDATE operations SET replaced_by = ? WHERE operation = ?").run(ask.operation, ask.after);
    this.db.prepare("INSERT INTO operations (operation, action, digest, status, provider, most, at, paid) VALUES (?, ?, ?, 'started', ?, ?, ?, ?)")
      .run(ask.operation, ask.action, same(ask.action, ask.args), provider, most, Date.now() / 1000, effect === "paid" ? 1 : 0);
    this.db.exec("COMMIT");
  }
  /** The outcome as it is recorded, with its files copied. */
  async keep(outcome) {
    const [plain, files] = [{}, {}];
    for (const [key, value] of Object.entries(outcome)) {
      if (!(value instanceof File)) { plain[key] = value; continue; }
      const from = await open(value.path);
      try { files[key] = [(await copy(from, this.kept)).digest, value.type]; } finally { await from.close(); }
    }
    return JSON.stringify([plain, files]);
  }
  done(operation, kept) {
    this.db.prepare("UPDATE operations SET status = 'done', outcome = ?, at = ? WHERE operation = ?").run(kept, Date.now() / 1000, operation);
  }
  lost(operation) { this.db.prepare("UPDATE operations SET status = 'uncertain' WHERE operation = ?").run(operation); }
  drop(operation) {
    this.db.exec("BEGIN");
    this.db.prepare("UPDATE operations SET replaced_by = '' WHERE replaced_by = ?").run(operation);
    this.db.prepare("DELETE FROM operations WHERE operation = ? AND status = 'started'").run(operation);
    this.db.exec("COMMIT");
  }
  uncertain() {
    return this.db.prepare("SELECT operation, action, provider, most, at, digest FROM operations WHERE status = 'uncertain' AND replaced_by = '' ORDER BY at").all();
  }
  tidy(now) {
    this.db.prepare("UPDATE operations SET outcome = NULL WHERE status = 'done' AND at < ?").run(now - KEPT);
    const needed = new Set(this.db.prepare("SELECT outcome FROM operations WHERE outcome IS NOT NULL").all()
      .flatMap((row) => Object.values(JSON.parse(row.outcome)[1]).map(([name]) => name)));
    for (const file of filesIn(this.kept))
      // A new one may be waiting for its record.
      if (!needed.has(file.slice(this.kept.length + 1)) && fs.statSync(file).mtimeMs / 1000 + 3600 < now) fs.rmSync(file, { force: true });
  }
}

// ---- the node --------------------------------------------------------------------------------------------

export class Node {
  #nc; #up = false; #ticking = Promise.resolve(); #heard = 0; #errors = 0; #refused = {};
  #state = "transient"; #level = "active"; #halts = new Map(); #lifted = new Set(); #stops = new Set(WAITS_FOR);
  #haltedRuns = new Set(); #called = []; #estops = []; #outbox = []; #questions = new Map(); #answering = 0;
  #underWay = new Map(); #ledger;

  /** `answers` is the same as in the node's file: for each action `who`, `effect`, `recover` and so on. */
  constructor({ name, bus, answers = {}, report = () => ({}) }) {
    Object.assign(this, { name, bus, answers, report, boot: randomBytes(4).toString("hex"), cycle: 0, update: 0, step: 1, run_: process.env.T2_RUN_ID ?? "session-unset" });
  }

  // ---- what a node adds

  /** Answers one question: { id, sender, action, run, operation, args }. Throw Refusal only when nothing happened. */
  async serve(_ask) { throw new Refusal("nothing here answers that"); }
  /** What came of an operation that a crash cut off. Throws NotDone when it never happened. */
  async recover(_ask) { throw new Error("an action with recover = lookup needs this"); }

  // ---- asking

  /** Asks `target`, which is "<bus>.<name>", one question. Throws Refusal when it says no. */
  async ask(target, action, args = {}, { run = "", operation = "", timeout = 30_000, tried, after } = {}) {
    if (this.#level !== "active") throw new Refusal(`${this.name} is ${this.#level}, and may not ask`);
    const [bus, node] = target.split(".");
    const id = `${this.name}-${randomBytes(8).toString("hex")}`;
    const body = { id, action, operation, args: await this.#handOver(args, node), run_id: run || this.run_, ...(tried && { tried }), ...(after && { after }) };
    const entry = { asks: true, subject: `service.asked.${bus}.${node}.${this.name}`, body };
    const { data, trace } = this.#build(entry.subject, 4, body);
    if (size(data, trace) > WIRE - 20) throw new Refusal("the question is too large for a message; hand over a file");
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        this.#questions.set(id, { node, parts: new Parts(), resolve, reject });
        this.#outbox.push(entry);
        timer = setTimeout(() => reject(new Error(`no answer from ${target}`)), timeout);
      });
    } finally {
      clearTimeout(timer);
      this.#questions.delete(id);
      this.#outbox = this.#outbox.filter((one) => one !== entry);
    }
  }

  /** Writes what happened in the log of events, on the next cycle. It may be lost if NATS is away. */
  tell(event, about = {}, { run = "" } = {}) {
    if (!EVENT.test(event)) throw new Error("an event's name is small letters, digits, dots, - and _, at most 100");
    if (Buffer.byteLength(JSON.stringify(about)) > EVENT_BYTES) throw new Error(`what an event is about is at most ${EVENT_BYTES} bytes`);
    this.#outbox.push({ priority: 5, subject: `event.told.${this.name}`, body: { event, about, run_id: run || this.run_ } });
  }

  /** What was told since that number, oldest first and at most 50. Keep the last number you have dealt with. */
  async events(after = 0) {
    const found = [];
    while (found.length < 50) {
      const reply = await this.#nc.request("global.events", JSON.stringify({ seq: after + 1, next_by_subj: ">" }), { timeout: 2000 });
      if (reply.headers?.code === 404) break;
      const [, bus, node] = (reply.headers?.get("Nats-Subject") ?? "").split(".");
      if (!node) throw new Error("unexpected answer from the log of events");
      after = Number(reply.headers.get("Nats-Sequence"));
      try {
        const { event, about } = JSON.parse(reply.string());
        if (typeof event === "string" && about && typeof about === "object" && !Array.isArray(about)) found.push({ number: after, bus, node, event, about, at: reply.headers.get("Nats-Time-Stamp") });
      } catch { /* not an event */ }
    }
    return found;
  }

  async #handOver(said, reader) {
    const sent = {};
    for (const [key, value] of Object.entries(said)) sent[key] = value instanceof File ? await give(value.path, reader, value.type) : value;
    return sent;
  }

  #answerCame(message, sender) {
    const question = this.#questions.get(message.id);
    if (question?.node !== sender) return;
    if ("refused" in message) return question.reject(new Refusal(String(message.refused)));
    if ("uncertain" in message) return question.reject(new Uncertain(String(message.uncertain)));
    try {
      const whole = question.parts.add(message);
      if (whole) question.resolve(whole);
    } catch (problem) {
      console.log(`${this.name}: ignored a part from ${sender}: ${problem.message}`);
    }
  }

  // ---- answering

  async #questionCame(message, sender, bus) {
    const { id, action, operation = "", args = {}, tried = {}, after = "" } = message;
    if (typeof id !== "string" || !id || id.length > LONGEST_ID) { this.#refused[sender] = (this.#refused[sender] ?? 0) + 1; return; }
    let pieces;
    try {
      const texts = [action, operation, after].every((text) => typeof text === "string" && text.length <= LONGEST_ID);
      if (!texts || !isObject(args) || !isObject(tried)) throw new Refusal("malformed");
      const answer = await this.#consider({ id, sender, action, run: message.run_id, operation, args, tried, after });
      pieces = split(await this.#handOver(answer, sender));
    } catch (problem) {
      if (problem instanceof Uncertain) pieces = [{ uncertain: problem.operation }];
      else if (problem instanceof Refusal) pieces = [{ refused: problem.message.slice(0, 500) }];
      else {
        this.#errors += 1;
        console.log(`${this.name}: a question failed: ${problem?.constructor?.name}`); // its text could hold what was asked
        pieces = [{ refused: "failed" }];
      }
    }
    const subject = `service.answered.${bus}.${sender}.${this.name}`;
    for (const piece of pieces) this.#outbox.push({ subject, body: { id, ...piece, run_id: message.run_id } });
  }

  async #consider(ask) {
    const about = Object.hasOwn(this.answers, ask.action) ? this.answers[ask.action] : undefined;
    if (ask.action === "describe") {
      if (Object.values(this.answers).some(({ who }) => who.includes(ask.sender))) {
        const told = { name: this.name, protocol: PROTOCOL, actions: Object.keys(this.answers).sort() };
        const { pad = 0 } = ask.args;
        if (!Number.isInteger(pad) || pad < 0 || pad > MOST_PAD) throw new Refusal(`pad is a number up to ${MOST_PAD}`);
        return pad ? { ...told, pad: "x".repeat(pad) } : told;
      }
    } else if (about?.who.includes(ask.sender)) {
      if (this.#held) throw new Refusal("halted");
      if (this.#level === "off") throw new Refusal("off");
      if (this.#haltedRuns.has(ask.run)) throw new Refusal(`run ${ask.run} is halted`);
      if (this.#answering >= AT_ONCE) throw new Refusal("busy");
      this.#answering += 1;
      try {
        return await ((about.effect ?? "read") === "read" ? this.serve(ask) : this.#once(ask, about));
      } finally {
        this.#answering -= 1;
      }
    }
    throw new Refusal(`not listed for ${ask.action.slice(0, 50)}`);
  }

  async #once(ask, about) {
    if (!ask.operation) throw new Refusal("this needs an operation ID");
    const record = this.#ledger.find(ask);
    if (!this.#underWay.has(ask.operation)) {
      if (record?.status === "done") {
        if (record.outcome === null) throw new Refusal("done; its outcome is no longer kept");
        return record.outcome;
      }
      if (record?.status === "uncertain") throw new Uncertain(ask.operation);
      if (!record) {
        this.#mayBegin(ask, about);
        this.#ledger.begin(ask, about);
      }
      const work = this.#perform(ask, about, Boolean(record)).finally(() => this.#underWay.delete(ask.operation));
      this.#underWay.set(ask.operation, work);
    }
    return this.#underWay.get(ask.operation);
  }

  #mayBegin({ action, args, tried, after }, about) {
    if (about.effect !== "paid") {
      if (after) throw new Refusal("`after` is only for a paid action");
      return;
    }
    for (const free of about.instead_of) {
      const said = Object.hasOwn(tried, free) ? tried[free] : undefined;
      if (!["unavailable", "not good enough"].includes(said?.result) || !String(said?.why ?? "").trim()) throw new Refusal(`try ${free} first`);
    }
    const lost = this.#ledger.uncertain().find((one) => one.action === action && one.digest === same(action, args));
    if (lost && lost.operation !== after) throw new Refusal(`${lost.operation} is uncertain; a new attempt must name it in \`after\``);
    if (after && !lost) throw new Refusal("`after` names nothing that is uncertain");
  }

  async #perform(ask, about, again) {
    let kept;
    try {
      let outcome;
      if (again && about.recover === "lookup") {
        try { outcome = await this.recover(ask); } catch (problem) { if (!(problem instanceof NotDone)) throw problem; }
      }
      if (outcome === undefined) {
        this.#crashPoint("before", ask);
        outcome = await this.serve(ask);
        this.#crashPoint("after", ask);
      }
      kept = await this.#ledger.keep(outcome);
    } catch (problem) {
      if (problem instanceof Refusal) {
        if (!again) this.#ledger.drop(ask.operation); // an earlier try may have done it
        throw problem;
      }
      if (about.effect !== "paid") throw problem; // still "started": the next question looks into it
      this.#errors += 1;
      console.log(`${this.name}: a paid call was lost: ${problem?.constructor?.name}`);
      this.#ledger.lost(ask.operation);
      throw new Uncertain(ask.operation);
    }
    this.#ledger.done(ask.operation, kept);
    this.#crashPoint("recorded", ask);
    return this.#ledger.find(ask).outcome;
  }

  #crashPoint(point, { operation }) {
    if (!process.env.T2_CONFORM || !operation.startsWith(`crash-${point}-`)) return;
    const done = join(STATE, `crashed-${sha256(operation)}`);
    if (fs.existsSync(done)) return;
    fs.writeFileSync(done, "");
    process.exit(1);
  }

  // ---- sending

  #build(subject, priority, body) {
    return build({ name: this.name, boot: this.boot, cycle: this.cycle, update: this.update, run: this.run_ }, subject, priority, body);
  }

  #send(subject, priority, body) {
    if (!this.#up || this.#level === "off") return; // the client would keep it, and send it late
    this.update += 1;
    const { data, trace } = this.#build(subject, priority, body);
    const head = headers();
    head.set("traceparent", trace);
    this.#nc.publish(subject, data, { headers: head });
  }

  get #held() { return this.#halts.size > 0 || this.#stops.size > 0; }

  /** True while a question of this node would only wait: it is halted, or T2 is away. */
  get held() { return this.#held; }

  /** False when Authority has made it passive or off: it may ask nobody, and starts no work. */
  get active() { return this.#level === "active"; }

  #post() {
    if (this.#stops.has("clock")) return;
    const waiting = this.#outbox.filter((one) => one.asks && this.#held);
    const going = this.#outbox.filter((one) => !waiting.includes(one));
    this.#outbox = waiting;
    for (const { subject, body, priority = 4 } of going) this.#send(subject, priority, body);
  }

  #publishState() {
    this.#send(`node.state.${this.bus}.${this.name}`, 5, {
      state: this.#state, mode: "transient", halts: [...this.#halts.values()], errors: this.#errors, refused: this.#refused,
      estops: this.#estops, protocol: PROTOCOL,
      uncertain: this.#ledger.uncertain().slice(-20).map(({ digest: _, ...one }) => one),
      turned_away: [], waiting_on: {}, looped: [], parent: null, expected_finish: null, report: this.report(),
    });
  }

  // ---- the cycle

  async #peek(node) {
    if (!this.#up) return undefined;
    try {
      const reply = await this.#nc.request(`global.state.control.${node}`, "", { timeout: 2000 });
      return reply.headers?.code === 404 ? undefined : JSON.parse(reply.string());
    } catch {
      return undefined; // out of reach is the same as unknown
    }
  }

  #tick() {
    this.#ticking = this.#ticking.then(async () => {
      const [authority, lifecycle] = await Promise.all([this.#peek("authority"), this.#peek("lifecycle")]);
      for (const [name, seen] of Object.entries({ authority, lifecycle })) seen ? this.#stops.delete(name) : this.#stops.add(name);
      if (authority) this.#obey(authority.report);
      if (lifecycle) this.#checkEstop(lifecycle.report);
      if (this.#state === "halted") { if (!this.#held) this.#state = "reintegrate"; } else if (this.#held) this.#state = "halted";
      else this.#state = "transient";
      this.#post();
      this.#publishState();
      const now = Date.now() / 1000;
      if (this.cycle % 10 === 0) tidyHanded(now);
      if (this.cycle % 600 === 0) this.#ledger.tidy(now);
    }).catch((problem) => { // a node that only looks alive is worse than one that starts again
      console.log(`${this.name}: crashed: ${problem.stack}`);
      process.exit(1);
    });
    return this.#ticking;
  }

  #obey({ halts = {}, lifted = [], levels = {}, estops = [] }) {
    for (const id of lifted) this.#lift(id);
    for (const [id, { caller, level, targets }] of Object.entries(halts)) if (targets.includes(this.name)) this.#halt({ id, caller, level });
    this.#haltedRuns = new Set(Object.values(halts).map(({ run }) => run).filter(Boolean));
    this.#level = levels[this.name] ?? "active";
    this.#called = estops;
  }

  #halt(halt) { if (!this.#lifted.has(halt.id)) this.#halts.set(halt.id, halt); }
  #lift(id) {
    this.#halts.delete(id);
    this.#lifted.add(id);
    if (this.#lifted.size > 10_000) this.#lifted.delete(this.#lifted.values().next().value);
  }

  // ---- e-stop

  #write(file, text) {
    const path = join(STATE, file);
    const handle = fs.openSync(`${path}.new`, "w");
    fs.writeSync(handle, text);
    fs.fsyncSync(handle);
    fs.closeSync(handle);
    fs.renameSync(`${path}.new`, path);
  }

  #eStop(id) {
    if (this.#estops.includes(id)) return;
    this.#write("estop", JSON.stringify([...this.#estops, id]));
    console.log(`${this.name}: e-stop ${id}`);
    process.exit(1);
  }

  #checkEstop({ cleared = [], restarts = {} }) {
    for (const id of this.#called) if (!cleared.includes(id)) this.#eStop(id);
    if (this.#estops.length && this.#estops.every((id) => cleared.includes(id))) {
      fs.rmSync(join(STATE, "estop"));
      this.#estops = [];
      this.#stops.delete("estop");
    }
    const [told, path] = [restarts[this.name], join(STATE, "restart")];
    if (told && (!fs.existsSync(path) || fs.readFileSync(path, "utf8") !== told)) {
      this.#write("restart", told);
      process.exit(1);
    }
  }

  // ---- running

  #receive(problem, raw) {
    // What the global space sends to a reply subject that somebody chose proves nothing.
    if (problem || raw.headers?.has("Nats-Stream") || raw.headers?.code) return;
    const words = raw.subject.split(".");
    const crossed = words[0] === "from" ? words.splice(0, 2)[1] : this.bus;
    const [subject, sender] = [words.join("."), words.at(-1)];
    let message;
    try {
      message = read(raw.data);
    } catch {
      this.#refused[sender] = (this.#refused[sender] ?? 0) + 1;
      return;
    }
    if (subject === "clock.cycle") {
      Object.assign(this, { cycle: message.cycle, step: message.step });
      this.#heard = performance.now();
      this.#stops.delete("clock");
      this.#tick();
    } else if (subject === "estop.called") this.#eStop(message.id);
    else if (subject.startsWith("halt.")) {
      if (words[1] === "called") this.#halt({ id: message.id, caller: message.sender, level: message.level });
      else this.#lift(message.id);
      this.#publishState();
    } else if (subject.startsWith("service.asked.")) this.#questionCame(message, sender, crossed);
    else if (subject.startsWith("service.answered.")) this.#answerCame(message, sender);
  }

  async run() {
    fs.mkdirSync(STATE, { recursive: true });
    this.#write("pid", `${process.pid} ${this.boot}`); // for the leash
    if (fs.existsSync(join(STATE, "estop"))) {
      this.#estops = JSON.parse(fs.readFileSync(join(STATE, "estop"), "utf8"));
      this.#stops.add("estop");
    }
    tidyHanded(Date.now() / 1000, true);
    this.#ledger = new Operations(STATE);
    const password = process.env[`T2_PW_${this.name.toUpperCase().replaceAll("-", "_")}`];
    this.#nc = await connect({
      servers: process.env.T2_HUB ?? "nats://nats:4222", user: this.name, pass: password, name: this.name,
      inboxPrefix: `_INBOX_${this.name}`, maxReconnectAttempts: -1, waitOnFirstConnect: true,
    });
    this.#up = true;
    const me = `${this.bus}.${this.name}`;
    const control = ["clock.cycle", "estop.called", `halt.called.${me}`, `halt.lifted.${me}`].map((one) => `from.control.${one}`);
    const service = ["asked", "answered"].flatMap((kind) => [`from.*.service.${kind}.${me}.*`, `service.${kind}.${me}.*`]);
    for (const subject of [...control, ...service]) this.#nc.subscribe(subject, { callback: (problem, raw) => this.#receive(problem, raw) });
    this.#watch();
    for await (const { type, error } of this.#nc.status()) {
      if (type === "disconnect") this.#up = false;
      if (type === "reconnect") this.#up = true;
      if (type === "error") console.log(`${this.name}: ${error?.message}`);
    }
  }

  async #watch() {
    this.#heard = performance.now();
    for (let ticked = 0; ; await sleep(200)) {
      const now = performance.now();
      if (now - this.#heard > this.step * 1000 + 500 && now - ticked >= 1000) {
        ticked = now;
        this.#stops.add("clock");
        this.#tick();
      }
    }
  }
}
