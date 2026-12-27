// SPDX-License-Identifier: AGPL-3.0-or-later
// What the Version history window and the Sync activity log show, say and do, the same in the plugin and on web.
// Nothing is drawn here: each app does that with its own elements.
import { diffLines } from "diff";
import type { Role } from "./protocol.ts";
import type { VaultSetup } from "./setup.ts";

/** One change in the list. `now`: what the file is called now, if renamed since. */
export type Row = { rev: string; first?: string; ts: number; who: string; by: string; op: string; path: string; copy: string | null; now?: string };
/** all, changes (no deletes, no new folders) or deleted (only files deleted and not back) */
export type What = "all" | "changes" | "deleted";

const VERB: Record<string, string> = { put: "changed", delete: "deleted", mkdir: "made folder", rmdir: "removed folder", conflict: "both changed", noop: "uploaded unchanged" };
/** What every recovery confirmation says it does to others. */
export const EVERYONE = "Syncs to everyone. Can be undone from history.";
/** One person's uploads of one note, less than this apart (seconds), show as one change: a pause while typing is no new one. */
const ONE_CHANGE = 2 * 60;

export const day = (ts: number) => new Date(ts * 1000).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
const hour = (ts: number) => new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const when = (ts: number) => new Date(ts * 1000).toLocaleString();
/** Up to 10 paths, then "and N more". */
export const few = (ps: string[]) => ps.slice(0, 10).join(", ") + (ps.length > 10 ? ` and ${ps.length - 10} more` : "");
export const files = (n: number) => (n === 1 ? "1 file" : `${n} files`);
/** `prefix` (a folder or file; "" = the whole vault) holds `p`. */
const inside = (prefix: string) => { const dir = prefix.replace(/\/+$/, ""); return (p: string) => !dir || p === dir || p.startsWith(dir + "/"); };
const sentences = (...parts: (string | false | 0)[]) => parts.filter(Boolean).join(" ");

/** "ann changed a.md" */
export const did = (r: Row) => `${r.who} ${VERB[r.op] ?? r.op} ${r.path}`;
export const rowLabel = (r: Row) => `${hour(r.ts)} · ${did(r)}`;
/** A change to a file, which can be put back (a folder's cannot). */
export const isFile = (r: Row) => r.op === "put" || r.op === "delete";
/** The file as it is called now. */
export const nowAt = (r: Row) => r.now ?? r.path;
/** A person in the menu, with the short code Members shows: one person on two devices, or joined again, has two keys. */
export const personLabel = (id: string, name: string) => `${name} · ${id.slice(0, 4)}-${id.slice(4, 8)}`;

/** The newest 200 changes the filters let through, newest first. */
export async function historyRows(setup: VaultSetup, fresh: boolean, prefix: string, by: string, what: What): Promise<Row[]> {
  return what === "deleted" // the filters apply before the newest 200 are taken
    ? (await setup.deleted(fresh, prefix, by)).map((d) => ({ rev: d.del, ts: d.ts, who: d.who, by: d.by, op: "delete", path: d.path, copy: null }))
    : setup.history(prefix, fresh, what === "changes" ? ["delete", "rmdir", "mkdir"] : [], by, ONE_CHANGE);
}

type Did = Awaited<ReturnType<VaultSetup["change"]>>;
/** What each change did, read once: a click shows it at once when read ahead. */
export class Changes {
  private had = new Map<string, Promise<Did>>();
  constructor(private setup: Pick<VaultSetup, "change">) {}

  clear(): void { this.had.clear(); }

  /** A failed read is tried again at the next click. */
  get(r: Row): Promise<Did> {
    const k = `${r.path}\n${r.rev}`, had = this.had.get(k);
    if (had) return had;
    const c = this.setup.change(r.path, r.rev, r.first);
    this.had.set(k, c);
    const drop = () => { if (this.had.get(k) === c) this.had.delete(k); };
    c.then((x) => { if (x.later) drop(); }, drop);
    return c;
  }

  /** The first clicks wait for nothing. */
  readAhead(rows: Row[]): void { for (const r of rows.filter(isFile).slice(0, 3)) void this.get(r).catch(() => {}); }
}

