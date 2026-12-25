// SPDX-License-Identifier: AGPL-3.0-or-later
// tgsync in the terminal: any folder as a vault, no Obsidian. `npm run cli` bundles it into dist/tgsync.mjs.
// Only words and questions here; setup steps are VaultSetup (../setup.ts), syncing is Vault (../vault.ts).
import { existsSync, readdirSync, watch } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { version } from "../../../package.json";
import { HomeError, mem, sandboxRoot } from "../node/home.ts";
import { Stopped, VaultHost } from "../node/host.ts";
import { takeLock } from "../node/lock.ts";
import { Pace } from "../node/pace.ts";
import { nodePlatform } from "../node/platform.ts";
import { CFG_FILE, SetupError, type Cfg } from "../node/setup.ts";
import { NotLoggedIn, type LoginPrompts } from "../node/telegram.ts";
import { INTERNAL_DIR, TMP_SUFFIX, normalize, setConfigDir } from "../paths.ts";
import { usePlatform } from "../platform.ts";
import { readInvite, type Role } from "../protocol.ts";
import { VaultSetup, firstRole, letInRoles, named, rolesFor, withCode, type Advanced, type Ask } from "../setup.ts";
import { TransportError } from "../transport.ts";
import { VaultError, newReport, type Report, type Vault } from "../vault.ts";

const say = (s = ""): void => { process.stdout.write(s + "\n"); };
const note = (s: string): void => { process.stderr.write(s + "\n"); };
const short = (p: string) => (p === homedir() || p.startsWith(homedir() + "/") ? "~" + p.slice(homedir().length) : p);
/** `cd` to a folder, to paste into a shell. */
const cd = (p: string) => "cd " + short(p).replace(/[^\p{L}\p{N}/~._-]/gu, "\\$&");
/** Names and paths come from other people: no control characters (they could move the cursor or fake a line). */
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "?");

// ------------------------------------------------------------------ questions
let lines: AsyncIterator<string> | null = null; // one reader, so piped answers are not lost between questions
async function ask(question: string): Promise<string> {
  process.stdout.write(`${question}: `);
  lines ??= createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]();
  const next = await lines.next();
  if (next.done) throw new SetupError(`No answer to "${question}".`);
  return next.value.trim();
}

/** Typed without being shown. */
async function hidden(question: string): Promise<string> {
  const tty = process.stdin.isTTY;
  if (!tty) return ask(question);
  process.stdout.write("(what you type next is not shown)\n");
  const { execFileSync } = await import("node:child_process");
  const stty = (a: string) => { try { execFileSync("stty", [a], { stdio: ["inherit", "ignore", "ignore"] }); } catch { note("(this terminal cannot hide it)"); } };
  const back = () => stty("echo");
  process.once("exit", back); // also after Ctrl+C
  stty("-echo");
  try { return await ask(question); } finally { process.off("exit", back); back(); say(); }
}

const LOGIN: LoginPrompts = {
  phone: () => ask("Your phone number, with country code (+49...)"),
  code: (where) => { say(where + "."); return ask("Login code"); },
  password: () => hidden("Your Telegram password (two-step verification)"),
};

// ------------------------------------------------------------------ the vault folder
/** Folders set up here say so: the Obsidian plugin's have their keys in Obsidian, and another key must not touch them. */
class Host extends VaultHost {
  override saveCfg(cfg: Cfg): Promise<void> { return super.saveCfg({ ...cfg, app: "terminal" }); }
}

type Opts = { [k: string]: string | boolean | undefined };
interface Folder { dir: string; host: Host; setup: VaultSetup }
const open: Host[] = []; // closed when the command ends

async function folderAt(dir: string, o: Opts): Promise<Folder> {
  const host = new Host(dir), cfg = await host.load();
  if (cfg && cfg.app !== "terminal") {
    throw new SetupError(`${short(dir)} is synced by the Obsidian plugin, and its keys are in Obsidian. Use another folder here: tgsync join INVITE FOLDER`);
  }
  open.push(host);
  return { dir, host, setup: new VaultSetup(dir, host, () => (o.profile as string | undefined) ?? "") };
}

