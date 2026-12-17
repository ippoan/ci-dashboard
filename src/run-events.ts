/**
 * GitHub Actions の run が動き出した・完了した瞬間を、auth-worker の MCP events
 * (`github.workflow_run`) へ知らせる。
 *
 * 呼び手は CIDashboardHub.updateRun (webhook と取り直しの両方がここを通る)。DO の中で
 * 1 run ずつ順に更新されるので、「前の状態 → 新しい状態」を比べて変わった瞬間だけ送る。
 * Queue の再配送で同じ状態が 2 回来ても、2 回目は前の状態と同じなので送らない。
 *
 * 送るのは識別子と状態だけ (commit メッセージや PR タイトルは送らない)。宛先は本番の
 * auth-worker の `InternalEntrypoint` (service binding `AUTH_EVENTS`、wrangler.jsonc の env.staging)。
 * binding が無い・RPC が失敗しても、ダッシュボードの更新は止めない。
 */
import type { CIStatus } from "./webhook";

export interface WorkflowRunNotice {
  repo: string;
  run_id: number;
  status: "in_progress" | "completed";
  conclusion?: string;
  url?: string;
  workflow?: string;
  branch?: string;
  actor?: string;
  at?: string;
}

/** auth-worker の `InternalEntrypoint` のうち、ここで使う口だけ。 */
export interface AuthEvents {
  notifyWorkflowRun(notice: WorkflowRunNotice): Promise<unknown>;
  notifyReleasePending(notice: ReleasePendingNotice): Promise<unknown>;
}

/**
 * 前の状態 (`prev`、新しい run なら undefined) と更新後の run から、知らせる内容を決める。
 * - 完了 (completed + conclusion) に変わった → completed
 * - 実行中 (in_progress) に変わった (完了の後に戻った場合は除く) → in_progress
 * - それ以外 (queued、同じ状態のまま、conclusion の無い completed) → 送らない
 */
export function runTransitionNotice(prev: string | undefined, next: CIStatus): WorkflowRunNotice | null {
  let status: WorkflowRunNotice["status"];
  if (next.status === "completed" && prev !== "completed" && next.conclusion) status = "completed";
  else if (next.status === "in_progress" && prev !== "in_progress" && prev !== "completed") status = "in_progress";
  else return null;
  const n: WorkflowRunNotice = {
    repo: next.repo,
    run_id: next.run_id,
    status,
    url: next.run_url,
    workflow: next.workflow,
    branch: next.branch,
    actor: next.actor,
    at: next.updated_at,
  };
  if (status === "completed") n.conclusion = next.conclusion as string;
  return n;
}

/** 失敗しても投げない (ダッシュボードの更新を止めない)。 */
export async function sendRunNotice(binding: AuthEvents | undefined, notice: WorkflowRunNotice): Promise<void> {
  if (!binding) return;
  try {
    await binding.notifyWorkflowRun(notice);
  } catch (e) {
    console.warn(`[run-events] notifyWorkflowRun failed run=${notice.run_id}`, e);
  }
}

/**
 * Release Wave の切り替え待ち (pending flip) の行が増えた・消えたことの知らせ
 * (`release.pending_flip`)。差分の計算は src/release-wave/pending-events.ts。
 */
export interface ReleasePendingNotice {
  repo: string;
  change: "added" | "cleared";
  tag?: string;
  version_id?: string;
  worker_name?: string;
  pending_source?: string;
  uploaded_at?: string;
  preview_url?: string;
}

/** 失敗しても投げない (release の報告・flip を止めない)。 */
export async function sendReleasePendingNotice(
  binding: AuthEvents | undefined,
  notice: ReleasePendingNotice,
): Promise<void> {
  if (!binding) return;
  try {
    await binding.notifyReleasePending(notice);
  } catch (e) {
    console.warn(`[run-events] notifyReleasePending failed repo=${notice.repo}`, e);
  }
}
