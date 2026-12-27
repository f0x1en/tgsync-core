// SPDX-License-Identifier: AGPL-3.0-or-later
// What a vault keeps in its folder between runs (.tgsync/), the shapes of the core's JSON answers, and small helpers.
import type { Files } from "./files.ts";
import type { JoinRequest } from "./protocol.ts";

export const ENGINE_FILE = ".tgsync/engine.json";
export const LOCAL_FILE = ".tgsync/local.json";
/** The notes' edit histories, in up to 64 files that never change: an edit writes a new one (Engine.shards). */
export const NOTES_DIR = ".tgsync/notes";

export class VaultError extends Error {}

/** The files that hold the vault's state here (to move them aside when leaving or joining again), the main one first. */
export async function stateFiles(files: Files): Promise<string[]> {
  const out: string[] = [];
  for (const f of [ENGINE_FILE, LOCAL_FILE]) if (await files.stat(f)) out.push(f);
  return [...out, ...(await savedNotes(files)).map((n) => `${NOTES_DIR}/${n}`)];
}

export const savedNotes = async (files: Files) => (await files.stat(NOTES_DIR) ? (await files.list(NOTES_DIR)).files : []);

/** A local change not uploaded yet. */
export interface Change { op: "put" | "delete" | "mkdir" | "rmdir"; path: string }

/** [msg_id, entry index, ts, author id, op, path, conflict copy or null] */
export type LogRow = [number, number, number, string, string, string, string | null];

export interface Local {
  /** path -> [sha, size, mtime ms, when we hashed it (ms)]: skip re-hashing unchanged files. */
  stat: { [path: string]: [string, number, number, number] };
  log: LogRow[];
  /** "msg.index" -> [doc, text sha] for note versions (restore). */
  versions: { [rev: string]: [string, string] };
  problems: [number | null, string][];
  /** "msg.index" of deletes that were half of a rename (attachments; a note keeps its doc). Missing: saved by 0.3.35 or older, see oldMoves(). */
  moved?: string[];
  /** Big-file uploads not yet in a posted record, to resume after an interruption. */
  uploads?: { [path: string]: Upload };
  /** Join requests read so far, up to message `to`: each look reads only newer ones (they come down one by one, slowly). */
  requests?: { to: number; found: JoinRequest[] };
  /** Notes others made since the last finished download, not written here yet. */
  arrived?: string[];
  /** Notes the last upload sent under a new name (`from`: the one before) or as new, until the group is read again (see settleSent). */
  sent?: Sent[];
  /** Files a download is writing: path -> new sha. Still here at the next sync: that download was killed (see landed()). */
  landing?: Synced;
}

/** Message `id` put a note at `path`, with this sha, where the vault had nothing. */
export interface Sent { id: number; path: string; sha: string; from?: string }

/** What a big-file upload has posted so far. `parts`: sha256 (hex) of each posted chunk's plain bytes. */
export interface Upload { size: number; mtime: number; chunkSize: number; epoch: number | null; fileId: string; ids: number[]; parts: string[] }

// Shapes of the core's JSON answers (core/src).
export const parse = <T>(s: string): T => JSON.parse(s) as T;
export type Synced = { [p: string]: string };
export type Tree = { [p: string]: { sha: string; doc: string | null } };
export interface Blob { inline?: [number, number]; payload_msg: number; chunks?: number[]; chunk_size?: number; file_id: string }

export const enc = new TextEncoder();
export const dec = new TextDecoder();
export const hexOf = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
export const isTextPath = (p: string) => p.toLowerCase().endsWith(".md");

export class LocalState {
  /** `saved`: the file's content now. */
  private constructor(private files: Files, public d: Local, private saved = "") {}

  /** `fresh`: start empty, whatever the file says. */
  static async load(files: Files, fresh = false): Promise<LocalState> {
    const empty: Local = { stat: {}, log: [], versions: {}, problems: [] };
    if (fresh || !(await files.stat(LOCAL_FILE))) return new LocalState(files, empty);
    const text = dec.decode(await files.read(LOCAL_FILE));
    return new LocalState(files, { ...empty, ...parse<Partial<Local>>(text) }, text);
  }

  async save(): Promise<void> {
    const text = JSON.stringify(this.d);
    if (text === this.saved) return;
    await this.files.write(LOCAL_FILE, enc.encode(text), Date.now());
    this.saved = text;
  }

  addProblem(msgId: number | null, what: string): void {
    this.d.problems.push([msgId, what]);
    if (this.d.problems.length > 200) this.d.problems.splice(0, this.d.problems.length - 200);
  }
}