/** The vault the command is about: -C FOLDER, else this folder or the nearest one above it. */
async function vaultFolder(o: Opts): Promise<Folder> {
  const from = resolve((o.folder as string | undefined) ?? ".");
  for (let d = from; ; d = dirname(d)) {
    if (existsSync(join(d, CFG_FILE))) return folderAt(d, o);
    if (o.folder || d === dirname(d)) break;
  }
  throw new SetupError(`${short(from)} is not a tgsync vault.\n  Start one here:   tgsync start\n  Join a friend's:  tgsync join INVITE FOLDER`);
}

/** A path as typed (from the current folder) -> its path in the vault. */
const inVault = (f: Folder, p: string) => normalize(relative(f.dir, resolve(p)).replaceAll("\\", "/"));

/** What login needs: --proxy, and the Telegram API key if none is saved (`have`: the invite brings one). */
async function advanced(s: VaultSetup, o: Opts, have = false): Promise<Advanced> {
  const adv = { apiId: process.env.TGSYNC_API_ID ?? "", apiHash: process.env.TGSYNC_API_HASH ?? "", proxy: (o.proxy as string | undefined) ?? "", account: "" };
  if (!have && s.needsApiKey() && !(adv.apiId && adv.apiHash)) {
    say("tgsync needs a Telegram API key (free): https://my.telegram.org, API development tools.");
    adv.apiId = await ask("api_id");
    adv.apiHash = await ask("api_hash");
  }
  return adv;
}

async function login(s: VaultSetup, o: Opts): Promise<void> {
  say(`Logged in as ${clean(await s.login(await advanced(s, o), LOGIN))}.`);
}

// ------------------------------------------------------------------ printing
const seen = new Set<string>(); // problems already told: `watch` says each once

function report(r: Report, dir: string): number {
  const out = [
    ...r.pushed_paths.map((p) => `up    ${p}${existsSync(join(dir, p)) ? "" : "  (deleted)"}`), ...r.written.map((p) => `down  ${p}`), ...r.deleted.map((p) => `gone  ${p}`),
    ...r.renamed.map(([a, b]) => `moved ${a} to ${b}`), ...r.conflicts.map(([a, b]) => `both  ${a}: changed by two people; the other version is ${b}`),
  ];
  for (const s of out) say(clean(s));
  const bad = [...r.skipped.map((s) => `Not synced: ${s}`), ...r.problems.map((s) => `Problem: ${s}`)].filter((s) => !seen.has(s));
  for (const s of bad) { seen.add(s); note(clean(s)); }
  return out.length;
}

const when = (ts: number) => { const d = new Date(ts * 1000); return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16).replace("T", " "); };
const asking = (r: Ask) => `${clean(named(r.name, r.code))} asks to join${r.fromMe ? " (from your own Telegram account)" : ""}. If they told you this code themselves:  tgsync accept ${r.code}`;

/** Runs `fn` with a report and prints what was done, also when it is cut off halfway. */
async function reported(f: Folder, fn: (v: Vault, r: Report) => Promise<unknown>): Promise<number> {
  const r = newReport();
  let n = 0;
  try { await f.host.use((v) => fn(v, r)); } finally { n = report(r, f.dir); }
  return n;
}

/** Upload, then download (as the plugin does). */
const syncOnce = (f: Folder) => reported(f, async (v, r) => {
  await v.pushChanges(undefined, r);
  await v.pullChanges(r);
  if (v.readOnly && !seen.has("viewer")) { seen.add("viewer"); note("You are a viewer here: your changes stay on this computer."); }
});

// ------------------------------------------------------------------ people
type Person = Awaited<ReturnType<VaultSetup["members"]>>["members"][number];

/** The one member called `who`: their name, code, or both as `tgsync members` shows them. */
function memberCalled(all: Person[], who: string): Person {
  const w = who.trim().toLowerCase();
  const hits = all.filter((m) => { const n = m.name.toLowerCase(); return n === w || n.endsWith(`(${w})`) || n.replace(/ \([^()]*\)$/, "") === w; });
  if (hits.length !== 1) throw new SetupError(`${hits.length ? "Several members are" : "No member is"} called ${who}. Use the code from: tgsync members`);
  return hits[0];
}

