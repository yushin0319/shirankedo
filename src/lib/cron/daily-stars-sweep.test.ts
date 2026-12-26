import { afterEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../../db/client";
import { repoStats, trackingRepos } from "../../db/schema";
import { createTestDbWithTables } from "../../db/test-helper";
import { type DailyStarsEnv, runDailyStars } from "./daily-stars";
import { fakeObsBinding } from "./test-obs-binding";
import { aliasesOf, allFound, allLimited } from "./test-star-graphql";

vi.mock("../../db/client", () => ({ getDb: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const rateLimited = () => new Response("secondary rate limit", { status: 403 });

/**
 * 1 番目の実行の担当 (id が奇数) を n 件入れて runDailyStars を最後まで走らせる。
 * respond は GraphQL の問い合わせごとに呼ばれる (call は 1 始まり)。
 */
async function run(
  n: number,
  respond: (aliases: string[], call: number, init?: RequestInit) => Response,
) {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { db } = createTestDbWithTables();
  vi.mocked(getDb).mockReturnValue(db);
  const rows = Array.from({ length: n }, (_, i) => ({
    id: 2 * i + 1,
    repo: `owner${i}/repo${i}`,
    displayName: `repo${i}`,
  }));
  for (let i = 0; i < rows.length; i += 100) {
    await db.insert(trackingRepos).values(rows.slice(i, i + 100));
  }

  const calls: string[][] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/zen")) return new Response("ok", { status: 200 });
      if (url.includes("api.github.com/graphql")) {
        const aliases = aliasesOf(init);
        calls.push(aliases);
        return respond(aliases, calls.length, init);
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  );
  const logs: string[] = [];
  vi.spyOn(console, "log").mockImplementation((msg: unknown) => {
    logs.push(String(msg));
  });
  const obsBodies: Record<string, unknown>[] = [];
  const env: DailyStarsEnv = {
    DB: db as unknown as D1Database,
    GITHUB_TOKEN: "TOKEN",
    DAILY_STARS_ENABLED: "true",
    N8N_WEBHOOK_SECRET: "secret",
    OBS: fakeObsBinding(obsBodies).binding,
  };

  let settled = false;
  const promise = runDailyStars(env, 1).finally(() => {
    settled = true;
  });
  while (!settled) await vi.advanceTimersByTimeAsync(1000);
  const result = await promise;

  const done = logs
    .map((l) => {
      try {
        return JSON.parse(l) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .find((j) => j?.type === "daily_stars_done") as Record<string, number>;
  const saved = await db.select().from(repoStats);
  return { calls, done, obsBodies, result, saved };
}

describe("取り直しでも取れなかった分を、全バッチの後にもう一度取る", () => {
  it("取り直しが 403 で弾かれても、最後にもう一度取って全件そろう", async () => {
    // 300 件 = 2 バッチ。batch 0 の本体が上限超過 → 取り直し 2 回とも 403 → batch 1 → 最後の取り直し
    const { calls, done, obsBodies, saved } = await run(
      300,
      (aliases, call) => {
        if (call === 1) return allLimited(aliases);
        if (call === 2 || call === 3) return rateLimited();
        return allFound({ body: bodyOf(aliases) });
      },
    );

    // 本体 2 + 取り直し 2 + 最後の取り直し (150 件を 38 件ずつ) 4
    expect(calls).toHaveLength(8);
    expect(calls.slice(4).map((c) => c.length)).toEqual([38, 38, 38, 36]);
    expect(new Set(saved.map((s) => s.repo)).size).toBe(300);
    expect(saved).toHaveLength(300);
    expect(done).toMatchObject({
      fetched: 300,
      skipped_repos: 0,
      refetch_unrecovered: 0,
      refetch_recovered: 150,
    });
    expect(obsBodies[0].severity).toBe("info");
  }, 30000);

  it("途中の取り直し 6 回を使い切った後に落ちたバッチも、最後に取る", async () => {
    // 750 件 = 5 バッチ。75 件より大きい問い合わせが 4 バッチで落ちる → 取り直しは 8 回要るが途中では 6 回まで
    const { calls, done, saved } = await run(750, (aliases) =>
      aliases.length > 75 && !aliases.includes("r0")
        ? allLimited(aliases)
        : allFound({ body: bodyOf(aliases) }),
    );

    // 本体 5 + 途中の取り直し 6 + 最後の取り直し 4
    expect(calls).toHaveLength(15);
    expect(saved).toHaveLength(750);
    expect(done).toMatchObject({ skipped_repos: 0, refetch_unrecovered: 0 });
  }, 30000);

  it("最後の取り直しも 403 が続けば 1 回だけ待って打ち切り、残りを取りこぼしに数える", async () => {
    const { calls, done, obsBodies } = await run(300, (aliases, call) => {
      if (call === 1) return allLimited(aliases);
      if (call === 4) return allFound({ body: bodyOf(aliases) });
      return rateLimited();
    });

    // 本体 2 + 取り直し 2 + 最後の取り直し 1 件目の 2 回 (403 → 60 秒待って 403)
    expect(calls).toHaveLength(6);
    expect(done).toMatchObject({
      fetched: 150,
      skipped_repos: 150,
      refetch_unrecovered: 150,
    });
    expect(done.fetched + done.not_found + done.skipped_repos).toBe(300);
    expect(obsBodies[0].severity).toBe("warning");
  }, 30000);

  it("何度落ちても、通知と HC ping を含めて 1 実行 50 回を超えない", async () => {
    // 1 回の実行の担当 3,750 件 (追跡 7,500 件) = 25 バッチが全部落ち続ける
    const { calls, done } = await run(3750, (aliases) => allLimited(aliases));

    // warm-up 1 + GraphQL + 通知 1 + HC ping 1
    expect(1 + calls.length + 2).toBeLessThanOrEqual(50);
    expect(done.subrequests_used).toBe(1 + calls.length);
    expect(done.skipped_repos).toBe(3750);
  }, 30000);
});

/** allFound は問い合わせの本文から owner/name を読むので、エイリアスから本文を組み立てる */
function bodyOf(aliases: string[]): string {
  const query = aliases
    .map((a) => {
      const i = a.slice(1);
      return `${a}: repository(owner: "owner${i}", name: "repo${i}") { nameWithOwner stargazerCount }`;
    })
    .join(" ");
  return JSON.stringify({ query: `{${query}}` });
}
