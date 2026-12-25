// SPDX-License-Identifier: AGPL-3.0-or-later
// The terminal app (dist/tgsync.mjs, built by `npm test`), two people on a sandbox group.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

const BIN = resolve("dist/tgsync.mjs");
const tmps: string[] = [];
after(() => { for (const t of tmps) rmSync(t, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

function world() {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "tgsync-cli-")));
  tmps.push(tmp);
  const env = (who: string) => { const e: NodeJS.ProcessEnv = { ...process.env, TGSYNC_SANDBOX: join(tmp, "sb"), TGSYNC_PROFILE: who }; delete e.TGSYNC_HOME; return e; };
  const run = (who: string, cwd: string, ...args: string[]) => {
    const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: env(who), encoding: "utf8", input: "" });
    return { rc: r.status, out: r.stdout, err: r.stderr };
  };
  const ok = (who: string, cwd: string, ...args: string[]) => {
    const r = run(who, cwd, ...args);
    assert.equal(r.rc, 0, `tgsync ${args.join(" ")}: ${r.err}${r.out}`);
    return r.out;
  };
  const no = (why: RegExp, who: string, cwd: string, ...args: string[]) => {
    const r = run(who, cwd, ...args);
    assert.equal(r.rc, 1, `tgsync ${args.join(" ")} should fail: ${r.out}`);
    assert.match(r.err, why);
  };
  return { tmp, env, ok, no };
}
type World = ReturnType<typeof world>;

/** Alice's vault with one note, and Bob let in. */
function two(w: World): { A: string; B: string } {
  const A = join(w.tmp, "alice notes"), B = join(w.tmp, "bob");
  mkdirSync(A);
  writeFileSync(join(A, "n.md"), "one\n");
  assert.ok(w.ok("alice", w.tmp, "start", A).includes("alice\\ notes\n"), "the cd line can be pasted");
  assert.match(w.ok("alice", A, "status"), /Yours, not uploaded:[^]*\+ n\.md/);
  assert.match(w.ok("alice", A, "sync"), /up {4}n\.md/);
  const link = w.ok("alice", A, "invite").trim();
  const code = /this code: (\S+)/.exec(w.ok("bob", w.tmp, "join", link, B))![1];
  assert.match(w.ok("bob", w.tmp, "join"), /Asked to join/, "not let in yet");
  assert.match(w.ok("alice", A, "status"), new RegExp(`tgsync accept ${code}`));
  w.no(/No one asks to join/, "alice", A, "accept", "0000-0000");
  w.no(/The role can be/, "alice", A, "accept", code, "--role", "king");
  assert.match(w.ok("alice", A, "accept", code), /is in, as editor/);
  assert.match(w.ok("bob", w.tmp, "join"), /Joined/);
  assert.equal(readFileSync(join(B, "n.md"), "utf8"), "one\n");
  return { A, B };
}