const isRole = (r: string): r is Role => ["owner", "admin", "editor", "viewer"].includes(r);
function roleFrom(text: string, can: Role[]): Role {
  if (!isRole(text) || !can.includes(text)) throw new SetupError(can.length ? `The role can be: ${can.join(", ")}.` : "Your role does not allow this.");
  return text;
}

// ------------------------------------------------------------------ commands
interface Command { usage: string; help: string; options?: ParseArgsConfig["options"]; max: number; run(a: string[], o: Opts): Promise<void> }
const PROXY = { proxy: { type: "string" } } as const;

/** Not let in yet, or in: said the same after `join` and when asked again. */
function joined(f: Folder, w: Awaited<ReturnType<VaultSetup["join"]>>): void {
  if (!w) { say(`Joined. The files are in ${short(f.dir)}\nNext:  ${cd(f.dir)} && tgsync watch`); return; }
  say(`Asked to join. Tell the person who invited you this code: ${w.code}`);
  say("Once they let you in, run:  tgsync join");
}

const COMMANDS: { [name: string]: Command } = {
  start: {
    usage: "[FOLDER]", help: "make a folder a new vault (a private Telegram group is made for it)", options: PROXY, max: 1,
    async run([dir = "."], o) {
      const f = await folderAt(resolve(dir), o);
      if (f.host.cfg()) throw new SetupError(`${short(f.dir)} is already a vault. Sync it:  tgsync sync`);
      if (f.setup.isWaiting()) throw new SetupError("This folder is waiting to join a vault:  tgsync join");
      await mkdir(f.dir, { recursive: true });
      if (!f.setup.loggedIn()) await login(f.setup, o);
      await f.setup.create();
      say(`${short(f.dir)} is a vault now. Nothing is uploaded yet.${f.dir === resolve(".") ? "" : `\nGo there:         ${cd(f.dir)}`}\nUpload:           tgsync sync\nInvite a friend:  tgsync invite`);
    },
  },
  join: {
    usage: "[INVITE [FOLDER]]", help: "join a vault; without INVITE: finish joining once you are let in", options: PROXY, max: 2,
    async run([invite, dir], o) {
      if (!invite) {
        const waiting = [...new Set(Object.values(mem().joins ?? {}).map((j) => j.folder))], here = resolve(".");
        const at = waiting.includes(here) ? here : waiting.length === 1 ? waiting[0] : null;
        if (!at) throw new SetupError(waiting.length ? `Several folders wait to join. Go to one of them first:\n${waiting.map((w) => "  " + cd(w)).join("\n")}` : "Paste the invite:  tgsync join INVITE FOLDER");
        const f = await folderAt(at, o);
        return joined(f, await f.setup.join());
      }
      if (!dir) { // as `git clone`: a new folder named after the vault. The name comes from the invite: only a plain one
        dir = readInvite(invite).name.replace(/[^\p{L}\p{N} _-]/gu, "").trim();
        if (!dir) throw new SetupError("Which folder?  tgsync join INVITE FOLDER");
        if (existsSync(dir) && readdirSync(dir).length) throw new SetupError(`The folder ${dir} is not empty. Name one:  tgsync join INVITE FOLDER`);
      }
      const f = await folderAt(resolve(dir), o);
      const [, inv] = f.setup.checkInvite(invite);
      await mkdir(f.dir, { recursive: true });
      joined(f, await f.setup.joinNew(invite, f.setup.loggedIn() ? await advanced(f.setup, o, true) : await advanced(f.setup, o, !!inv.api), LOGIN));
    },
  },
  status: {
    usage: "", help: "what changed, here and by others (moves nothing)", max: 0,
    async run(_a, o) {
      const f = await vaultFolder(o);
      const mark = (op: string) => (op === "put" || op === "mkdir" ? "+" : "-");
      const mine = (rows: [string, string][]) => { say(rows.length ? "Yours, not uploaded:" : "Nothing to upload."); for (const [op, p] of rows) say(clean(`  ${mark(op)} ${p}`)); };
      try {
        await f.host.use(async (v) => {
          await v.fetchChanges();
          const s = await v.status(), inc = await v.incoming();
          mine(s.pending);
          say(inc.length ? "Others', not downloaded:" : "Nothing new from others.");
          for (const x of inc) say(clean(`  ${mark(x.op)} ${x.path}  (${x.who}${x.also_local ? "; you changed it too" : ""})`));
          for (const x of s.skipped) note(clean(`Not synced: ${x}`));
          if (v.isAdmin) for (const r of await v.pendingRequests()) say(asking(withCode(v.role)(r)));
        });
      } catch (e) {
        if (!(e instanceof TransportError) || e instanceof NotLoggedIn) throw e;
        mine((await f.host.peek((v) => v.pendingChanges())).map((c) => [c.op, c.path]));
        throw e; // others' changes: not known
      }
    },
  },
  sync: { usage: "", help: "upload yours, then download others'", max: 0, async run(_a, o) { if (!await syncOnce(await vaultFolder(o))) say("Nothing new."); } },
  push: { usage: "", help: "only upload yours", max: 0, async run(_a, o) { if (!await reported(await vaultFolder(o), (v, r) => v.pushChanges(undefined, r))) say("Nothing to upload."); } },
  pull: { usage: "", help: "only download others'", max: 0, async run(_a, o) { if (!await reported(await vaultFolder(o), (v, r) => v.pullChanges(r))) say("Nothing new."); } },
  watch: { usage: "", help: "keep syncing until Ctrl+C", max: 0, async run(_a, o) { await watchFolder(await vaultFolder(o)); } },
  log: {
    usage: "[PATH] [-n 20]", help: "who changed what and when (as of the last sync)", options: { n: { type: "string", short: "n", default: "20" } }, max: 1,
    async run([path], o) {
      const f = await vaultFolder(o), n = Number(o.n);
      if (!Number.isInteger(n) || n < 1) throw new SetupError("-n takes a number, like: -n 50");
      const at = path === undefined || resolve(path) === f.dir ? undefined : inVault(f, path);
      const rows = await f.host.peek((v) => v.log(at, n));
      if (!rows.length) say("No changes known. After a sync they are listed here.");
      for (const r of rows) say(clean(`${when(r.ts)}  ${r.op.padEnd(8)} ${r.copy ? `${r.path} (other version: ${r.copy})` : r.path}  (${r.who})`));
    },
  },
  restore: {
    usage: "PATH [VERSION]", help: "bring back an older version of a file; without VERSION: list them", max: 2,
    async run([path, rev], o) {
      if (!path) throw new SetupError("Which file?  tgsync restore PATH");
      const f = await vaultFolder(o), at = inVault(f, path);
      if (rev) {
        await f.setup.restore(at, rev);
        say(clean(`${at} is back as of version ${rev}. Share it:  tgsync sync`));
        return;
      }
      const rows = await f.setup.versions(at);
      if (!rows.length) throw new SetupError(`No uploaded version of ${at}.`);
      for (const r of rows) say(clean(`${r.rev.padEnd(10)} ${when(r.ts)}  ${r.who}`));
      say(clean(`Bring one back:  tgsync restore '${path}' VERSION`));
    },
  },
  invite: {
    usage: "", help: "the link to send to someone you want in", max: 0,
    async run(_a, o) {
      const link = await (await vaultFolder(o)).setup.inviteLink();
      say(link);
      note("Send it only to them: it holds your Telegram API key. They open it, or run:  tgsync join 'LINK' FOLDER\nThey get a code and tell it to you. Then:  tgsync accept CODE");
    },
  },
  accept: {
    usage: "CODE [--role editor]", help: "let in the person who told you CODE", options: { role: { type: "string" } }, max: 1,
    async run([code], o) {
      if (!code) throw new SetupError("Which code?  tgsync accept CODE");
      const f = await vaultFolder(o), t = await f.setup.members();
      if (!t.admin) throw new SetupError("Only owners and admins can let people in.");
      const hits = t.waiting.filter((r) => r.code === code.trim().toLowerCase());
      if (hits.length !== 1) throw new SetupError(hits.length ? "Two people ask with this code, so one of them is not who they say. Let neither in." : `No one asks to join with the code ${code}.`);
      const role = o.role === undefined ? firstRole(hits[0]) : roleFrom(o.role as string, letInRoles(hits[0].myRole));
      await f.setup.accept(hits[0], role);
      say(`${clean(named(hits[0].name, hits[0].code))} is in, as ${role}. They run:  tgsync join`);
    },
  },
  members: {
    usage: "", help: "who is in, and who asks to join", max: 0,
    async run(_a, o) {
      const t = await (await vaultFolder(o)).setup.members();
      for (const m of t.members) say(`${m.role.padEnd(7)} ${clean(m.name)}${m.you ? "  you" : ""}`);
      for (const r of t.waiting) say(asking(r));
    },
  },
  role: {
    usage: "WHO ROLE", help: "make a member owner, admin, editor or viewer", max: 2,
    async run([who, role], o) {
      if (!who || !role) throw new SetupError("Like this:  tgsync role ab12-cd34 viewer");
      const f = await vaultFolder(o), t = await f.setup.members(), m = memberCalled(t.members, who);
      const to = roleFrom(role, rolesFor(t.members.find((x) => x.you)?.role ?? "editor", m));
      await f.setup.setRole(m.id, to);
      say(`${clean(m.name)} is now ${to}.`);
    },
  },
  remove: {
    usage: "WHO [--yes]", help: "take a member out (the vault gets a new key)", options: { yes: { type: "boolean" } }, max: 1,
    async run([who], o) {
      if (!who) throw new SetupError("Who?  tgsync remove ab12-cd34");
      const f = await vaultFolder(o), m = memberCalled((await f.setup.members()).members, who);
      if (m.you) throw new SetupError("That is you. Ask another owner to remove you.");
      if (!o.yes && !/^y(es)?$/i.test(await ask(`Remove ${clean(m.name)}? They keep what they have and read nothing new [y/N]`))) return say("Nothing changed.");
      await f.setup.remove(m.id);
      say(`${clean(m.name)} is out.`);
    },
  },
  login: {
    usage: "[--proxy socks5://HOST:PORT]", help: "log in to Telegram (start and join do it for you)", options: PROXY, max: 0,
    async run(_a, o) {
      if (sandboxRoot()) throw new SetupError("The sandbox (TGSYNC_SANDBOX) needs no login.");
      await login((await loginFolder(o)).setup, o);
    },
  },
  logout: {
    usage: "", help: "log this computer out of Telegram (files and keys stay)", max: 0,
    async run(_a, o) { say(await (await loginFolder(o)).setup.logout() ? "Logged out." : "Logged out here, but Telegram could not be told. End the session in Telegram: Settings, Devices."); },
  },
};

