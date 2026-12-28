import type { Env } from "./index";
import { parseTaglessRepos } from "./tagless-repos";
import {
  upsertIssue,
  webhookIssueToOrgIssue,
  applyIssueCommentEvent,
  type IssueWebhookPayload,
  type IssueCommentWebhookPayload,
} from "./issue-cache";
import {
  applyProjectsV2Event,
  applyProjectsV2ItemEvent,
  type ProjectsV2WebhookPayload,
  type ProjectsV2ItemWebhookPayload,
} from "./project-cache";
import {
  invalidateIssue as invalidateReleaseCacheIssue,
  invalidateRepoTags,
  invalidateRepoCommits,
  invalidateRepoCompare,
} from "./release-cache";
import { applyPullRequestEvent } from "./pr-map-cache";
import { applyDraftPrEvent } from "./draft-prs";
import { notifyDiscordPrClosed, notifyDiscordCiFailed, notifyDiscordStorePublished, storeVersion } from "./discord";
import { isAutoTagRepo } from "./auto-tag";
import { dispatchTagRelease } from "./tag-release";
import { dispatchCodeSearchIndex, INDEX_REPO } from "./code-search-dispatch";
import {
  markReleasesIndexStale,
  RELEASES_INDEX_KEY,
  RELEASES_INDEX_STORE_SECONDS,
} from "./releases-index-cache";
import { extractRefIssues } from "./release-helpers";
import type { RefsPatchOutcome } from "./releases-index-patch";
import { noteGitHubAuthBroken } from "./github-backoff";
import { refreshReleasesIndex } from "./releases-page";
import {
  runAutoFlipRecheck,
  runAutoFlipFlip,
  runContinuousAutoFlipRecheck,
  type AutoFlipRecheckMessage,
  type AutoFlipFlipMessage,
  type ContinuousAutoFlipRecheckMessage,
} from "./release-wave/auto-flip";
import { broadcastChange } from "./release-wave/webhook";

// Queue 経由で consumer に渡す raw event (Refs #318)。body は署名検証済みの
// raw JSON 文字列をそのまま積む (consumer 側で event 別に parse する)。
export interface WebhookQueueMessage {
  event: string | null;
  body: string;
  delivery: string;
}

/** 同じ queue に流す内部 job (Refs #325)。/releases index の再集計は GitHub
 *  fan-out で 35s かかり得るため、waitUntil (30s 上限) ではなく consumer
 *  (15 分上限) で実行する。 */
export interface ReleasesIndexRefreshMessage {
  kind: "releases-index-refresh";
}

/** DO storage (SoT) → CI_STATUS KV (backup) の async mirror (Refs #409)。
 *  Hub DO の `putReleasesIndexBlob` が write 後に enqueue する。consumer は
 *  Hub から最新 blob を取得し KV に put — drop しても backup が古くなるだけで
 *  reader (= DO 直叩き) には影響しないため best-effort で OK。 */
export interface ReleasesIndexKvBackupMessage {
  kind: "releases-index-kv-backup";
}

export type QueueMessage =
  | WebhookQueueMessage
  | ReleasesIndexRefreshMessage
  | ReleasesIndexKvBackupMessage
  | AutoFlipRecheckMessage
  | AutoFlipFlipMessage
  | ContinuousAutoFlipRecheckMessage;

// Self-reschedule の重複防止 marker (Refs #337)。60s 遅延 job が既に予約済み
// なら積み増さない。KV expirationTtl の最小値 60s に合わせる。
const REKICK_MARKER = "releases:index:rekick-scheduled";

/** stale なのに集計できなかった時の自己再投函 (Refs #337)。queue binding が
 *  無い環境 (dev / test) は no-op — 次の event / page view の enqueue が拾う。 */
async function scheduleReleasesIndexRekick(env: Env): Promise<void> {
  if (!env.WEBHOOK_QUEUE) return;
  if (await env.CI_STATUS.get(REKICK_MARKER)) return;
  await env.CI_STATUS.put(REKICK_MARKER, "1", { expirationTtl: 60 });
  try {
    await env.WEBHOOK_QUEUE.send(
      { kind: "releases-index-refresh" },
      { delaySeconds: 60 },
    );
  } catch { /* 次の event / page view の enqueue に任せる */ }
}

/** /releases の WS reload を発火する (Refs #327/#339)。patch / 集計完了の
 *  「内容が現になった」時だけ呼ぶ。失敗は fail-open (次の reload で追い付く)。 */
async function broadcastReleasesUpdated(hub: DurableObjectStub, repo: string): Promise<void> {
  try {
    await hub.fetch(new Request("http://hub/releases-updated", {
      method: "POST",
      body: JSON.stringify({ repo }),
    }));
  } catch { /* fail-open */ }
}

