import { eq } from "drizzle-orm";
import { getDb } from "../../db/client";
import { repoStats, trackingRepos } from "../../db/schema";
import { queryD1 } from "../d1-wrapper";
import {
  buildStarBatches,
  buildStarSubBatch,
  type StarBatch,
} from "./build-star-batches";
import {
  fetchWithRetry,
  notifyObs,
  type ObsNotifyEnv,
  safeFetch,
} from "./cron-shared";

const GH_GRAPHQL = "https://api.github.com/graphql";
const BATCH_INTERVAL_MS = 200; // GitHub secondary rate limit 回避
/**
 * GitHub は 150 件の問い合わせを RESOURCE_LIMITS_EXCEEDED で打ち切り、バッチのほぼ全件を
 * null で返すことがある。null になった分 (NOT_FOUND 以外) は半分の 75 件ずつで問い合わせ直す。
 */
const REFETCH_CHUNK = 75;
/** 取り直しでも取れなければ、さらに半分に割って問い合わせる回数 (75 → 37/38 の 1 段まで) */
const MAX_REFETCH_SPLITS = 1;
/**
 * 全バッチの後の最後の取り直しで 1 回に問い合わせる件数。75 件でも上限超過になったリポが
 * 混ざるので、分割後の大きさ (38 件) で投げる。
 */
const SWEEP_CHUNK = Math.ceil(REFETCH_CHUNK / 2);
/** 最後の取り直し 1 回の試行回数 (403 なら 60 秒待って 1 回だけ投げ直す) */
const SWEEP_ATTEMPTS = 2;
/** Cloudflare Workers Free の 1 実行あたり subrequest 上限 */
const SUBREQUEST_LIMIT = 50;
/** warm-up の GET /zen */
const WARMUP_SUBREQUESTS = 1;
/**
 * GraphQL の後に必ず使う subrequest。成功時は obs-notify 1 (Service binding の呼び出しも
 * 1 回に数える) + HC ping 1、全バッチ失敗時 (worker.ts) も通知 + HC fail ping の 2 回。
 */
const TAIL_SUBREQUESTS = 2;
/** 後のバッチの再試行 (403 / 5xx / timeout) のために、取り直しでは使わずに空けておく数 */
const RETRY_RESERVE = 5;
/** 1 実行あたりの、バッチの途中でする取り直しの問い合わせ回数の上限 (最後の取り直しは数えない) */
export const MAX_REFETCH_REQUESTS = 6;
/** 本体の問い合わせの試行回数の上限 (fetchWithRetry の既定と同じ) */
const MAX_FETCH_ATTEMPTS = 5;
const HC_BASE = "https://hc-ping.com";
const HC_SLUG = "shirankedo-daily-stars";
/** D1 INSERT のチャンクサイズ。776 行を 50 行ずつにまとめて subrequest 数を抑える。 */
const INSERT_CHUNK = 50;
/**
 * 1 日の取得を 2 回の cron に分ける。Workers Free の subrequest は 1 実行 50 回までで、
 * 追跡数が増えると 1 回の実行では取り直しの余地が無くなるため (追跡 7,500 件で本体だけ 50 回)。
 * 1 番目: UTC 14:55 = JST 23:55 / 2 番目: UTC 15:05 = JST 00:05。どちらも daily-repos (UTC 15:10) より前に
 * 置く (daily-repos は新しいリポの repo_stats を書くので、後に回すと同じ日の行が重なる)。
 * wrangler.jsonc の triggers.crons と同期させる (daily-stars-split.test.ts が確かめる)。
 */
export const DAILY_STARS_CRONS = ["55 14 * * *", "5 15 * * *"] as const;
export const STARS_PARTS = DAILY_STARS_CRONS.length;

/** cron の式が daily-stars の何番目 (1 始まり) の実行か。stars 以外の cron は undefined */
export function starsPartOf(cron: string): number | undefined {
  const i = (DAILY_STARS_CRONS as readonly string[]).indexOf(cron);
  return i === -1 ? undefined : i + 1;
}

/**
 * part 番目 (1 始まり) の実行が取るリポ。tracking_repos.id で振り分けるので、
 * 追加・改名 (id は変わらない)・削除があっても、ほかのリポの担当は変わらず、
 * 片方の実行の失敗や取りこぼしがもう片方の担当に影響しない。
 */