/** login and logout are about the account of this vault; outside a vault, about the usual one. */
const loginFolder = (o: Opts) => vaultFolder(o).catch((e) => { if (o.folder) throw e; return folderAt(resolve("."), o); });

// ------------------------------------------------------------------ watch
async function watchFolder(f: Folder): Promise<void> {
  let wake = () => {}, again = false, stopping = false, typing: NodeJS.Timeout | undefined, lastError = "";
  const kick = () => { again = true; wake(); };
  f.host.onNews(kick);
  const edited = (_: string, name: string | null) => {
    const parts = (name ?? "").split(/[\\/]/);
    if (parts[0].startsWith(INTERNAL_DIR) || parts.includes(".git") || name?.endsWith(TMP_SUFFIX)) return;
    clearTimeout(typing);
    typing = setTimeout(kick, 3000); // a file being saved, or many at once
  };
  let w: ReturnType<typeof watch> | null = null;
  const blind = (e: unknown) => { w?.close(); w = null; note(`Cannot watch for edits (${(e as Error).message}): looking every 30 s instead.`); };
  try { w = watch(f.dir, { recursive: true }, edited).on("error", blind); } catch (e) { blind(e); }
  const stop = () => {
    if (stopping) process.exit(130);
    stopping = true;
    note("\nStopping after this file. Ctrl+C again: now.");
    f.host.stop(true);
    wake();
  };
  process.on("SIGINT", stop).on("SIGTERM", stop);
  say(`Syncing ${short(f.dir)}. Ctrl+C stops.`);
  const told = new Set<string>(), pace = Pace.of(f.setup.profile());
  let first = true;
  try {
    while (!stopping) {
      again = false;
      // the folder was moved, deleted or unmounted: syncing would make it again
      if (!existsSync(join(f.dir, CFG_FILE))) throw new SetupError(`${short(f.dir)} is gone.`);
      try {
        await syncOnce(f);
        if (first) say("In sync.");
        await f.host.use(async (v) => {
          if (!v.isAdmin || !(first || v.asks)) return;
          for (const r of (await v.pendingRequests()).map(withCode(v.role))) if (!told.has(r.recipient)) { told.add(r.recipient); say(asking(r)); }
        });
        if (lastError) say("Working again.");
        first = false;
        lastError = "";
      } catch (e) {
        if (e instanceof Stopped) break;
        if (e instanceof VaultError || e instanceof NotLoggedIn || e instanceof HomeError) throw e; // trying again does not help
        const m = message(e);
        if (m !== lastError) note(`${m}\nTrying again by itself.`);
        lastError = m;
      }
      if (!again && !stopping) await new Promise<void>((ok) => { const t = setTimeout(ok, 30_000 * pace.now()); wake = () => { clearTimeout(t); ok(); }; });
    }
  } finally { clearTimeout(typing); w?.close(); }
}

