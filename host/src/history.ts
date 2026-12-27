// SPDX-License-Identifier: AGPL-3.0-or-later
// The history of a vault: who changed what, older versions, and putting things back. `Vault` (vault.ts) is built on
// this and does the syncing: what is needed from there is declared abstract here.
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import type { Files } from "./files.ts";
import type { Member } from "./protocol.ts";
import type { w } from "./core.ts";
import type { Transport } from "./transport.ts";
import { VaultError, enc, hexOf, isTextPath, parentOf, parse, type Blob, type Change, type LocalState, type LogRow, type Synced, type Tree } from "./state.ts";

export abstract class History {
  abstract members: Member[];
  abstract files: Files;
  abstract transport: Transport;
  abstract engine: w.Engine;
  abstract state: LocalState;
  abstract pendingChanges(): Promise<Change[]>;
  abstract hashFile(path: string): Promise<string>;
  protected abstract exclusive<T>(fn: () => Promise<T>): Promise<T>;
  protected abstract checkMember(): void;
  abstract ignores(path: string): boolean;
  protected abstract saveEngine(): Promise<void>;
  protected abstract payloadOf(msgId: number): Promise<Uint8Array>;
  protected abstract writeFile(path: string, sha: string, mtimeS: number, text: string | null, blob: Blob): Promise<void>;
  protected abstract pruneEmpty(dir: string, tree: { [p: string]: { sha: string } }): Promise<void>;

  /** The note (its doc id, kept over a rename) that log entry `r` uploaded; undefined: not a note. */
  protected docOf(r: LogRow): string | undefined { return this.state.d.versions[`${r[0]}.${r[1]}`]?.[0]; }

  /** The note at `path` now, or the last one there. */
  private docAt(path: string): string | null | undefined {
    const n = parse<Tree>(this.engine.tree())[path];
    if (n) return n.doc;
    const r = this.state.d.log.filter((x) => x[5] === path && x[4] === "put").sort((a, b) => b[0] - a[0] || b[1] - a[1])[0];
    return r && this.docOf(r);
  }

  /** Who changed what, newest first (local copy of the log; works offline). `path`: a folder, or a file (a note: under its
   *  earlier names too); `now`: the name the note has now, if another. `skip`: leave out these ops;
   *  `by`: only this member's (id). Both before `limit`. `gap` (seconds; 0: no): uploads of one file by one member, each
   *  within `gap` of the one before and nothing else done to the file between, are one entry: the newest, with the oldest's `first`. */
  async log(path?: string, limit = 50, skip: string[] = [], by = "", gap = 0) {
    const names = this.memberNames();
    const first = new Map<LogRow, LogRow>(), inner = new Set<LogRow>(), last = new Map<string, LogRow>();
    if (gap) for (const r of [...this.state.d.log].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
      const p = last.get(r[5]);
      if (p && p[4] === "put" && r[4] === "put" && p[3] === r[3] && r[2] - p[2] <= gap) { first.set(r, first.get(p) ?? p); inner.add(p); }
      last.set(r[5], r);
    }
    let rows = this.state.d.log.filter((r) => !inner.has(r) && !skip.includes(r[4]) && (!by || r[3] === by));
    if (path) {
      const dir = path.replace(/\/+$/, "") + "/";
      const doc = this.docAt(path);
      rows = rows.filter((r) => r[5] === path || r[6] === path || r[5].startsWith(dir) || (doc && this.docOf(r) === doc));
    }
    const at = new Map(Object.entries(parse<Tree>(this.engine.tree())).flatMap(([p, n]) => (n.doc ? [[n.doc, p] as const] : [])));
    return [...rows].sort((a, b) => b[0] - a[0] || b[1] - a[1]).slice(0, limit)
      .map((r) => {
        const [msg, i, ts, a, op, p, other] = r, f = first.get(r) ?? r, now = at.get(this.docOf(r) ?? "");
        return { rev: `${msg}.${i}`, first: `${f[0]}.${f[1]}`, ts, who: names.get(a) ?? a.slice(0, 8), by: a, op, path: p, copy: other, ...(now && now !== p ? { now } : {}) };
      });
  }