export function pickStarsPart<T extends { id: number }>(
  rows: T[],
  part: number,
): T[] {
  return rows.filter((r) => ((r.id - 1) % STARS_PARTS) + 1 === part);
}

/** バッチ数 batchCount の実行で、準備・本体・後処理・予備を引いて取り直しに回せる subrequest の数 */
export function refetchRoomFor(batchCount: number): number {
  return (
    SUBREQUEST_LIMIT -
    WARMUP_SUBREQUESTS -
    batchCount -
    TAIL_SUBREQUESTS -
    RETRY_RESERVE
  );
}

/**
 * runDailyStars が利用する env binding。`src/env.d.ts` の `cloudflare:workers`
 * env から DB を、cron 用 secret は本ファイルで個別宣言（main の env.d.ts に
 * 余計な type を増やさず、scope を cron 内に閉じる方針）。観測性通知の binding と
 * 合言葉は 3 cron 共通の ObsNotifyEnv (cron-shared.ts) にまとめている。
 *
 * `DAILY_STARS_ENABLED !== "true"` のときは dry-run（D1 INSERT・通知・ping
 * を全スキップ）。本番並走時のデータ重複を避ける安全装置。
 */
export interface DailyStarsEnv extends ObsNotifyEnv {
  DB: D1Database;
  GITHUB_TOKEN: string;
  HC_PING_KEY?: string;
  DAILY_STARS_ENABLED?: string;
}

interface StarRow {
  repo: string;
  stars: number;
}

interface RenameRow {
  from: string;
  to: string;
}

interface RefetchStats {
  /** 取り直しの問い合わせ回数 (= 増えた subrequest 数) */
  requests: number;
  /** 取り直しで取れた件数 */
  recovered: number;
  /** 取り直しても取れなかった件数 (回数の上限で取り直せなかった分を含む) */
  unrecovered: number;
}

interface BatchResult {
  stars: StarRow[];
  renames: RenameRow[];
  /** NOT_FOUND (削除・改名で見つからない) で取れなかった件数 */
  notFound: number;
  refetch: RefetchStats;
  /** 取り直しても取れなかったエイリアス (refetch.unrecovered 件)。最後の取り直しに回す */
  leftover: string[];
}

/**
 * 1 実行の subrequest の台帳。全バッチが 1 つを共有し、GraphQL を投げるたびに used を増やす。
 * 本体の再試行と取り直しは、後に要る分 (pending) を残せる範囲に抑えて上限 50 回を超えない。
 * 残りのバッチを 1 回ずつ投げられる前提なので、成り立つのは 1 実行のバッチ数 47 まで
 * (2 回に分けているので追跡 約 14,000 件まで)。
 */
export interface SubrequestBudget {
  /** この実行で使った数 (warm-up と、再試行・取り直しを含む GraphQL の問い合わせ) */
  used: number;
  /** いまのバッチの後に必ず使う数 (残りのバッチ 1 回ずつ + 通知 + HC ping) */
  pending: number;
  /** 取り直しの残り回数 (1 実行で MAX_REFETCH_REQUESTS まで) */
  refetchLeft: number;
}

interface StarsResponse {
  data?: Record<
    string,
    { nameWithOwner: string; stargazerCount: number } | null
  > | null;
  errors?: { type?: string; path?: (string | number)[]; message: string }[];
}

/**
 * 取り直しを 1 回投げてよいか。投げた後も、後に要る分と再試行の予備を残して上限に収まるときだけ許す。
 */
export function canRefetch(budget: SubrequestBudget): boolean {
  return (
    budget.refetchLeft > 0 &&
    budget.used + 1 + budget.pending + RETRY_RESERVE <= SUBREQUEST_LIMIT
  );
}

/** 本体の問い合わせに使ってよい試行回数。後に要る分を残し、少なくとも 1 回は投げる */
function mainAttemptsFor(budget: SubrequestBudget): number {
  const spare = SUBREQUEST_LIMIT - budget.used - budget.pending;
  return Math.max(1, Math.min(MAX_FETCH_ATTEMPTS, spare));
}