// ------------------------------------------------------------------ entry
/** The shared code words some errors for the apps with a settings window. */
function message(e: unknown): string {
  if (e instanceof NotLoggedIn) return "Not logged in to Telegram (or logged out from another device). Run:  tgsync login";
  if (e instanceof HomeError && /are not in this vault's Keychain/.test(e.message)) return "This computer has no tgsync keys for this vault (~/.config/tgsync). Join again into a new folder with an invite.";
  return ((e as Error)?.message || String(e))
    .replace("(The proxy is set in tgsync's settings, Advanced.)", "(Another proxy:  tgsync login --proxy URL)")
    .replace("; log in again from tgsync's settings", ". Run:  tgsync login")
    .replace("Open an empty vault in Obsidian and join from there.", "Join into another folder.");
}

function help(): string {
  const rows = Object.entries(COMMANDS).map(([n, c]) => [`${n} ${c.usage}`.trim(), c.help]), w = Math.max(...rows.map((r) => r[0].length));
  return ["tgsync: sync a folder, end-to-end encrypted, through a private Telegram group", "",
    ...rows.map(([a, b]) => `  ${a.padEnd(w)}  ${b}`), "",
    "Everywhere:  -C FOLDER (the vault, if not this folder)   --profile NAME (another account)"].join("\n");
}

async function main(args: string[]): Promise<void> {
  let n = 0;
  while (["-C", "--folder", "--profile"].includes(args[n])) n += 2; // also before the command, as in git
  const name = args[n], rest = [...args.slice(0, n), ...args.slice(n + 1)];
  if (name === "--version") return say(version);
  if (!name || name === "help" || name === "--help" || name === "-h") return say(help());
  const c = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null;
  if (!c) throw new SetupError(`There is no command ${name}. See:  tgsync help`);
  const usage = `tgsync ${name} ${c.usage}`.trim();
  let p;
  try {
    p = parseArgs({ args: rest, allowPositionals: true, options: { ...c.options, folder: { type: "string", short: "C" }, profile: { type: "string" }, help: { type: "boolean", short: "h" } } });
  } catch (e) { throw new SetupError(`${(e as Error).message}\nLike this:  ${usage}`); }
  if (p.values.help) return say(`${usage}\n${c.help}`);
  if (p.positionals.length > c.max) throw new SetupError(`Too many words.\nLike this:  ${usage}`);
  await c.run(p.positionals, p.values as Opts);
}

setConfigDir(".obsidian"); // a vault shared with Obsidian: its window state stays out here too
usePlatform({ ...nodePlatform, lock: (dir) => takeLock(dir, 90_000, (pid) => note(`Waiting for another tgsync in this folder (process ${pid})...`)) });
let code = 0;
try { await main(process.argv.slice(2)); } catch (e) {
  note(message(e).split("\n").map(clean).join("\n"));
  if (process.env.TGSYNC_DEBUG) console.error(e);
  code = 1;
}
await Promise.race([Promise.all(open.map((h) => h.close())), new Promise((ok) => setTimeout(ok, 5000))]);
process.exit(code); // leftover connections must not keep it alive