  /** Files deleted and not back since, newest first, each with its last uploaded version
   *  (`rev`, for restoreVersion()) and the log entry of the delete (`del`, see log()). Not the old names of renamed files. `prefix` (a folder or file) and `by` (a member id): only those, before `limit`. */
  async deleted(limit = 200, prefix = "", by = "") {
    const dir = prefix.replace(/\/+$/, ""), under = (p: string) => !dir || p === dir || p.startsWith(dir + "/");
    const names = this.memberNames();
    const tree = parse<Tree>(this.engine.tree());
    const del = new Map<string, LogRow>(), put = new Map<string, LogRow>(), at = new Map<string, string>(), moved = new Set(this.state.d.moved); // at: a note's doc -> its last name
    for (const r of [...this.state.d.log].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
      if (r[4] === "delete") del.set(r[5], r);
      else if (r[4] === "put") { put.set(r[5], r); const doc = this.docOf(r); if (doc) at.set(doc, r[5]); }
    }
    const renamed = (p: string, r: LogRow) => moved.has(`${r[0]}.${r[1]}`) || (at.get(this.docOf(put.get(p)!) ?? "") ?? p) !== p;
    return [...del].filter(([p, r]) => !tree[p] && put.has(p) && !renamed(p, r) && under(p) && (!by || r[3] === by))
      .sort(([, a], [, b]) => b[0] - a[0] || b[1] - a[1]).slice(0, limit)
      .map(([p, [msg, i, ts, a]]) => { const v = put.get(p)!; return { path: p, ts, who: names.get(a) ?? a.slice(0, 8), by: a, rev: `${v[0]}.${v[1]}`, del: `${msg}.${i}` }; });
  }

  /** Uploaded versions of a file (a note: under its earlier names too), newest first. Each one can come back with restoreVersion(). */
  async versions(path: string, limit = 20) {
    const names = this.memberNames(), doc = this.docAt(path);
    return this.state.d.log.filter((r) => r[4] === "put" && (r[5] === path || (doc && this.docOf(r) === doc)))
      .sort((a, b) => b[0] - a[0] || b[1] - a[1]).slice(0, limit)
      .map(([msg, i, ts, a]) => ({ rev: `${msg}.${i}`, ts, who: names.get(a) ?? a.slice(0, 8) }));
  }

  /** The version of `path` uploaded before log entry `rev`: of the same note if there is one (it may have had another name). */
  before(path: string, rev: string): string | null {
    const [m, i] = rev.split(".").map(Number), doc = this.state.d.versions[rev]?.[0];
    const old = this.state.d.log.filter((r) => r[4] === "put" && (r[0] < m || (r[0] === m && r[1] < i))).sort((a, b) => b[0] - a[0] || b[1] - a[1]);
    const r = (doc && old.find((x) => this.docOf(x) === doc)) || old.find((x) => x[5] === path);
    return r ? `${r[0]}.${r[1]}` : null;
  }

  /** Where version `rev` of `path` is: a note's text, or the uploaded file to download. */
  private async findVersion(path: string, rev: string): Promise<{ text: string } | { sha: string; blob: Blob }> {
    const m = /^(\d+)\.(\d+)$/.exec(rev);
    const row = m && this.state.d.log.find((r) => r[0] === +m[1] && r[1] === +m[2] && r[4] === "put");
    const doc = row && this.docOf(row); // under another name: only a version of a note that was at `path`
    if (!row || (row[5] !== path && !(doc && this.state.d.log.some((r) => r[5] === path && this.docOf(r) === doc)))) throw new VaultError(`${rev} is not a version of ${path}`);
    const ver = this.state.d.versions[rev];
    if (ver) {
      const text = this.engine.textAt(ver[0], ver[1]);
      if (text === undefined || text === null) throw new VaultError(`${rev}: that version of the note is not available`);
      return { text };
    }
    const entry = parse<{ entries: { op: string; sha: string; blob: Omit<Blob, "payload_msg"> }[] }>(this.engine.openRecord(await this.transport.fetch(row[0]))).entries[row[1]];
    if (entry.op === "text") { // a note edit carries Loro operations, not the file: needs its saved version
      throw new VaultError(`${rev}: that version of the note is not available here (it was merged before this folder kept versions)`);
    }
    return { sha: entry.sha, blob: { payload_msg: row[0], ...entry.blob } };
  }

  /** A person chose what `paths` are now: count them as made from the vault's newest versions, even if those were not
   *  downloaded here yet. Else the next push would take the choice for an edit of an older version. */
  protected async onNewest(paths: string[]): Promise<void> {
    const mine = paths.filter((p) => !this.ignores(p));
    if (!mine.length) return;
    const synced = parse<Synced>(this.engine.synced()), tree = parse<Tree>(this.engine.tree());
    for (const p of mine) if (tree[p]) synced[p] = tree[p].sha; else delete synced[p];
    this.engine.materialized(JSON.stringify(synced));
    await this.saveEngine();
  }