/** GraphQL を投げて JSON を返す (試行ごとに台帳を 1 増やす)。本文が JSON として読めなければ null */
async function requestStars(
  batch: StarBatch,
  token: string,
  budget: SubrequestBudget,
  maxAttempts: number,
): Promise<StarsResponse | null> {
  // retry policy は cron-shared.fetchWithRetry に集約 (3 cron 横断で共有)。
  // 5xx / 403 secondary rate limit / 401 一過性 auth / timeout を吸収。
  const res = await fetchWithRetry(
    GH_GRAPHQL,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "shirankedo-daily-stars/1.0",
      },
      body: JSON.stringify({ query: batch.query }),
    },
    {
      label: "GitHub GraphQL",
      context: `batch=${batch.batchIndex}`,
      maxAttempts,
      onAttempt: () => {
        budget.used += 1;
      },
    },
  );
  // 5/7 検証 7th: response body 途中切断で SyntaxError → batch スキップで完走。
  let json: StarsResponse;
  try {
    const text = await res.text();
    json = JSON.parse(text);
  } catch (e) {
    console.log(
      JSON.stringify({
        type: "graphql_parse_fail",
        batch: batch.batchIndex,
        error: String(e).substring(0, 200),
      }),
    );
    return null;
  }
  if (json.errors?.length) {
    // partial errors も data があれば続行
    console.log(
      JSON.stringify({
        type: "graphql_partial_error",
        batch: batch.batchIndex,
        queried: Object.keys(batch.repoMap).length,
        error_count: json.errors.length,
        errors: json.errors.slice(0, 3),
      }),
    );
  }
  return json;
}

/**
 * 応答から star 数と rename を読み取る。missing は data が null (または応答に無い) で、NOT_FOUND
 * (削除・改名で見つからないリポ) でもないエイリアス = 取り直す候補。理由は問わない
 * (RESOURCE_LIMITS_EXCEEDED、問い合わせ全体の時間切れ等)。
 */
function readStars(batch: StarBatch, json: StarsResponse) {
  const data = json.data ?? {};
  const notFoundAliases = new Set(
    (json.errors ?? [])
      .filter((e) => e.type === "NOT_FOUND")
      .map((e) => e.path?.[0]),
  );
  const stars: StarRow[] = [];
  const renames: RenameRow[] = [];
  const missing: string[] = [];
  let notFound = 0;
  for (const [alias, original] of Object.entries(batch.repoMap)) {
    const repo = data[alias];
    if (!repo?.nameWithOwner) {
      if (notFoundAliases.has(alias)) notFound += 1;
      else missing.push(alias);
      continue;
    }
    stars.push({ repo: repo.nameWithOwner, stars: repo.stargazerCount });
    if (original !== repo.nameWithOwner) {
      renames.push({ from: original, to: repo.nameWithOwner });
    }
  }
  return { stars, renames, missing, notFound };
}

export async function fetchBatch(
  batch: StarBatch,
  token: string,
  budget: SubrequestBudget = {
    used: 0,
    pending: 0,
    refetchLeft: MAX_REFETCH_REQUESTS,
  },
): Promise<BatchResult> {
  const refetch: RefetchStats = { requests: 0, recovered: 0, unrecovered: 0 };
  const json = await requestStars(
    batch,
    token,
    budget,
    mainAttemptsFor(budget),
  );
  // 本文が JSON として読めなければ (途中切れ等)、全件を取り直しの候補にする
  const first = json
    ? readStars(batch, json)
    : {
        stars: [],
        renames: [],
        missing: Object.keys(batch.repoMap),
        notFound: 0,
      };
  let notFound = first.notFound;
  if (first.missing.length === 0) {
    return {
      stars: first.stars,
      renames: first.renames,
      notFound,
      refetch,
      leftover: [],
    };
  }

  // null になった分だけ、小さい問い合わせで取り直す。取り直しでも取れなければ半分に割る
  // (MAX_REFETCH_SPLITS 段まで)。問い合わせ 1 回 = subrequest 1 回にするため fetchWithRetry の
  // 再試行はせず (maxAttempts 1)、回数は 1 実行で共有する台帳で抑える (canRefetch)。
  // 取れなかった分は unrecovered に数えて表に出す。
  const stars = [...first.stars];
  const renames = [...first.renames];
  const leftover: string[] = [];
  const queue: { aliases: string[]; splits: number }[] = [];
  for (let i = 0; i < first.missing.length; i += REFETCH_CHUNK) {
    queue.push({
      aliases: first.missing.slice(i, i + REFETCH_CHUNK),
      splits: 0,
    });
  }
  for (let job = queue.shift(); job; job = queue.shift()) {
    if (!canRefetch(budget)) {
      leftover.push(...job.aliases);
      continue;
    }
    budget.refetchLeft -= 1;
    refetch.requests += 1;
    await new Promise((r) => setTimeout(r, BATCH_INTERVAL_MS));
    const sub = buildStarSubBatch(batch, job.aliases);
    let res: StarsResponse | null = null;
    try {
      res = await requestStars(sub, token, budget, 1);
    } catch (e) {
      console.log(
        JSON.stringify({
          type: "graphql_refetch_failed",
          batch: batch.batchIndex,
          queried: job.aliases.length,
          error: String(e).substring(0, 200),
        }),
      );
    }
    if (!res) {
      leftover.push(...job.aliases);
      continue;
    }
    const got = readStars(sub, res);
    stars.push(...got.stars);
    renames.push(...got.renames);
    notFound += got.notFound;
    refetch.recovered += got.stars.length;
    if (got.missing.length > 1 && job.splits < MAX_REFETCH_SPLITS) {
      const half = Math.ceil(got.missing.length / 2);
      queue.push(
        { aliases: got.missing.slice(0, half), splits: job.splits + 1 },
        { aliases: got.missing.slice(half), splits: job.splits + 1 },
      );
    } else {
      leftover.push(...got.missing);
    }
  }
  refetch.unrecovered = leftover.length;
  console.log(
    JSON.stringify({
      type: "graphql_refetch",
      batch: batch.batchIndex,
      missing: first.missing.length,
      requests: refetch.requests,
      recovered: refetch.recovered,
      unrecovered: refetch.unrecovered,
      refetch_left: budget.refetchLeft,
      subrequests_used: budget.used,
    }),
  );
  return { stars, renames, notFound, refetch, leftover };
}