/** refs patch を Hub DO に委譲する (Refs #341 — blob RMW の直列化)。
 *  hub 到達不能・応答異常は "fallback" 扱いで stale 化 + 全集計に倒す。 */
async function applyRefsPatchViaHub(
  hub: DurableObjectStub,
  repo: string,
  refs: number[],
  headSha: string | null,
): Promise<RefsPatchOutcome> {
  try {
    const res = await hub.fetch(new Request("http://hub/releases-index-apply-refs", {
      method: "POST",
      body: JSON.stringify({ repo, refs, headSha }),
    }));
    if (!res.ok) return "fallback";
    const { outcome } = await res.json<{ outcome: RefsPatchOutcome }>();
    return outcome ?? "fallback";
  } catch {
    return "fallback";
  }
}

/** issues event の blob patch を Hub DO に委譲する (Refs #339/#346)。
 *  `applyRefsPatchViaHub` と同じく res.ok / 応答を検査し、結果を返す:
 *    "patched"  = 1 行以上 closed 化して blob を書いた
 *    "noop"     = 該当行なし (index に出ていない issue) — 正常、何もしない
 *    "degraded" = hub 到達不能 / 非 OK / 応答 parse 失敗 — patch が落ちた疑い。
 *                 caller が loud log + stale 化 fallback に倒す。
 *  従来 (#339) は try/catch fail-open で degraded を無音 skip しており、
 *  webhook は届いているのに blob 反映だけ落ちる無音経路になっていた (#346)。 */
async function applyIssuePatchViaHub(
  hub: DurableObjectStub,
  payload: IssueWebhookPayload,
): Promise<"patched" | "noop" | "degraded"> {
  try {
    const res = await hub.fetch(new Request("http://hub/releases-index-apply-issue", {
      method: "POST",
      body: JSON.stringify(payload),
    }));
    if (!res.ok) return "degraded";
    const { patched } = await res.json<{ patched?: boolean }>();
    if (typeof patched !== "boolean") return "degraded";
    return patched ? "patched" : "noop";
  } catch {
    return "degraded";
  }
}

/** /releases index の stale 化 + refresh job の即時投函 (Refs #327)。
 *  page view を待たずに consumer が再集計を始めるので、WS reload が届く頃には
 *  fresh blob が出来ている。queue binding 無し環境では stale 化のみ (次の
 *  page view の waitUntil fallback が拾う)。enqueue の重複は refresh 側の
 *  lock / fresh recheck が無駄撃ちに落とす。 */
async function staleAndKickReleasesIndex(env: Env, repo: string): Promise<void> {
  await markReleasesIndexStale(env, repo);
  if (env.WEBHOOK_QUEUE) {
    try {
      await env.WEBHOOK_QUEUE.send({ kind: "releases-index-refresh" });
    } catch { /* enqueue 失敗は次の page view の fallback に任せる */ }
  }
}

interface ReleaseWebhookPayload {
  action: string;
  release: {
    tag_name: string;
    id: number;
    published_at?: string | null;
  };
  repository: { full_name: string };
}

interface PushWebhookPayload {
  ref: string;
  // 直接 patch (Refs #339) 用。GitHub の実配信には常に載るが、最小 payload
  // (テスト fixture) でも落ちないよう optional。
  after?: string;
  commits?: Array<{ message: string }>;
  repository: {
    full_name: string;
    default_branch: string;
    // code-search dispatch (Refs #503) 用。private repo は索引対象外なので
    // 送らない判定に使う。最小 payload (テスト fixture) でも落ちないよう optional。
    private?: boolean;
  };
}

interface WorkflowRunPayload {
  action: string;
  workflow_run: {
    id: number;
    name: string;
    head_branch: string;
    status: string;
    conclusion: string | null;
    html_url: string;
    actor: { login: string };
    updated_at: string;
    run_started_at: string;
  };
  repository: {
    full_name: string;
  };
}

interface WorkflowJobPayload {
  action: string;
  workflow_job: {
    id: number;
    run_id: number;
    name: string;
    status: string;
    conclusion: string | null;
    html_url: string;
    started_at: string | null;
    completed_at: string | null;
  };
  repository: {
    full_name: string;
  };
}

interface PullRequestPayload {
  action: string;
  pull_request: {
    number: number;
    merged: boolean;
    merge_commit_sha: string | null;
    base: { ref: string };
    // pr-map patch (Refs #304) 用。GitHub の実配信には常に載るが、optional
    // にして最小 payload (テスト fixture) でも落ちないようにする。title が
    // 無い場合 applyPullRequestEvent は除去のみ行う。
    title?: string;
    body?: string | null;
    draft?: boolean;
    html_url?: string;
    updated_at?: string;
    // draft PR 一覧 (Refs #470) の author 表示用。実配信には常に載る。
    user?: { login?: string };
  };
  repository: {
    full_name: string;
    default_branch: string;
  };
  // Discord PR close 通知 (Refs #441 PR1) の `<verb> by <login>` description 用。
  // GitHub の実配信には常に載るが、最小 payload (テスト fixture) で省略可。
  sender?: { login: string };
}