/** Which rows of a list are chosen, as in a file list: a click takes one, Ctrl or Cmd adds or drops one, Shift takes all up
 *  to it. `can`: rows that may be chosen with others. */
export class Picks<R> {
  private list: R[] = [];
  private chosen = new Set<string>();
  // Shift goes from the row `from`, on top of `kept` (what was chosen by then). `auto`: the newest row opened by itself, nobody chose it.
  private from = "";
  private kept: string[] = [];
  private auto = false;
  constructor(private key: (r: R) => string, private can: (r: R) => boolean) {}

  has(r: R): boolean { return this.chosen.has(this.key(r)); }
  rows(): R[] { return this.list.filter((r) => this.has(r)); }

  /** A new list: what was chosen before and is still there, else the newest. */
  show(list: R[]): void {
    const { chosen, key } = this, there = (k: string) => list.some((r) => key(r) === k);
    this.list = list;
    for (const k of [...chosen]) if (!there(k)) chosen.delete(k);
    this.kept = this.kept.filter(there);
    if (!chosen.size && list.length) { this.from = key(list[0]); chosen.add(this.from); this.kept = [this.from]; this.auto = true; }
  }

  /** Row `i` was clicked. */
  pick(i: number, e: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }): void {
    const { list, chosen, key, kept } = this, k = key(list[i]), add = e.ctrlKey || e.metaKey, can = (x: string) => list.some((r) => key(r) === x && this.can(r));
    if (e.shiftKey) {
      const on = list.flatMap((r, j) => (kept.includes(key(r)) ? [j] : []));
      let a = list.findIndex((r) => key(r) === this.from);
      if (!kept.includes(this.from) && on.length) a = on.reduce((x, y) => (Math.abs(y - i) < Math.abs(x - i) ? y : x)); // Ctrl dropped it: from the nearest chosen row
      if (a < 0) a = i;
      chosen.clear();
      for (const x of [...kept, ...list.slice(Math.min(a, i), Math.max(a, i) + 1).map(key)]) if (can(x)) chosen.add(x);
    } else {
      if (add && !can(k)) return;
      if (!add || this.auto) chosen.clear();
      for (const x of [...chosen]) if (!can(x)) chosen.delete(x); // a folder's row was open
      if (!chosen.delete(k)) chosen.add(k);
      this.from = k; this.kept = [...chosen];
    }
    this.auto = false;
  }
}

/** The rows by group, in order, each with its heading ("Mon, Dec 1, 2026 · 3 changes") if it is the first of one. */
export function grouped<R>(list: R[], group: (r: R) => string, unit: string): { row: R; heading: string | null }[] {
  return list.map((row, i) => {
    const g = group(row);
    if (i && group(list[i - 1]) === g) return { row, heading: null };
    const n = list.filter((x) => group(x) === g).length;
    return { row, heading: `${g} · ${n} ${unit}${n === 1 ? "" : "s"}` };
  });
}

/** What a change did, in lines: `say` is a remark, the others are the file's text. */
export function shown(r: Row, c: Did): { text: string; kind: "say" | "text" | "added" | "removed" | "same" }[] {
  const say = (text: string) => ({ text, kind: "say" as const }), text = (t: string) => ({ text: t, kind: "text" as const });
  if (r.op === "delete") return [!c.prev ? say("Never uploaded: nothing to bring back.") : c.before === null ? say("No preview.") : text(c.before)];
  if (c.after === null) return [say("No preview.")];
  if (c.before === null) return [text(c.after)];
  if (!c.prev) return [say("First version."), text(c.after)];
  const parts = diffLines(c.before, c.after);
  if (parts.every((p) => !p.added && !p.removed)) return [say("No change.")];
  return parts.map((p) => {
    const [sign, kind] = p.added ? ["+ ", "added" as const] : p.removed ? ["- ", "removed" as const] : ["  ", "same" as const];
    return { text: p.value.replace(/\n$/, "").split("\n").map((l) => sign + l).join("\n"), kind };
  });
}