test("start, join, sync both ways, history, roles, remove", () => {
  const w = world(), { A, B } = two(w);
  w.no(/already a vault/, "alice", A, "start");
  assert.match(w.ok("alice", w.tmp, "-C", A, "status"), /Nothing to upload/, "-C before the command");
  // from a folder inside the vault, with paths from there
  mkdirSync(join(B, "sub"));
  writeFileSync(join(B, "sub", "b.md"), "bob\n");
  writeFileSync(join(B, "n.md"), "two\n");
  assert.match(w.ok("bob", join(B, "sub"), "push"), /sub\/b\.md/);
  assert.match(w.ok("alice", A, "status"), /Others', not downloaded:[^]*\+ n\.md {2}\(bob\)/);
  assert.equal(readFileSync(join(A, "n.md"), "utf8"), "one\n", "status moves nothing");
  assert.match(w.ok("alice", A, "pull"), /down {2}n\.md/);
  assert.equal(readFileSync(join(A, "n.md"), "utf8"), "two\n");
  assert.match(w.ok("bob", join(B, "sub"), "log", "b.md"), /sub\/b\.md {2}\(bob\)/);
  assert.doesNotMatch(w.ok("bob", join(B, "sub"), "log", "b.md"), /n\.md/);

  const versions = w.ok("alice", A, "restore", "n.md").split("\n").filter((l) => /^\d+\.\d+/.test(l));
  assert.equal(versions.length, 2);
  w.ok("alice", A, "restore", "n.md", versions[1].split(" ")[0]);
  assert.equal(readFileSync(join(A, "n.md"), "utf8"), "one\n");
  w.no(/./, "alice", A, "restore", "../outside.md");

  writeFileSync(join(A, "old.md"), "x\n");
  assert.match(w.ok("alice", A, "sync"), /up {4}old\.md$/m);
  rmSync(join(A, "old.md"));
  assert.match(w.ok("alice", A, "sync"), /up {4}old\.md {2}\(deleted\)$/m);

  assert.match(w.ok("alice", A, "role", "bob", "viewer"), /now viewer/);
  writeFileSync(join(B, "secret.md"), "mine\n");
  w.ok("bob", B, "sync");
  w.ok("alice", A, "sync");
  assert.ok(!existsSync(join(A, "secret.md")), "a viewer's file stays home");
  w.no(/does not allow/, "bob", B, "role", "alice", "viewer");
  w.no(/No answer/, "alice", A, "remove", "bob"); // no answer is not a yes
});

test("remove asks first; --yes does it, and the removed one is told", () => {
  const w = world(), { A, B } = two(w);
  assert.match(w.ok("alice", A, "members"), /owner +alice[^]*editor +bob/);
  assert.match(w.ok("alice", A, "remove", "bob", "--yes"), /is out/);
  w.no(/removed/, "bob", B, "sync");
});

test("refusals: not a vault, unknown words, a folder the Obsidian plugin syncs", () => {
  const w = world(), P = join(w.tmp, "plugin");
  w.no(/not a tgsync vault/, "alice", w.tmp, "status");
  w.no(/no command toString/, "alice", w.tmp, "toString");
  w.no(/Like this: +tgsync sync/, "alice", w.tmp, "sync", "--wat");
  w.no(/Paste the invite/, "alice", w.tmp, "join");
  mkdirSync(join(P, ".tgsync"), { recursive: true });
  writeFileSync(join(P, ".tgsync", "config.json"), JSON.stringify({ chat: "x", profile: "default" }));
  for (const c of ["status", "sync", "start"]) w.no(/synced by the Obsidian plugin/, "alice", P, c);
});

test("watch: uploads an edit, downloads others', stops on Ctrl+C, never remakes a folder that is gone", async () => {
  const w = world(), { A, B } = two(w);
  let out = "";
  const start = () => { const p = spawn(process.execPath, [BIN, "watch"], { cwd: A, env: w.env("alice") }); p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d)); return p; };
  const until = async (what: string, f: () => boolean) => { for (const t = Date.now(); !f(); await new Promise((r) => setTimeout(r, 100))) if (Date.now() - t > 20_000) throw new Error(`waited for ${what}; it said: ${out}`); };
  let p = start();
  try {
    await until("the first sync", () => out.includes("In sync."));
    writeFileSync(join(A, "live.md"), "typed\n");
    await until("the upload", () => /up {4}live\.md/.test(out));
    w.ok("bob", B, "sync");
    assert.equal(readFileSync(join(B, "live.md"), "utf8"), "typed\n");
    if (process.platform !== "win32") { // Windows has no Ctrl+C to send
      const ended = new Promise((r) => p.on("exit", r));
      p.kill("SIGINT");
      assert.equal(await ended, 0, out);
      assert.ok(!existsSync(join(A, ".tgsync", "lock")), "the folder is free again");
      out = "";
      p = start();
      await until("the second start", () => out.includes("In sync."));
      const gone = new Promise((r) => p.on("exit", r));
      renameSync(A, A + " moved");
      writeFileSync(join(A + " moved", "x.md"), "x"); // wakes it: the watch follows the folder
      assert.equal(await gone, 1, out);
      assert.match(out, /is gone/);
      assert.ok(!existsSync(A));
    }
  } finally { p.kill("SIGKILL"); }
});
