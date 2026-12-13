// @vitest-environment happy-dom
import { expect, it } from "vitest";

it("keeps decisions on stopped revisions when older notices expire", async () => {
  const storage = "scarlet.revisionNotices.v1";
  const notices = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`project/${i}`, { read: true }]));
  localStorage.setItem(storage, JSON.stringify({ "other/stopped": { keptAfterStop: true }, ...notices }));
  const { recordRevisionReceipt } = await import("./revisionNotices");
  recordRevisionReceipt("project", "new", { read: true });
  const saved = JSON.parse(localStorage.getItem(storage)!);
  expect(saved["other/stopped"]).toEqual({ keptAfterStop: true });
  expect(saved["project/0"]).toBeUndefined();
  expect(saved["project/new"]).toEqual({ read: true });
});