  private async putVersion(path: string, v: { text: string } | { sha: string; blob: Blob }): Promise<void> {
    if ("text" in v) await this.files.write(path, enc.encode(v.text), Date.now());
    else await this.writeFile(path, v.sha, Date.now() / 1000, null, v.blob);
  }

  /** Version `rev` of `path` as text, to compare with the current one; null if it is not a small text file. */
  versionText(path: string, rev: string): Promise<string | null> {
    return this.exclusive(async () => {
      const v = await this.findVersion(path, rev);
      if ("text" in v) return v.text;
      if (!v.blob.inline) return null;
      const [off, len] = v.blob.inline;
      const data = (await this.payloadOf(v.blob.payload_msg)).slice(off, off + len);
      if (hexOf(nobleSha256(data)) !== v.sha) throw new Error("content hash mismatch after decryption");
      try { return new TextDecoder("utf-8", { fatal: true }).decode(data); } catch { return null; }
    });
  }

  /** Put an older version of `path` into the folder (the next push shares it). */
  restoreVersion(path: string, rev: string): Promise<void> {
    return this.exclusive(async () => {
      this.checkMember();
      const st = await this.files.stat(path);
      const synced = parse<Synced>(this.engine.synced());
      if (st?.type === "file" && await this.hashFile(path) !== synced[path]) {
        throw new VaultError(`${path} has changes not uploaded yet; sync first so they stay in the history`);
      }
      await this.putVersion(path, await this.findVersion(path, rev));
      await this.onNewest([path]);
    });
  }

  /** Put `prefix` (a folder or file; "" = the whole vault) back as it was right after log entry `rev`
   *  (see log()): files changed since get that version back, files made since are removed. Nothing
   *  leaves the history; the next push shares it. `dry`: only say what would change. */
  restoreTo(prefix: string, rev: string, dry = false) {
    return this.exclusive(async () => {
      this.checkMember();
      const m = /^(\d+)\.(\d+)$/.exec(rev);
      if (!m) throw new VaultError(`${rev} is not a point in the history`);
      const dir = prefix.replace(/\/+$/, "");
      const under = (p: string) => !dir || p === dir || p.startsWith(dir + "/");
      if (!dry && (await this.pendingChanges()).some((c) => under(c.path))) {
        throw new VaultError("there are changes not uploaded yet; sync first so they stay in the history");
      }
      // per path: the version it had then and has now (null: no file); conflict copies count as made at their entry
      const then = new Map<string, string | null>(), now = new Map<string, string | null>();
      const rows = [...this.state.d.log].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const doc = parse<Tree>(this.engine.tree())[dir]?.doc; // one note: what it was under an earlier name counts for it
      for (const r of rows) {
        const [msg, i, , , op, was, copy] = r, path = doc && this.docOf(r) === doc ? dir : was;
        const early = msg < +m[1] || (msg === +m[1] && i <= +m[2]);
        const [p, has] = op === "conflict" ? [copy, "copy"] : op === "put" ? [path, `${msg}.${i}`] : op === "delete" ? [path, null] : [null, null];
        if (!p || !under(p)) continue;
        now.set(p, has);
        if (early) then.set(p, has);
        else if (!then.has(p)) then.set(p, null);
      }
      const changes = [...then].filter(([p, r]) => r !== "copy" && now.get(p) !== r);
      const out = { restored: changes.filter(([, r]) => r).map(([p]) => p), removed: changes.filter(([, r]) => !r).map(([p]) => p), failed: [] as string[] };
      if (dry) return out;
      const tree = parse<Tree>(this.engine.tree());
      const settled: string[] = [];
      try {
        for (const [p, r] of changes) {
          try {
            if (r) await this.putVersion(p, await this.findVersion(p, r));
            else if (await this.files.stat(p)) { await this.files.remove(p); await this.pruneEmpty(parentOf(p), tree); }
            settled.push(p);
          } catch (e) {
            if (!(e instanceof VaultError)) throw e;
            out.failed.push(`${p}: ${e.message}`);
          }
        }
      } finally { await this.onNewest(settled); }
      return out;
    });
  }