/**
 * 全バッチの後に、取り直しでも取れなかった分をもう一度だけ取る。
 * 途中の取り直しは待たずに 1 回しか投げないので、直前の重い問い合わせで GitHub の 403
 * (secondary rate limit) に当たると丸ごと落ち、回数の上限の後に落ちたバッチは 1 度も
 * 取り直せない。最後なら 403 の待ちが明けていて、残りの subrequest も全部使える。
 * 投げ直しても HTTP エラーなら、待ち続けて cron の 15 分を使い切らないよう、そこで打ち切る。
 */
async function sweepLeftovers(
  leftovers: StarBatch[],
  token: string,
  budget: SubrequestBudget,
): Promise<BatchResult> {
  const refetch: RefetchStats = { requests: 0, recovered: 0, unrecovered: 0 };
  const stars: StarRow[] = [];
  const renames: RenameRow[] = [];
  const leftover: string[] = [];
  let notFound = 0;
  let stopped = false;
  for (const batch of leftovers) {
    const aliases = Object.keys(batch.repoMap);
    for (let i = 0; i < aliases.length; i += SWEEP_CHUNK) {
      const chunk = aliases.slice(i, i + SWEEP_CHUNK);
      const spare = SUBREQUEST_LIMIT - budget.used - budget.pending;
      if (stopped || spare < 1) {
        leftover.push(...chunk);
        continue;
      }
      refetch.requests += 1;
      await new Promise((r) => setTimeout(r, BATCH_INTERVAL_MS));
      const sub = buildStarSubBatch(batch, chunk);
      let res: StarsResponse | null = null;
      try {
        res = await requestStars(
          sub,
          token,
          budget,
          Math.min(SWEEP_ATTEMPTS, spare),
        );
      } catch (e) {
        stopped = true;
        console.log(
          JSON.stringify({
            type: "graphql_sweep_failed",
            batch: batch.batchIndex,
            queried: chunk.length,
            error: String(e).substring(0, 200),
          }),
        );
      }
      if (!res) {
        leftover.push(...chunk);
        continue;
      }
      const got = readStars(sub, res);
      stars.push(...got.stars);
      renames.push(...got.renames);
      notFound += got.notFound;
      refetch.recovered += got.stars.length;
      leftover.push(...got.missing);
    }
  }
  refetch.unrecovered = leftover.length;
  console.log(
    JSON.stringify({
      type: "graphql_sweep",
      requests: refetch.requests,
      recovered: refetch.recovered,
      unrecovered: refetch.unrecovered,
      subrequests_used: budget.used,
    }),
  );
  return { stars, renames, notFound, refetch, leftover };
}