/** Several chosen rows to put back (`only`: all of them deletes): the question, and `run`, which returns how many came back and what failed. */
export function putBackPlan(setup: VaultSetup, changes: Changes, chosen: Row[], msg: (e: unknown) => string) {
  const only = chosen.every((r) => r.op === "delete");
  // one file chosen twice: its newest chosen version (the list is newest first)
  const rows = chosen.filter((r, i) => chosen.findIndex((x) => nowAt(x) === nowAt(r)) === i), verb = only ? "Bring back" : "Restore";
  return {
    verb, past: only ? "brought back" : "restored", title: `${verb} ${files(rows.length)}?`,
    desc: sentences(`${few(rows.map((r) => (r.op === "put" ? `${nowAt(r)} (${when(r.ts)})` : nowAt(r))))}.`,
      rows.length < chosen.length && "A file selected more than once: its newest selected version.", EVERYONE),
    async run(): Promise<{ done: number; failed: string[] }> {
      const failed: string[] = [];
      for (const r of rows) try {
        const rev = r.op === "put" ? r.rev : (await changes.get(r)).prev;
        if (!rev) throw new Error("never uploaded");
        await setup.restore(nowAt(r), rev);
      } catch (e) { failed.push(`${nowAt(r)}: ${msg(e)}`); }
      return { done: rows.length - failed.length, failed };
    },
  };
}

/** The name of member `by` if you may undo their changes (owners: anyone's; admins: editors' and viewers'), else null. */
export function mayUndo(members: { id: string; name: string; role: Role; you: boolean }[], by: string, seen?: string): string | null {
  const me = members.find((x) => x.you), x = members.find((x) => x.id === by);
  if (x?.you || !(me?.role === "owner" || (me?.role === "admin" && (!x || x.role === "editor" || x.role === "viewer")))) return null;
  return seen ?? x?.name ?? "them";
}

/** All of `by`'s changes in `prefix` to undo: the question, and `run`, which returns how many files changed and what failed. null: nothing to undo. */
export async function undoPlan(setup: VaultSetup, by: string, name: string, prefix: string) {
  const under = inside(prefix), plan = await setup.undoMember(by, 0, true);
  const paths = plan.files.map((f) => f.path).filter(under), kept = plan.kept.filter(under);
  const failed = plan.failed.filter((f) => under(f.slice(0, f.indexOf(": "))));
  if (!paths.length) return null;
  return {
    desc: sentences(`${paths.length === 1 ? "1 file goes" : `${paths.length} files go`} back to before ${name} changed ${paths.length === 1 ? "it" : "them"}: ${few(paths)}.`,
      kept.length && `Kept (others changed them later): ${few(kept)}.`, failed.length && `Cannot be undone: ${few(failed)}.`, EVERYONE),
    async run(): Promise<{ done: number; failed: string[] }> {
      const done = await setup.undoMember(by, 0, false, paths);
      return { done: done.restored.length + done.removed.length, failed: done.failed };
    },
  };
}

/** What the person is asked before `prefix` goes back to how it was right after `rev` (`at`: its time). null: it is already so. */
export async function backQuestion(setup: VaultSetup, prefix: string, rev: string, at: string): Promise<string | null> {
  const plan = await setup.restoreTo(prefix, rev, true);
  if (!plan.restored.length && !plan.removed.length) return null;
  return sentences(`${prefix || "the whole vault"} goes back to ${at}.`, plan.restored.length && `Older version: ${few(plan.restored)}.`,
    plan.removed.length && `Removed (made later): ${few(plan.removed)}.`, EVERYONE);
}

/** The Sync activity log's filters, as Obsidian Sync's: which lines each shows. */
export const LOG_FILTERS: Record<string, (text: string) => boolean> = {
  All: () => true,
  Errors: (t) => t.startsWith("Problem"),
  Skipped: (t) => t.startsWith("Skipped"),
  Conflicts: (t) => t.startsWith("Changed on two devices"),
};
/** A log line's time; with the date if not today. */
export const logTime = (ms: number) => { const d = new Date(ms); return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString() : d.toLocaleString(); };