  /** Take back what member `author` changed since `since` (seconds; 0: ever). Notes: each of their edits
   *  is taken back and what others wrote stays; notes they deleted come back. Other files: back to how
   *  they were before them, unless someone changed them after (`kept`). Files they made go. Nothing leaves
   *  the history; the next push shares it. `dry`: only say what would change. `only`: just these paths.
   *  `files`: what is undone, newest first: what they did to each file (`did`) and when (`ts`, seconds). */
  undoAuthor(author: string, since = 0, dry = false, only: string[] | null = null) {
    return this.exclusive(async () => {
      this.checkMember();
      const rows = [...this.state.d.log].filter((r) => r[4] === "put" || r[4] === "delete")
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const byPath = new Map<string, LogRow[]>();
      for (const r of rows) byPath.set(r[5], [...byPath.get(r[5]) ?? [], r]);
      const theirs = (r: LogRow) => r[3] === author && r[2] >= since;
      const rev = (r: LogRow) => `${r[0]}.${r[1]}`;
      const out = { restored: [] as string[], removed: [] as string[], kept: [] as string[], failed: [] as string[],
        files: [] as { path: string; did: "added" | "changed" | "deleted"; ts: number }[] };
      const todo: [string, () => Promise<void>][] = [];
      const info = new Map<string, { did: "added" | "changed" | "deleted"; ts: number }>();
      for (const [p, rs] of byPath) {
        if (!rs.some(theirs) || (only && !only.includes(p))) continue;
        const mine = rs.filter(theirs), lastMine = mine[mine.length - 1];
        info.set(p, { did: theirs(rs[0]) ? "added" : lastMine[4] === "delete" ? "deleted" : "changed", ts: lastMine[2] });
        const before = (i: number) => (i > 0 && rs[i - 1][4] === "put" ? rs[i - 1] : null); // the version before row i
        const last = rs[rs.length - 1];
        const lastPut = rs.findLast((r) => r[4] === "put");
        if (last[4] === "delete" && !theirs(last)) continue; // someone else deleted it since: leave it
        if (isTextPath(p) && lastPut && this.state.d.versions[rev(lastPut)]) {
          const doc = this.state.d.versions[rev(lastPut)][0];
          const afters: string[] = [], befores: string[] = [];
          let ok = true;
          for (let i = rs.length - 1; i >= 0; i--) {
            if (!theirs(rs[i]) || rs[i][4] !== "put") continue;
            const a = this.state.d.versions[rev(rs[i])], b = before(i), bv = b && this.state.d.versions[rev(b)];
            const bt = !b ? "" : bv && bv[0] === doc ? this.engine.textAt(bv[0], bv[1]) : null;
            if (!a || a[0] !== doc || bt === null || bt === undefined) { ok = false; break; }
            afters.push(a[1]);
            befores.push(bt);
          }
          const text = ok ? this.engine.undoEdits(doc, afters, befores) : undefined;
          if (text === undefined || text === null) { out.failed.push(`${p}: an older version of the note is no longer kept`); continue; }
          const made = theirs(rs[0]); // they made the note: gone if nothing of anyone else's is left
          if (made && !text.trim()) { out.removed.push(p); todo.push([p, async () => { if (await this.files.stat(p)) await this.files.remove(p); }]); continue; }
          out.restored.push(p);
          todo.push([p, () => this.putVersion(p, { text })]);
          continue;
        }
        if (!theirs(last)) { out.kept.push(p); continue; }
        let i = rs.length - 1;
        while (i > 0 && theirs(rs[i - 1])) i--; // their changes at the end, in a row
        const b = before(i);
        if (b) { out.restored.push(p); todo.push([p, async () => this.putVersion(p, await this.findVersion(p, rev(b)))]); }
        else if (last[4] === "put") { out.removed.push(p); todo.push([p, async () => { if (await this.files.stat(p)) await this.files.remove(p); }]); }
      }
      out.files = [...out.restored, ...out.removed].map((path) => ({ path, ...info.get(path)! })).sort((a, b) => b.ts - a.ts);
      if (dry) return out;
      const touched = new Set(todo.map(([p]) => p));
      if ((await this.pendingChanges()).some((c) => touched.has(c.path))) {
        throw new VaultError("there are changes not uploaded yet; sync first so they stay in the history");
      }
      const tree = parse<Tree>(this.engine.tree()), settled: string[] = [];
      try {
        for (const [p, run] of todo) {
          try {
            await run();
            settled.push(p);
            if (out.removed.includes(p)) await this.pruneEmpty(parentOf(p), tree);
          } catch (e) {
            if (!(e instanceof VaultError)) throw e;
            out.restored = out.restored.filter((x) => x !== p);
            out.removed = out.removed.filter((x) => x !== p);
            out.failed.push(`${p}: ${e.message}`);
          }
        }
      } finally { await this.onNewest(settled); }
      return out;
    });
  }

  /** Names by member id: members now, and people who were members (their last name in the vault). */
  protected memberNames(): Map<string, string> {
    const past = Object.entries(parse<Record<string, string>>(this.engine.pastNames())).filter(([, n]) => n);
    return new Map([...past, ...this.members.map((m): [string, string] => [m.id!, m.name || m.recipient.slice(0, 12)])]);
  }
}