/** Healthchecks ping（成功・失敗両方の経路で使う、非ブロッキング前提）。 */
export async function pingHealthchecks(
  pingKey: string,
  ok: boolean,
  body?: string,
): Promise<{ ok: boolean; error?: string }> {
  const url = `${HC_BASE}/${pingKey}/${HC_SLUG}${ok ? "" : "/fail"}`;
  return safeFetch(url, { method: "POST", body: body ?? "" });
}

/**
 * GitHub の rename 検出結果を tracking_repos に反映する。
 *
 * 設計判断 (#net-task: rename 反映):
 * - tracking_repos のみ UPDATE。repo_stats は旧名で履歴を残す
 *   （次回 cron 以降は新名で蓄積される）。
 * - UNIQUE 制約衝突 (新名 row が既存) なら旧名を DELETE（孤児）。GitHub 側で
 *   既に新名 repository が存在するケース。
 * - dry-run 時は何もせず skipped 扱い。
 *
 * 戻り値の applied / skipped は obs-notify summary に反映して履歴を残す。
 */
export async function applyRenames(
  db: ReturnType<typeof getDb>,
  renames: RenameRow[],
  dryRun: boolean,
): Promise<{ applied: number; skipped: number; errors: number }> {
  if (dryRun || renames.length === 0) {
    return { applied: 0, skipped: renames.length, errors: 0 };
  }

  let applied = 0;
  let skipped = 0;
  let errors = 0;

  for (const { from, to } of renames) {
    if (from === to) {
      skipped++;
      continue;
    }
    try {
      const existing = await db
        .select({ repo: trackingRepos.repo })
        .from(trackingRepos)
        .where(eq(trackingRepos.repo, to))
        .limit(1);
      if (existing.length > 0) {
        // 新名 row が既存 → 旧名 row を孤児として削除
        await db.delete(trackingRepos).where(eq(trackingRepos.repo, from));
      } else {
        await db
          .update(trackingRepos)
          .set({ repo: to })
          .where(eq(trackingRepos.repo, from));
      }
      applied++;
    } catch (e) {
      errors++;
      console.log(
        JSON.stringify({
          type: "daily_stars_rename_failed",
          from,
          to,
          error: String(e),
        }),
      );
    }
  }

  return { applied, skipped, errors };
}

/**
 * GraphQL POST 前に軽量な GET /zen を 1 回叩いて egress 経路をウォームアップ。
 * 5/7 cron context での連続 5xx 切り分け用。 失敗時も本処理に進む (catch 握り潰し)。
 */
async function warmUpEgress(env: DailyStarsEnv): Promise<void> {
  const t0 = Date.now();
  try {
    const res = await fetch("https://api.github.com/zen", {
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        "User-Agent": "shirankedo-daily-stars/warmup",
      },
    });
    console.log(
      JSON.stringify({
        type: "warmup_done",
        status: res.status,
        duration_ms: Date.now() - t0,
      }),
    );
  } catch (e) {
    console.log(
      JSON.stringify({
        type: "warmup_fail",
        error: String(e),
        duration_ms: Date.now() - t0,
      }),
    );
  }
}

/**
 * Cron Trigger 本体: tracking_repos のうち part 番目 (1 始まり) の担当分 → GraphQL star fetch
 * → repo_stats bulk INSERT
 */