export interface CIStatus {
  repo: string;
  workflow: string;
  branch: string;
  status: string;
  conclusion: string | null;
  run_id: number;
  run_url: string;
  actor: string;
  updated_at: string;
  started_at: string;
  jobs?: JobStatus[];
}

export interface JobStatus {
  name: string;
  status: string;
  conclusion: string | null;
  url: string;
  started_at: string | null;
  completed_at: string | null;
}

async function verifySignature(
  secret: string,
  body: string,
  signature: string
): Promise<boolean> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  const digest = "sha256=" + Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return signature === digest;
}

export async function handleWebhook(
  request: Request,
  env: Env,
  hub: DurableObjectStub,
  ctx?: ExecutionContext,
): Promise<Response> {
  const signature = request.headers.get("X-Hub-Signature-256");
  if (!signature) {
    return new Response("Missing signature", { status: 401 });
  }

  const body = await request.text();

  const secret = await env.WEBHOOK_SECRET.get();
  const valid = await verifySignature(secret, body, signature);
  if (!valid) {
    return new Response("Invalid signature", { status: 401 });
  }

  const event = request.headers.get("X-GitHub-Event");

  // 受信 event の観測 log (Refs #316)。request log には X-GitHub-Event が
  // 乗らないため、「issues event がどの repo から届いているか」を observability
  // で集計できるようここで 1 行出す。webhook は per-repo 設定なので、Issues
  // event 未購読の repo (= /issues の反映が reconcile 頼みで遅い repo) の特定に
  // 使う。payload の parse 失敗時は repo/action 空のまま log だけ出して続行。
  let logRepo = "";
  let logAction = "";
  try {
    const p = JSON.parse(body) as {
      action?: string;
      repository?: { full_name?: string };
    };
    logRepo = p.repository?.full_name ?? "";
    logAction = p.action ?? "";
  } catch { /* 観測用なので落とさない */ }
  console.log(JSON.stringify({
    msg: "webhook-received",
    event,
    action: logAction,
    repo: logRepo,
    delivery: request.headers.get("X-GitHub-Delivery") ?? "",
  }));

  // Queue 経路 (Refs #318)。GitHub の webhook delivery timeout は 10s で、
  // timeout した delivery は自動再送されない。受信側は署名検証 + enqueue
  // だけ行って即 200 を返し、処理は queue consumer (本 worker の queue handler)
  // が行う。処理失敗は Queues の retry (max_retries) が面倒を見るため、
  // waitUntil 方式 (#319) の「応答後 30s + 喪失 silent」問題も解消する。
  const delivery = request.headers.get("X-GitHub-Delivery") ?? "";
  if (env.WEBHOOK_QUEUE) {
    try {
      await env.WEBHOOK_QUEUE.send({ event, body, delivery });
      return new Response("OK", { status: 200 });
    } catch (err) {
      // send 失敗 (メッセージ 128KB 超 / 一時障害) は下の inline 経路に
      // fallback して取りこぼしを防ぐ。
      console.log(JSON.stringify({
        msg: "webhook-enqueue-failed",
        event,
        repo: logRepo,
        delivery,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }

  // Fallback: queue binding が無い環境 (wrangler dev / test) と enqueue 失敗時。
  // ack-then-process (#319) — 即 200 を返し、処理本体は waitUntil に流す
  // (応答後 30s まで実行が保証される)。処理失敗は log のみ — GitHub への 500 は
  // 再送を引き起こさないため、応答コードで伝える意味がない。
  const work = processWebhookEvent(event, body, env, hub).catch((err) => {
    console.log(JSON.stringify({
      msg: "webhook-process-failed",
      event,
      repo: logRepo,
      error: err instanceof Error ? err.message : String(err),
    }));
  });
  if (ctx) {
    ctx.waitUntil(work);
  } else {
    // test / ctx 非提供の呼び出し元では従来どおり同期処理 (挙動互換)。
    await work;
  }
  return new Response("OK", { status: 200 });
}

// Queue consumer (Refs #318)。wrangler の queues.consumers 設定で本 worker の
// `queue()` handler に配送される。max_concurrency: 1 + batch 逐次処理で
// event の相対順序を概ね保つ (GitHub の配信自体に厳密順序は無い)。失敗 message
// は retry() で Queues の再配送に任せる (max_retries 超過で drop + log 済み)。
export async function consumeWebhookBatch(
  batch: MessageBatch<QueueMessage>,
  env: Env,
): Promise<void> {
  const hub = env.CI_HUB.get(env.CI_HUB.idFromName("singleton"));

  // Event-first (Refs #335): 重い index 再集計 (12〜35s の GitHub fan-out) が
  // 同 batch の webhook event (即時 KV write) を塞がないよう、event を先に
  // 全部処理してから refresh job を最後に 1 回だけ実行する。同 batch に
  // refresh message が複数あってもまとめて 1 回 (残りはまとめて ack)。
  // KV backup (#409) も独立に処理する — DO から read して KV に put するだけで、
  // 失敗しても backup が古くなるだけ (reader は DO のみ見る)。
  const eventMessages: Message<QueueMessage>[] = [];
  const refreshMessages: Message<QueueMessage>[] = [];
  const kvBackupMessages: Message<QueueMessage>[] = [];
  const autoFlipMessages: Message<QueueMessage>[] = [];
  const autoFlipFlipMessages: Message<QueueMessage>[] = [];
  const continuousAutoFlipMessages: Message<QueueMessage>[] = [];
  for (const message of batch.messages) {
    if ("kind" in message.body) {
      if (message.body.kind === "releases-index-refresh") {
        refreshMessages.push(message);
      } else if (message.body.kind === "releases-index-kv-backup") {
        kvBackupMessages.push(message);
      } else if (message.body.kind === "auto-flip-recheck") {
        autoFlipMessages.push(message);
      } else if (message.body.kind === "auto-flip-flip") {
        autoFlipFlipMessages.push(message);
      } else if (message.body.kind === "continuous-auto-flip-recheck") {
        continuousAutoFlipMessages.push(message);
      } else {
        eventMessages.push(message);
      }
    } else {
      eventMessages.push(message);
    }
  }

  for (const message of eventMessages) {
    const { event, body, delivery } = message.body as WebhookQueueMessage;
    try {
      await processWebhookEvent(event, body, env, hub);
      message.ack();
    } catch (err) {
      console.log(JSON.stringify({
        msg: "webhook-process-failed",
        event,
        delivery,
        attempts: message.attempts,
        error: err instanceof Error ? err.message : String(err),
      }));
      message.retry();
    }
  }

  // KV backup (#409): DO から read して KV に put。同 batch に複数積まれていても
  // 最新値で 1 回書けば足り、残りは ack で畳む (debounce 的)。失敗は drop OK。
  if (kvBackupMessages.length > 0) {
    try {
      const res = await hub.fetch(new Request("http://hub/releases-index-read"));
      if (res.ok) {
        const text = await res.text();
        if (text) {
          await env.CI_STATUS.put(RELEASES_INDEX_KEY, text, {
            expirationTtl: RELEASES_INDEX_STORE_SECONDS,
          });
        }
      }
      for (const m of kvBackupMessages) m.ack();
    } catch (err) {
      console.log(JSON.stringify({
        msg: "releases-index-kv-backup-failed",
        attempts: kvBackupMessages[0]?.attempts,
        error: err instanceof Error ? err.message : String(err),
      }));
      // backup は best-effort なので retry はせず ack。失敗が続いても
      // reader (DO 直叩き) は影響を受けない。
      for (const m of kvBackupMessages) m.ack();
    }
  }

  // auto-flip recheck (Refs #481): webhook 到達と切り離した定期再評価。同 batch に
  // 複数積まれていても 1 回だけ実行すれば足りる (runAutoFlipRecheck が必要なら次の
  // tick を再予約する)。best-effort — 失敗しても retry せず ack (ループは
  // runAutoFlipRecheck 内の再予約 / 次の webhook で継続する)。
  if (autoFlipMessages.length > 0) {
    try {
      await runAutoFlipRecheck(env);
    } catch (err) {
      console.log(JSON.stringify({
        msg: "auto-flip-recheck-failed",
        attempts: autoFlipMessages[0]?.attempts,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
    for (const m of autoFlipMessages) m.ack();
  }

  // auto-flip flip (Refs #485): pending-release webhook が載せた「権威版」で flip を
  // 実行する。version を message で運ぶため KV 再読みの stale cache に依存しない。
  // 各 message は別 repo の権威版を持ちうるので 1 本ずつ処理する (最初の 1 本が
  // ready なら armed set を flip して arm を clear し、残りは maybeAutoFlip 側で
  // none に畳まれる = idempotent)。best-effort — 失敗しても retry せず ack。
  for (const message of autoFlipFlipMessages) {
    const { authoritative } = message.body as AutoFlipFlipMessage;
    try {
      const outcome = await runAutoFlipFlip(env, authoritative);
      console.log(JSON.stringify({
        msg: "auto-flip",
        trigger: "queue-flip",
        repo: authoritative.repo,
        outcome,
      }));
      // flip が実際に走ったら開いている /release-wave を live 更新する。
      if (outcome.action === "flipped") await broadcastChange(env);
    } catch (err) {
      console.log(JSON.stringify({
        msg: "auto-flip-flip-failed",
        repo: authoritative.repo,
        attempts: message.attempts,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
    message.ack();
  }

  // 継続 auto-flip の recheck (Refs #507 / #509): compat 更新と Hub DO alarm の tick が
  // 予約した sweep で、pending に残った Auto-tag ON repo を掃き出す。同 batch に複数
  // 積まれていても 1 回で足りるので 1 回だけ走らせて残りは ack で畳む。
  // best-effort — 失敗しても retry せず ack (次の tick が拾う)。
  if (continuousAutoFlipMessages.length > 0) {
    try {
      const outcome = await runContinuousAutoFlipRecheck(env);
      console.log(JSON.stringify({
        msg: "auto-tag-flip",
        trigger: "queue-recheck",
        outcome,
      }));
      // flip が実際に走ったら開いている /release-wave を live 更新する。
      if (outcome.action === "flipped") await broadcastChange(env);
    } catch (err) {
      console.log(JSON.stringify({
        msg: "continuous-auto-flip-recheck-failed",
        attempts: continuousAutoFlipMessages[0]?.attempts,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
    for (const m of continuousAutoFlipMessages) m.ack();
  }

  if (refreshMessages.length === 0) return;
  try {
    const outcome = await refreshReleasesIndex(env);
    // 集計が実際に走った時だけ /releases の WS reload を発火する (Refs #327)。
    if (outcome === "done") {
      await hub.fetch(new Request("http://hub/releases-updated", {
        method: "POST",
        body: JSON.stringify({ repo: "*" }),
      }));
    } else if (outcome !== "fresh") {
      // blob はまだ stale なのに集計できなかった (backoff / lock / empty-skip)。
      // 60s 後の refresh job を自分で再投函して「stale な blob はいつか必ず
      // 集計される」invariant を保つ (Refs #337 — 旧実装はここで ack 捨てして
      // おり、deploy に殺された compute の残 lock に当たると停止していた)。
      await scheduleReleasesIndexRekick(env);
    }
    for (const m of refreshMessages) m.ack();
  } catch (err) {
    // 認証失効なら marker を立てて page banner で operator に知らせる (Refs #334)。
    await noteGitHubAuthBroken(env.CI_STATUS, err);
    console.log(JSON.stringify({
      msg: "releases-index-refresh-failed",
      attempts: refreshMessages[0]?.attempts,
      error: err instanceof Error ? err.message : String(err),
    }));
    for (const m of refreshMessages) m.retry();
  }
}

// Event 処理本体。handleWebhook から waitUntil 経由で呼ばれる (Refs #318)。
async function processWebhookEvent(
  event: string | null,
  body: string,
  env: Env,
  hub: DurableObjectStub,
): Promise<void> {
  if (event === "workflow_run") {
    const payload: WorkflowRunPayload = JSON.parse(body);
    // Route through Hub DO for serialized KV access
    await hub.fetch(new Request("http://hub/update-run", {
      method: "POST",
      body: JSON.stringify({
        run: payload.workflow_run,
        repo: payload.repository.full_name,
      }),
    }));

    // Side channel: detect "deploy completed for a new tag" so the dashboard
    // banner can flag any open `Refs #N` issues that the operator forgot to
    // close. We listen for the **CI** workflow finishing on a tag head_branch
    // (e.g. v0.0.43), not the `Tag Release` workflow itself — Tag Release
    // only pushes the tag, the CI run for that tag is what does
    // `wrangler deploy`. Detecting on Tag Release would deliver the
    // /release-alert-detect ping to the **previous** version's Hub before the
    // new code with the alert routes is live (see issue #51).
    if (
      payload.action === "completed" &&
      payload.workflow_run.name === "CI" &&
      /^v\d/.test(payload.workflow_run.head_branch) &&
      payload.workflow_run.conclusion === "success"
    ) {
      await hub.fetch(new Request("http://hub/release-alert-detect", {
        method: "POST",
        body: JSON.stringify({
          repo: payload.repository.full_name,
          tag: payload.workflow_run.head_branch,  // explicit tag from head_branch
        }),
      }));
    }

    // Discord CI failure 通知 (Refs #455)。完了 + conclusion=failure のみ。
    // PR close と同じ Hub DO storage の webhook URL を共有し、404 lazy heal
    // も同じ infra を通る。token / URL 未設定なら no-op (fail-open)。
    // `cancelled` / `timed_out` / `action_required` は本 issue の scope 外。
    if (
      payload.action === "completed" &&
      payload.workflow_run.conclusion === "failure"
    ) {
      const botToken = env.DISCORD_BOT_TOKEN
        ? await env.DISCORD_BOT_TOKEN.get().catch(() => null)
        : null;
      await notifyDiscordCiFailed(hub, env.CI_STATUS, botToken, {
        repo: payload.repository.full_name,
        workflow: payload.workflow_run.name,
        branch: payload.workflow_run.head_branch,
        conclusion: payload.workflow_run.conclusion,
        actor: payload.workflow_run.actor.login,
        runUrl: payload.workflow_run.html_url,
        runId: payload.workflow_run.id,
        updatedAt: payload.workflow_run.updated_at,
      });
    }

    return;
  }

  if (event === "workflow_job") {
    const payload: WorkflowJobPayload = JSON.parse(body);
    await hub.fetch(new Request("http://hub/update-job", {
      method: "POST",
      body: JSON.stringify({ job: payload.workflow_job }),
    }));
    return;
  }

  // Tagless-repo close-detection trigger. For repos that never cut a release
  // tag (listed in env.TAGLESS_REPOS), a PR merge into the default branch is
  // the closest analog to a release. We fire a `/release-alert-detect-pr` so
  // the Hub can compute open-Refs and surface them on the dashboard banner.
  // Skip silently for repos not on the list — the existing tag flow handles
  // those.
  if (event === "pull_request") {
    const payload: PullRequestPayload = JSON.parse(body);
    const repo = payload.repository.full_name;

    // /issues の関連 PR chip (pr-map cache) を即時 patch する (Refs #304)。
    // merge 判定とは独立に全 action で呼ぶ — opened / edited / reopened /
    // draft flip も chip の表示内容を変えるため。対象外 action や cache
    // 不在は applyPullRequestEvent 側が no-op にする。
    await applyPullRequestEvent(env.CI_STATUS, payload);

    // draft PR stock (cc-webreview の一覧 API 用、Refs #470)。draft flip /
    // close で集合を更新する。分類できない payload は no-op。
    await applyDraftPrEvent(env.CI_STATUS, payload);

    // Discord PR close 通知 (Refs #441 PR1 + PR2 + PR4)。closed action のみ。
    // PR4 で 404 lazy heal を結線: `env.DISCORD_BOT_TOKEN` (Secrets Store
    // binding、optional) + KV `discord:guildId` / `discord:channelName` が
    // 揃っていれば、Discord webhook が 404 (= channel 削除) を返した時に
    // healChannel が新 channel + webhook を再発行 → URL rotate → retry。
    // operator が token + KV settings を投入するまでは null を渡し、heal は
    // skip される (= PR3 以前と同じく log + 諦め)。
    if (payload.action === "closed") {
      const botToken = env.DISCORD_BOT_TOKEN
        ? await env.DISCORD_BOT_TOKEN.get().catch(() => null)
        : null;
      await notifyDiscordPrClosed(hub, env.CI_STATUS, botToken, {
        repo,
        number: payload.pull_request.number,
        title: payload.pull_request.title ?? `PR #${payload.pull_request.number}`,
        url: payload.pull_request.html_url
          ?? `https://github.com/${repo}/pull/${payload.pull_request.number}`,
        merged: payload.pull_request.merged,
        sender: payload.sender?.login ?? "unknown",
        closedAt: payload.pull_request.updated_at ?? new Date().toISOString(),
      });
    }

    const isMergeToDefault =
      payload.action === "closed" &&
      payload.pull_request.merged === true &&
      payload.pull_request.base.ref === payload.repository.default_branch;
    if (isMergeToDefault) {
      // /releases の "Unreleased" ゾーンを即時更新。merge で main HEAD が動き、
      // `<tag>...<defaultBranch>` の compare 内容 (= 直近 merge が参照した
      // open issue) が変わるので、compare + commits cache を flush して 60s
      // TTL を待たずに次ロードで refetch させる。Refs #231。
      const [owner, name] = repo.split("/");
      if (owner && name) {
        await invalidateRepoCompare(env.CI_STATUS, owner, name);
        await invalidateRepoCommits(env.CI_STATUS, owner, name);
      }
      // merge は Unreleased zone / synthetic block の中身を変える。
      // webhook payload (PR title+body の Refs #N) で blob を直接 patch し、
      // 行データは /issues KV から組む — 全集計しない (Refs #339)。
      // patch 不能時のみ従来の stale 化 + 全集計に fallback。
      {
        const [prOwner, prName] = repo.split("/");
        const refs = extractRefIssues(
          `${payload.pull_request.title ?? ""}\n${payload.pull_request.body ?? ""}`,
          prOwner && prName ? { owner: prOwner, name: prName } : undefined,
        );
        const outcome = await applyRefsPatchViaHub(
          hub, repo, refs, payload.pull_request.merge_commit_sha,
        );
        if (outcome === "fallback") await staleAndKickReleasesIndex(env, repo);
      }
      // /issues の merged 紫チップも変わる (pr-map は applyPullRequestEvent で
      // patch 済み) → live reload を発火 (Refs #327)。
      try {
        await hub.fetch(new Request("http://hub/issues-updated", {
          method: "POST",
          body: JSON.stringify({
            repo,
            number: payload.pull_request.number,
            state: "merged",
          }),
        }));
      } catch { /* fail-open */ }
      if (parseTaglessRepos(env.TAGLESS_REPOS).has(repo)) {
        await hub.fetch(new Request("http://hub/release-alert-detect-pr", {
          method: "POST",
          body: JSON.stringify({
            repo,
            prNumber: payload.pull_request.number,
            mergeSha: payload.pull_request.merge_commit_sha,
            defaultBranch: payload.repository.default_branch,
          }),
        }));
      }

      // Auto-tag on merge (Refs #460)。Hub DO に登録された repo であれば、
      // PR merge 直後に `tag-release.yml` を main 上で workflow_dispatch する。
      // 失敗 (token 無し / GitHub API non-2xx / Hub 不達) は log のみで pipeline は
      // 止めない (= Discord 通知と同じ fail-open 方針)。
      if (await isAutoTagRepo(hub, repo)) {
        const result = await dispatchTagRelease(env, repo);
        if (!result.ok) {
          console.log(JSON.stringify({
            msg: "auto-tag-dispatch-failed",
            repo,
            prNumber: payload.pull_request.number,
            status: result.status,
            error: result.error,
          }));
        } else {
          console.log(JSON.stringify({
            msg: "auto-tag-dispatch-ok",
            repo,
            prNumber: payload.pull_request.number,
          }));
        }
      }
    }
    return;
  }

  // /issues SSR page の KV cache (issue-cache.ts) 更新経路。Webhook で来た
  // 個別 issue を upsert する。watermark は意図的に touch しない (配信ミス
  // 時に list-since reconcile が必ず拾うための担保)。Refs #129。
  //
  // Phase 3 (Refs #133): /releases page も release-cache.cachedIssue (60s TTL)
  // で同 issue を別 cache に保持しているため、外部から close された時に
  // release-cache 側も invalidate して /releases の close-status を即時反映する。
  if (event === "issues") {
    const payload: IssueWebhookPayload = JSON.parse(body);
    const issue = webhookIssueToOrgIssue(payload);
    await upsertIssue(env.CI_STATUS, issue);
    const [owner, name] = payload.repository.full_name.split("/");
    if (owner && name) {
      await invalidateReleaseCacheIssue(env.CI_STATUS, owner, name, payload.issue.number);
    }
    // /releases index は webhook payload で直接 patch する (Refs #339)。
    // blob の read-modify-write は Hub DO で直列化する (Refs #341 — 並走
    // consumer の lost update 防止)。broadcast も DO 内で原子的に行われる。
    // 該当行が無い ("noop" = index に出ていない issue) なら index 内容に
    // 影響なし — 何もしない (1h の安全網が答え合わせする)。
    // patch が落ちた ("degraded": hub 到達不能 / 非 OK / parse 失敗) 時は
    // **無音にせず** loud log + stale 化 fallback に倒す (Refs #346)。従来の
    // fail-open は blob 反映漏れを silent に放置し、webhook が動いていない
    // という誤診の原因になっていた。
    const issueOutcome = await applyIssuePatchViaHub(hub, payload);
    if (issueOutcome === "degraded") {
      console.log(JSON.stringify({
        msg: "releases-index-apply-issue-degraded",
        repo: payload.repository.full_name,
        number: payload.issue.number,
        action: payload.action,
      }));
      // blob 反映が落ちた疑い → stale 化 + refresh enqueue で 1h 安全網より
      // 早く整合させる (best-effort、失敗は次の page view が拾う)。
      try { await staleAndKickReleasesIndex(env, payload.repository.full_name); }
      catch { /* best-effort */ }
    }
    // /issues page の live reload trigger (Refs #321)。KV upsert 完了後に
    // broadcast するので、reload 時の SSR read は必ず更新後の KV を見る。
    // 通知失敗は page 側の問題に留まる (次の手動 reload で追い付く) ため
    // fail-open。
    try {
      await hub.fetch(new Request("http://hub/issues-updated", {
        method: "POST",
        body: JSON.stringify({
          repo: payload.repository.full_name,
          number: payload.issue.number,
          state: payload.issue.state,
        }),
      }));
    } catch { /* fail-open */ }
    return;
  }

  // /issues SSR の comment 数表示用。`created` / `deleted` だけ反映、
  // `edited` は無視 (件数変わらない)。cache miss (該当 issue が KV に
  // 居ない) は no-op — 次の reconcile delta が full record で上書きする。
  if (event === "issue_comment") {
    const payload: IssueCommentWebhookPayload = JSON.parse(body);
    await applyIssueCommentEvent(env.CI_STATUS, payload);
    return;
  }

  // /projects SSR の KV cache (project-cache.ts) invalidation 経路。
  // `projects_v2` event = board level (create/close/delete/edit) なので
  //   org list + items 両方 flush。Refs #131。
  if (event === "projects_v2") {
    const payload: ProjectsV2WebhookPayload = JSON.parse(body);
    await applyProjectsV2Event(env.CI_STATUS, payload);
    return;
  }

  // `projects_v2_item` event = 個別 card の add/edit/delete/archive/reorder。
  //   list は不変、該当 org の items cache + issues-page project map を flush。
  if (event === "projects_v2_item") {
    const payload: ProjectsV2ItemWebhookPayload = JSON.parse(body);
    await applyProjectsV2ItemEvent(env.CI_STATUS, payload);
    return;
  }

  // /releases SSR の release-cache.ts (TTL 300s tags) を webhook で flush。
  // 新規 release が publish/edit/delete された時に該当 repo の tag list cache
  // を delete → 次の /releases ロードで refetch。Refs #133。
  if (event === "release") {
    const payload: ReleaseWebhookPayload = JSON.parse(body);
    const [owner, name] = payload.repository.full_name.split("/");
    if (owner && name) {
      await invalidateRepoTags(env.CI_STATUS, owner, name);
    }
    // 社員アプリが Google Play で公開された知らせ (Refs #534)
    const version = payload.action === "published"
      ? storeVersion(payload.repository.full_name, payload.release.tag_name)
      : null;
    if (version) {
      const botToken = env.DISCORD_BOT_TOKEN
        ? await env.DISCORD_BOT_TOKEN.get().catch(() => null)
        : null;
      await notifyDiscordStorePublished(hub, env.CI_STATUS, botToken, {
        version,
        publishedAt: payload.release.published_at ?? new Date().toISOString(),
      });
    }
    return;
  }

  // `push` event は tag push (refs/tags/*) なら tags cache、default branch
  // への push なら commits cache (synthetic-block の HEAD listing 用) を
  // flush する。それ以外の branch push は noop。malformed payload (test fixture
  // 等) も noop して 200 を返す。Refs #133。
  if (event === "push") {
    const payload = JSON.parse(body) as Partial<PushWebhookPayload>;
    const fullName = payload.repository?.full_name;
    const defaultBranch = payload.repository?.default_branch;
    const ref = payload.ref;
    if (fullName && ref) {
      const [owner, name] = fullName.split("/");
      if (owner && name) {
        if (ref.startsWith("refs/tags/")) {
          await invalidateRepoTags(env.CI_STATUS, owner, name);
          // 新 tag は compare が要る唯一のケース — 全集計に任せる (Refs #339)。
          await staleAndKickReleasesIndex(env, fullName);
        } else if (defaultBranch && ref === `refs/heads/${defaultBranch}`) {
          await invalidateRepoCommits(env.CI_STATUS, owner, name);
          // "Unreleased" ゾーンの `<tag>...<defaultBranch>` compare も flush。
          // squash merge は default branch への push として届くので、これで
          // merge 単位の即時反映になる (60s TTL を待たない)。Refs #231。
          await invalidateRepoCompare(env.CI_STATUS, owner, name);
          // commit message の Refs #N で blob を直接 patch (Refs #339)。
          // squash merge では PR event と二重に届くが dedupe で冪等。
          // direct-push repo (PR を経ない) もこの経路で即反映される。
          const refs = new Set<number>();
          for (const c of payload.commits ?? []) {
            for (const n of extractRefIssues(c.message, { owner, name })) refs.add(n);
          }
          const outcome = await applyRefsPatchViaHub(
            hub, fullName, [...refs], payload.after ?? null,
          );
          if (outcome === "fallback") await staleAndKickReleasesIndex(env, fullName);
          // ippoan の public repo の merge (= default branch への push) は
          // semantic code search の索引 (ippoan/code-search-index) を
          // workflow_dispatch で追随させる (Refs #503)。private repo は索引
          // 対象外なので送らない。index repo 自身の merge (インデクサ改修) も
          // 送らない — full-rebuild と concurrency を取り合うだけで、自身の
          // 内容変更は日次 cron が拾う (Refs #505)。連続 merge の重複起動は
          // index 側の concurrency group が畳む。失敗は log のみ (fail-open、
          // auto-tag と同方針)。
          if (
            owner === "ippoan" &&
            payload.repository?.private === false &&
            fullName !== INDEX_REPO
          ) {
            const result = await dispatchCodeSearchIndex(env);
            console.log(JSON.stringify({
              msg: result.ok
                ? "code-search-dispatch-ok"
                : "code-search-dispatch-failed",
              repo: fullName,
              ...(result.ok ? {} : { status: result.status, error: result.error }),
            }));
          }
        }
      }
    }
    return;
  }

  // 未知 event は noop (応答は handleWebhook が常に 200 を返す)。
}

export { verifySignature };
