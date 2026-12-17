import { describe, it, expect, vi } from "vitest";
import { runTransitionNotice, sendRunNotice, type AuthEvents } from "../src/run-events";
import type { CIStatus } from "../src/webhook";

function run(status: string, conclusion: string | null = null): CIStatus {
  return {
    repo: "ippoan/example",
    workflow: "CI",
    branch: "feat/x",
    status,
    conclusion,
    run_id: 42,
    run_url: "https://github.com/ippoan/example/actions/runs/42",
    actor: "someone",
    updated_at: "2026-12-17T00:00:00Z",
    started_at: "2026-12-17T00:00:00Z",
  };
}

describe("runTransitionNotice", () => {
  it("★ 動き出した瞬間を in_progress で知らせる (新しい run・queued からの遷移)", () => {
    const n = runTransitionNotice(undefined, run("in_progress"));
    expect(n).toEqual({
      repo: "ippoan/example",
      run_id: 42,
      status: "in_progress",
      url: "https://github.com/ippoan/example/actions/runs/42",
      workflow: "CI",
      branch: "feat/x",
      actor: "someone",
      at: "2026-12-17T00:00:00Z",
    });
    expect(runTransitionNotice("queued", run("in_progress"))?.status).toBe("in_progress");
  });

  it("★ 完了に変わった瞬間を conclusion 付きで知らせる (取り直しで突然完了で来ても)", () => {
    expect(runTransitionNotice("in_progress", run("completed", "failure"))).toMatchObject({
      status: "completed",
      conclusion: "failure",
    });
    expect(runTransitionNotice(undefined, run("completed", "success"))?.conclusion).toBe("success");
  });

  it("同じ状態のまま・完了の後の巻き戻り・queued・conclusion の無い完了は知らせない (再配送で 2 回送らない)", () => {
    expect(runTransitionNotice("in_progress", run("in_progress"))).toBeNull();
    expect(runTransitionNotice("completed", run("completed", "success"))).toBeNull();
    expect(runTransitionNotice("completed", run("in_progress"))).toBeNull();
    expect(runTransitionNotice(undefined, run("queued"))).toBeNull();
    expect(runTransitionNotice("in_progress", run("completed", null))).toBeNull();
  });
});

describe("sendRunNotice", () => {
  const n = runTransitionNotice(undefined, run("in_progress"))!;

  it("binding が無ければ何もしない", async () => {
    await expect(sendRunNotice(undefined, n)).resolves.toBeUndefined();
  });

  it("RPC に渡し、失敗しても投げない", async () => {
    const ok: AuthEvents = { notifyWorkflowRun: vi.fn(async () => ({ delivered: true })) };
    await sendRunNotice(ok, n);
    expect(ok.notifyWorkflowRun).toHaveBeenCalledWith(n);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bad: AuthEvents = { notifyWorkflowRun: vi.fn(async () => { throw new Error("down"); }) };
    await expect(sendRunNotice(bad, n)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
