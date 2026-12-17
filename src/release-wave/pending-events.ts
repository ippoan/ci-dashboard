/**
 * Release Wave の切り替え待ち (pending flip) の行が増えた・消えたことを、auth-worker の
 * MCP events (`release.pending_flip`) へ知らせる (Refs #528)。
 *
 * 発生源で送る: 切り替え待ちを決める KV (`pending-release::` / `traffic::`) を書く・消す所
 * (webhook の pending-release / traffic-report、api の flip / rollback) が、書いた内容
 * (権威版) を持って `notifyPendingUnit` を呼ぶ。`broadcast()` には置かない (KV は書いた直後
 * だと最大 60 秒古い値を返し、clearPendingRelease は broadcast を通らないため)。
 *
 * 単位は repo ではなく (repo, worker)。行は computeUnifiedPending で pending-release:: と
 * traffic:: の両方から決まるので、その単位の 2 つを ReleaseWaveHub (DO) に持っておき、
 * イベントが書いた片方だけ差し替えて行を出し直す。もう片方を KV から読むと、frontend-ci の
 * 「pending-release の報告 → 直後に traffic-report」が KV の古さの窓に重なり、誤った
 * cleared が出る。KV を読むのは、その単位を DO が初めて見たときだけ。
 *
 * 初めて見た単位は保存だけで送らない (前の一覧が分からないため)。legacy の単位
 * (worker=null) は、一覧では同じ repo の per-worker の行で抑制されることがあるが、単位ごとの
 * 計算では効かない。抑制される legacy の記録は per-worker に移った後の残骸で、CI が書きに
 * 来ない (= イベントが起きない) ので、ここから通知が出ることは無い。
 */
import type { Env } from "../index";
import { sendReleasePendingNotice, type ReleasePendingNotice } from "../run-events";
import type { ReleaseWaveHub } from "./do";
import {
  computeUnifiedPending,
  flipClaimKey,
  getPendingRelease,
  type PendingReleaseRecord,
} from "./pending-release";
import { getTraffic, type TrafficRecord } from "./traffic";

/** 1 行ぶんの知らせ (change を除く)。 */
export type PendingEntry = Omit<ReleasePendingNotice, "change">;

/** DO に単位ごとに持つ状態。 */
export interface PendingUnitState {
  pending: PendingReleaseRecord | null;
  traffic: TrafficRecord | null;
  /** flipClaimKey → 行。 */
  entries: Record<string, PendingEntry>;
}

/** イベントが書いた側 (渡したキーだけ差し替える。null は「消した」)。 */
export interface PendingUnitInput {
  pending?: PendingReleaseRecord | null;
  traffic?: TrafficRecord | null;
}

/** 単位の pending-release:: / traffic:: から、切り替え待ちの行を flipClaimKey で引ける形にする。 */
export function unitPendingEntries(
  traffic: TrafficRecord | null,
  pending: PendingReleaseRecord | null,
): Record<string, PendingEntry> {
  const out: Record<string, PendingEntry> = {};
  for (const u of computeUnifiedPending(traffic ? [traffic] : [], pending ? [pending] : [])) {
    const e: PendingEntry = {
      repo: u.repo,
      version_id: u.version_id,
      pending_source: u.source,
    };
    if (u.tag) e.tag = u.tag;
    if (u.worker_name) e.worker_name = u.worker_name;
    if (u.uploaded_at) e.uploaded_at = u.uploaded_at;
    if (u.preview_url) e.preview_url = u.preview_url;
    out[flipClaimKey(u)] = e;
  }
  return out;
}

/** 前の行と今の行の差。消えた行 → cleared、増えた行 → added。 */
export function diffPendingEntries(
  prev: Record<string, PendingEntry>,
  next: Record<string, PendingEntry>,
): ReleasePendingNotice[] {
  const out: ReleasePendingNotice[] = [];
  for (const [k, e] of Object.entries(prev)) {
    if (!(k in next)) out.push({ ...e, change: "cleared" });
  }
  for (const [k, e] of Object.entries(next)) {
    if (!(k in prev)) out.push({ ...e, change: "added" });
  }
  return out;
}

/**
 * 単位の状態を 1 歩進める。書いた側は `known`、書いていない側は DO の前回の値
 * (初めての単位なら KV から読んだ `fallback`)。初めての単位は知らせを返さない。
 */
export function advancePendingUnit(
  prev: PendingUnitState | undefined,
  known: PendingUnitInput,
  fallback: PendingUnitInput,
): { state: PendingUnitState; notices: ReleasePendingNotice[] } {
  const pending =
    "pending" in known ? (known.pending ?? null) : prev ? prev.pending : (fallback.pending ?? null);
  const traffic =
    "traffic" in known ? (known.traffic ?? null) : prev ? prev.traffic : (fallback.traffic ?? null);
  const entries = unitPendingEntries(traffic, pending);
  return {
    state: { pending, traffic, entries },
    notices: prev ? diffPendingEntries(prev.entries, entries) : [],
  };
}

function hubStub(env: Env): DurableObjectStub<ReleaseWaveHub> {
  const id = env.RELEASE_WAVE_HUB.idFromName("singleton");
  return env.RELEASE_WAVE_HUB.get(id) as DurableObjectStub<ReleaseWaveHub>;
}

/**
 * (repo, worker) の切り替え待ちが変わったかを DO で確かめ、変わった行を知らせる。
 * binding が無ければ何も読まない。失敗しても投げない (報告・flip を止めない)。
 */
export async function notifyPendingUnit(
  env: Env,
  repo: string,
  workerName: string | null | undefined,
  known: PendingUnitInput,
): Promise<void> {
  if (!env.AUTH_EVENTS || !env.COMPAT_KV) return;
  const worker = workerName ?? null;
  try {
    // DO が初めて見る単位のためだけに、書いていない側を KV から読んでおく。
    const fallback: PendingUnitInput = {};
    if (!("pending" in known))
      fallback.pending = await getPendingRelease(env.COMPAT_KV, repo, worker);
    if (!("traffic" in known)) fallback.traffic = await getTraffic(env.COMPAT_KV, repo, worker);
    const notices = await hubStub(env).applyPendingUnit(
      `${repo}::${worker ?? ""}`,
      known,
      fallback,
    );
    for (const n of notices) await sendReleasePendingNotice(env.AUTH_EVENTS, n);
  } catch (e) {
    console.warn(`[pending-events] notifyPendingUnit failed repo=${repo}`, e);
  }
}
