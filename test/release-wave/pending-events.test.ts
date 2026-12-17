import { describe, expect, it } from "vitest";

import {
  advancePendingUnit,
  diffPendingEntries,
  type PendingUnitState,
} from "../../src/release-wave/pending-events";
import type { PendingReleaseRecord } from "../../src/release-wave/pending-release";
import type { TrafficRecord, TrafficVersion } from "../../src/release-wave/traffic";

const REPO = "ippoan/auth-worker";
const OLD = "aaaaaaaa-0000-0000-0000-000000000001";
const NEW = "bbbbbbbb-0000-0000-0000-000000000002";

function traffic(versions: TrafficVersion[]): TrafficRecord {
  return { schema_version: 4, repo: REPO, versions, reported_at: "2026-12-17T00:00:00.000Z" };
}

function pending(version_id: string, tag: string): PendingReleaseRecord {
  return {
    schema_version: 1,
    repo: REPO,
    version_id,
    tag,
    preview_url: "https://preview.example.workers.dev",
    uploaded_at: "2026-12-17T00:01:00.000Z",
  };
}

const ACTIVE_OLD = traffic([
  { version_id: OLD, percentage: 100, created_on: "2026-12-16T00:00:00.000Z", tag: "v0.2.482" },
]);
const NEW_AT_ZERO = traffic([
  { version_id: OLD, percentage: 100, created_on: "2026-12-16T00:00:00.000Z", tag: "v0.2.482" },
  { version_id: NEW, percentage: 0, created_on: "2026-12-17T00:00:30.000Z", tag: "v0.2.483" },
]);
const NEW_ACTIVE = traffic([
  { version_id: NEW, percentage: 100, created_on: "2026-12-17T00:00:30.000Z", tag: "v0.2.483" },
  { version_id: OLD, percentage: 0, created_on: "2026-12-16T00:00:00.000Z", tag: "v0.2.482" },
]);

/** 前の状態に known を当て、状態と知らせを返す (fallback は空)。 */
function step(prev: PendingUnitState | undefined, known: Parameters<typeof advancePendingUnit>[1]) {
  return advancePendingUnit(prev, known, {});
}

describe("advancePendingUnit (Refs #528)", () => {
  it("初めての単位は保存だけで知らせない", () => {
    const { state, notices } = step(undefined, { pending: pending(NEW, "v0.2.483") });
    expect(notices).toEqual([]);
    expect(Object.keys(state.entries)).toEqual([`${REPO}::::${NEW}`]);
  });

  it("初めての単位では、書いていない側を fallback (KV) から取る", () => {
    const { state } = advancePendingUnit(undefined, { pending: null }, { traffic: NEW_AT_ZERO });
    expect(state.traffic).toBe(NEW_AT_ZERO);
    expect(Object.keys(state.entries)).toEqual([`${REPO}::::${NEW}`]);
  });

  it("2 回目からは fallback を使わず DO の前回の値を使う", () => {
    const first = step(undefined, { traffic: ACTIVE_OLD });
    const { state } = advancePendingUnit(first.state, { pending: null }, { traffic: NEW_AT_ZERO });
    expect(state.traffic).toBe(ACTIVE_OLD);
  });

  it("cloudrun: pending-release が載ったら added、消えたら cleared", () => {
    const base = step(undefined, { pending: null }).state;
    const added = step(base, { pending: pending(NEW, "v0.0.80") });
    expect(added.notices).toEqual([
      {
        repo: REPO,
        change: "added",
        version_id: NEW,
        tag: "v0.0.80",
        pending_source: "pending",
        uploaded_at: "2026-12-17T00:01:00.000Z",
        preview_url: "https://preview.example.workers.dev",
      },
    ]);
    const cleared = step(added.state, { pending: null });
    expect(cleared.notices.map((n) => [n.change, n.version_id])).toEqual([["cleared", NEW]]);
  });

  it("新しい版で上書きされたら古い版は cleared、新しい版は added", () => {
    const base = step(step(undefined, { pending: null }).state, { pending: pending(OLD, "v0.0.79") });
    const next = step(base.state, { pending: pending(NEW, "v0.0.80") });
    expect(next.notices.map((n) => [n.change, n.version_id])).toEqual([
      ["cleared", OLD],
      ["added", NEW],
    ]);
  });

  it("workers: pending 報告 → traffic-report → flip → traffic-report で added と cleared が 1 回ずつ", () => {
    let s = step(undefined, { traffic: ACTIVE_OLD }).state;
    const all: Array<[string, string | undefined]> = [];
    for (const known of [
      { pending: pending(NEW, "v0.2.483") }, // pending-release webhook
      { traffic: NEW_AT_ZERO }, // 直後の traffic-report (pending は DO の前回の値を使う)
      { pending: null }, // flip で pending-release:: を消す (traffic:: ではまだ 0%)
      { traffic: NEW_ACTIVE }, // flip 後の traffic-report
    ]) {
      const r = step(s, known);
      s = r.state;
      for (const n of r.notices) all.push([n.change, n.version_id]);
    }
    expect(all).toEqual([
      ["added", NEW],
      ["cleared", NEW],
    ]);
  });
});

describe("diffPendingEntries", () => {
  it("同じ行なら何も返さない", () => {
    const e = { k: { repo: REPO, version_id: NEW } };
    expect(diffPendingEntries(e, { ...e })).toEqual([]);
  });
});