export async function runDailyStars(
  env: DailyStarsEnv,
  part: number,
): Promise<{
  inserted: number;
  renamed: number;
  renamesApplied: number;
  renamesSkipped: number;
  durationMs: number;
  dryRun: boolean;
}> {
  if (!Number.isInteger(part) || part < 1 || part > STARS_PARTS) {
    throw new Error(
      `daily-stars: part must be 1..${STARS_PARTS} (got ${part})`,
    );
  }
  const label = `${part}/${STARS_PARTS}`;
  const start = Date.now();
  const dryRun = env.DAILY_STARS_ENABLED !== "true";
  const db = getDb(env.DB);

  // 0. warm-up fetch: 5/7 検証 — cron context での最初の egress fetch が CF
  //    proxy に弾かれる仮説の対策。 GET /zen は軽量、 失敗しても本処理に進む。
  await warmUpEgress(env);

  // 1. tracking_repos 取得 (D1 binding の呼び出しは subrequest に数えない)
  const allRepos = await queryD1("daily_stars.tracking_repos.select", () =>
    db
      .select({ id: trackingRepos.id, repo: trackingRepos.repo })
      .from(trackingRepos),
  );
  const repos = pickStarsPart(allRepos, part);
  console.log(
    JSON.stringify({
      type: "daily_stars_start",
      part: label,
      tracking_count: repos.length,
      tracking_total: allRepos.length,
      dry_run: dryRun,
    }),
  );

  // 2. バッチ作成
  const batches = buildStarBatches(repos);
  const budget: SubrequestBudget = {
    used: WARMUP_SUBREQUESTS,
    pending: 0,
    refetchLeft: MAX_REFETCH_REQUESTS,
  };

  // 3. 順次 fetch（GitHub secondary rate limit 回避のため間隔を空ける）
  const allStars: StarRow[] = [];
  const allRenames: RenameRow[] = [];
  const failedBatches: number[] = [];
  /** 落ちた batch に入っていたリポ数 */
  let failedBatchRepos = 0;
  let notFound = 0;
  const refetch: RefetchStats = { requests: 0, recovered: 0, unrecovered: 0 };
  const leftovers: StarBatch[] = [];
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    budget.pending = batches.length - i - 1 + TAIL_SUBREQUESTS;
    // retry を尽くしても落ちた 1 batch で全日データ (~2700件) を失わないよう、
    // 該当 batch だけ skip して継続する (parse-fail 経路と同じ graceful 思想)。
    // skip は後段の obs-notify warning で必ず表に出す (silent truncation 禁止)。
    try {
      const result = await fetchBatch(batch, env.GITHUB_TOKEN, budget);
      allStars.push(...result.stars);
      allRenames.push(...result.renames);
      notFound += result.notFound;
      refetch.requests += result.refetch.requests;
      refetch.recovered += result.refetch.recovered;
      if (result.leftover.length) {
        leftovers.push(buildStarSubBatch(batch, result.leftover));
      }
    } catch (e) {
      failedBatches.push(batch.batchIndex);
      failedBatchRepos += Object.keys(batch.repoMap).length;
      console.log(
        JSON.stringify({
          type: "batch_skipped",
          batch: batch.batchIndex,
          error: String(e).substring(0, 200),
        }),
      );
    }
    if (i < batches.length - 1) {
      await new Promise((r) => setTimeout(r, BATCH_INTERVAL_MS));
    }
  }

  if (leftovers.length) {
    budget.pending = TAIL_SUBREQUESTS;
    const swept = await sweepLeftovers(leftovers, env.GITHUB_TOKEN, budget);
    allStars.push(...swept.stars);
    allRenames.push(...swept.renames);
    notFound += swept.notFound;
    refetch.requests += swept.refetch.requests;
    refetch.recovered += swept.refetch.recovered;
    refetch.unrecovered = swept.refetch.unrecovered;
  }

  // 全 batch が落ちたケース (例: token 失効 / GitHub 全断) は graceful skip で
  // 握り潰さず従来どおり throw する。worker.ts の catch → logCronError +
  // HC fail ping (DOWN 通知) に乗せ、部分欠損 (warning) と区別して loud に出す。
  if (batches.length > 0 && failedBatches.length === batches.length) {
    throw new Error(
      `daily-stars ${label}: all ${batches.length} batches failed (GitHub auth/outage の疑い)`,
    );
  }

  // 4. D1 bulk INSERT（dry-run 時はスキップ）
  // subrequest 削減のため `db.batch([...])` で複数 statement を 1 リクエストに集約。
  // - chunk size 50 の理由: 1 statement あたり 50 行 × 2 カラム = 100 params で
  //   SQLITE_MAX_VARIABLE_NUMBER=100 上限ピッタリ。これ以上は params 超過で失敗する。
  // - 2068 リポなら ~42 statements を 1 batch 呼び出しに集約 → subrequest 1 のみ消費。
  let inserted = 0;
  if (!dryRun) {
    // drizzle d1 の `db.batch()` は readonly tuple `[BatchItem, ...BatchItem[]]` を
    // 要求するため、動的構築のリストを Parameters 型で受ける。
    type BatchInput = Parameters<typeof db.batch>[0];
    const stmts: BatchInput = [] as unknown as BatchInput;
    for (let i = 0; i < allStars.length; i += INSERT_CHUNK) {
      const chunk = allStars.slice(i, i + INSERT_CHUNK);
      (stmts as unknown as unknown[]).push(db.insert(repoStats).values(chunk));
    }
    if ((stmts as unknown as unknown[]).length > 0) {
      await queryD1("daily_stars.repo_stats.insert_batch", () =>
        db.batch(stmts),
      );
      inserted = allStars.length;
    }
  }

  // 4.5. rename 適用（tracking_repos のみ UPDATE。repo_stats は履歴保持）
  const renameResult = await queryD1(
    "daily_stars.tracking_repos.rename_apply",
    () => applyRenames(db, allRenames, dryRun),
  );

  const durationMs = Date.now() - start;
  const failedNote = failedBatches.length
    ? ` / ⚠ skipped_batches=${failedBatches.length} (${failedBatches.join(",")})`
    : "";
  const refetchNote =
    refetch.requests || refetch.unrecovered
      ? ` / refetch=${refetch.requests} recovered=${refetch.recovered}${refetch.unrecovered ? ` / ⚠ unrecovered=${refetch.unrecovered}` : ""}`
      : "";
  const summary = `daily-stars ${label}${dryRun ? " (dry-run)" : ""}: ${allStars.length} stars / ${allRenames.length} renames (applied=${renameResult.applied} skipped=${renameResult.skipped} errors=${renameResult.errors}) / ${(durationMs / 1000).toFixed(1)}s${failedNote}${refetchNote}`;
  // この回の担当件数 (tracking_count) = fetched + not_found + skipped_repos (黙って消える分を作らない)
  console.log(
    JSON.stringify({
      type: "daily_stars_done",
      part: label,
      fetched: allStars.length,
      inserted,
      not_found: notFound,
      renamed: allRenames.length,
      renames_applied: renameResult.applied,
      renames_skipped: renameResult.skipped,
      renames_errors: renameResult.errors,
      skipped_batches: failedBatches.length,
      // 取りこぼし = 落ちた batch のリポ + 取り直しても取れなかったリポ
      skipped_repos: failedBatchRepos + refetch.unrecovered,
      refetch_requests: refetch.requests,
      refetch_recovered: refetch.recovered,
      refetch_unrecovered: refetch.unrecovered,
      // warm-up と GraphQL (再試行・取り直し込み) の数。この後に通知と HC ping の 2 回が足される
      subrequests_used: budget.used,
      duration_ms: durationMs,
      dry_run: dryRun,
    }),
  );

  // 5. 観測性通知（dry-run 時はスキップ、observability-tail の obs-notify 経由 / 欠損が無ければ info、あれば warning）
  if (!dryRun && env.N8N_WEBHOOK_SECRET) {
    let summaryText = summary;
    if (allRenames.length) {
      const lines = allRenames.slice(0, 10).map((r) => `- ${r.from} → ${r.to}`);
      summaryText += `\nリネーム検知 (適用 ${renameResult.applied} / 失敗 ${renameResult.errors}):\n${lines.join("\n")}`;
    }
    // 一部 batch を skip した日・取り直しても取れなかったリポがある日は info で
    // 埋もれさせず warning に上げる (朝確認すべき部分欠損。欠けが無ければ info)。
    const losses: string[] = [];
    if (failedBatches.length) losses.push(`${failedBatches.length} batch skip`);
    if (refetch.unrecovered)
      losses.push(`取り直し失敗 ${refetch.unrecovered} 件`);
    const hasFailed = losses.length > 0;
    const r = await notifyObs(env.OBS, env.N8N_WEBHOOK_SECRET, {
      severity: hasFailed ? "warning" : "info",
      subject: hasFailed
        ? `⚠ shirankedo daily-stars ${label} 部分欠損 (${allStars.length}件取得 / ${losses.join(" / ")})`
        : `✅ shirankedo daily-stars ${label} 完了 (${allStars.length}件 / ${(durationMs / 1000).toFixed(1)}s)`,
      summary: summaryText,
    });
    if (!r.ok) {
      console.log(
        JSON.stringify({ type: "obs_notify_failed", error: r.error }),
      );
    }
  }

  // 6. Healthchecks 成功 ping（dry-run 時はスキップ）
  if (!dryRun && env.HC_PING_KEY) {
    const r = await pingHealthchecks(env.HC_PING_KEY, true, summary);
    if (!r.ok) {
      console.log(JSON.stringify({ type: "hc_ping_failed", error: r.error }));
    }
  }

  return {
    inserted,
    renamed: allRenames.length,
    renamesApplied: renameResult.applied,
    renamesSkipped: renameResult.skipped,
    durationMs,
    dryRun,
  };
}
