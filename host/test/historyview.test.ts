// SPDX-License-Identifier: AGPL-3.0-or-later
// The parts of Version history both apps share: choosing rows, headings, what a change shows, who may undo whom.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Picks, grouped, mayUndo, putBackPlan, Changes, shown, type Row } from "../src/historyview.ts";

const row = (o: Partial<Row>): Row => ({ rev: "1.0", ts: 1, who: "ann", by: "a", op: "put", path: "a.md", copy: null, ...o });

test("choosing rows: click, Ctrl, Shift, a row that cannot be chosen with others, a new list", () => {
  const p = new Picks<string>((r) => r, (r) => r !== "dir");
  const list = ["1", "2", "dir", "4", "5"], is = (...want: string[]) => assert.deepEqual(p.rows(), want);
  p.show(list); is("1");
  p.pick(1, { ctrlKey: true }); is("2"); // nobody chose the newest row
  p.pick(4, { shiftKey: true }); is("2", "4", "5");
  p.pick(3, { shiftKey: true }); is("2", "4");
  p.pick(2, { metaKey: true }); is("2", "4");
  p.pick(1, { ctrlKey: true }); is("4");
  p.pick(4, { shiftKey: true }); is("4", "5");
  p.pick(2, {}); is("dir");
  p.pick(0, { ctrlKey: true }); is("1");
  p.show(["0", ...list]); is("1");
  p.show(["0"]); is("0");
  p.show([]); is();
});

test("headings count their group", () => {
  assert.deepEqual(grouped(["a1", "a2", "b1"], (r) => r[0], "change").map((x) => x.heading), ["a · 2 changes", null, "b · 1 change"]);
});

test("what a change shows", () => {
  const c = (prev: string | null, before: string | null, after: string | null) => ({ prev, before, after, later: false });
  assert.deepEqual(shown(row({}), c("0.0", "a\nb\n", "a\nc\n")).map((x) => [x.kind, x.text]), [["same", "  a"], ["removed", "- b"], ["added", "+ c"]]);
  assert.deepEqual(shown(row({}), c("0.0", "a", "a")), [{ kind: "say", text: "No change." }]);
  assert.deepEqual(shown(row({}), c(null, "", "a")).map((x) => x.text), ["First version.", "a"]);
  assert.equal(shown(row({ op: "delete" }), c(null, null, null))[0].text, "Never uploaded: nothing to bring back.");
});

test("a file chosen twice comes back once, as its newest chosen version; one failure does not stop the rest", async () => {
  const calls: string[] = [], setup: any = {
    change: async () => ({ prev: null, before: null, after: null, later: false }),
    restore: async (p: string, rev: string) => { calls.push(`${p} ${rev}`); },
  };
  const plan = putBackPlan(setup, new Changes(setup), [row({ op: "delete", path: "gone.md" }), row({ rev: "3.0", now: "b.md" }), row({ rev: "2.0", path: "b.md" })], String);
  assert.equal(plan.title, "Restore 2 files?");
  assert.match(plan.desc, /newest selected version/);
  assert.deepEqual(await plan.run(), { done: 1, failed: ["gone.md: Error: never uploaded"] });
  assert.deepEqual(calls, ["b.md 3.0"]);
});

test("owners undo anyone, admins only editors and viewers, nobody themselves", () => {
  const team = (you: string) => (["owner", "admin", "editor"] as const).map((role) => ({ id: role, name: role, role, you: role === you }));
  assert.equal(mayUndo(team("owner"), "admin"), "admin");
  assert.equal(mayUndo(team("admin"), "owner"), null);
  assert.equal(mayUndo(team("admin"), "editor", "Ed"), "Ed");
  assert.equal(mayUndo(team("admin"), "left"), "them");
  assert.equal(mayUndo(team("editor"), "owner"), null);
  assert.equal(mayUndo(team("owner"), "owner"), null);
});
