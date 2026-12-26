import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../../db/client";
import { repoStats, trackingRepos } from "../../db/schema";
import { createTestDbWithTables } from "../../db/test-helper";
import { buildStarBatches } from "./build-star-batches";
import {
  DAILY_STARS_CRONS,
  type DailyStarsEnv,
  MAX_REFETCH_REQUESTS,
  pickStarsPart,
  refetchRoomFor,
  runDailyStars,
  STARS_PARTS,
  starsPartOf,
} from "./daily-stars";
import { fakeObsBinding } from "./test-obs-binding";
import { allFound } from "./test-star-graphql";

vi.mock("../../db/client", () => ({ getDb: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
});

/** tracking_repos の行 (id は 1 始まりの連番) */
const rowsOf = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    repo: `owner${i}/repo${i}`,
  }));

describe("daily-stars を 2 回の cron に分ける", () => {
  it("cron の式から何番目の実行かが分かる (stars 以外の cron は undefined)", () => {
    expect(STARS_PARTS).toBe(2);
    expect(starsPartOf("55 14 * * *")).toBe(1);
    expect(starsPartOf("5 15 * * *")).toBe(2);
    expect(starsPartOf("10 15 * * *")).toBeUndefined();
  });

  it("cloudflare.config.ts の triggers に stars の cron が全部入っている", () => {
    const text = readFileSync(
      path.resolve(__dirname, "../../../cloudflare.config.ts"),
      "utf8",
    );
    const crons = [...text.matchAll(/scheduled\(\{ schedule: "([^"]+)" \}\)/g)];
    expect(crons.map((m) => m[1])).toEqual(
      expect.arrayContaining([...DAILY_STARS_CRONS]),
    );
  });

  it("どのリポもちょうど 1 回の実行に入る", () => {
    const rows = rowsOf(101);
    const parts = [1, 2].map((p) => pickStarsPart(rows, p));
    expect(parts[0].length + parts[1].length).toBe(101);
    const ids = new Set(parts.flat().map((r) => r.id));
    expect(ids.size).toBe(101);
  });

  it("追加・改名・削除があっても、ほかのリポの割り当ては変わらない", () => {
    const before = rowsOf(10);
    // id 3 を改名、id 4 を削除、id 11・12 を追加
    const after = [
      ...before
        .filter((r) => r.id !== 4)
        .map((r) => (r.id === 3 ? { ...r, repo: "renamed/repo" } : r)),
      { id: 11, repo: "new/a" },
      { id: 12, repo: "new/b" },
    ];
    const ids = (rows: { id: number }[], part: number) =>
      pickStarsPart(rows, part).map((r) => r.id);
    expect(ids(after, 1)).toEqual([1, 3, 5, 7, 9, 11]);
    expect(ids(after, 2)).toEqual([2, 6, 8, 10, 12]);
    expect(ids(before, 1)).toEqual([1, 3, 5, 7, 9]);
  });

  it.each([5310, 7500])(
    "追跡 %i 件でも、各実行で取り直しに 6 回以上残る",
    (n) => {
      // 削除で id が飛んでいても偏らないよう、7 件ごとに 1 件抜いた行でも確かめる
      for (const rows of [
        rowsOf(n),
        rowsOf(Math.ceil((n * 7) / 6)).filter((r) => r.id % 7 !== 0),
      ]) {
        for (let part = 1; part <= STARS_PARTS; part++) {
          const batches = buildStarBatches(pickStarsPart(rows, part));
          expect(refetchRoomFor(batches.length)).toBeGreaterThanOrEqual(
            MAX_REFETCH_REQUESTS,
          );
        }
      }
    },
  );

  it("分けないと、追跡 7,500 件では取り直しの余地が残らない", () => {
    expect(refetchRoomFor(buildStarBatches(rowsOf(7500)).length)).toBeLessThan(
      0,
    );
  });

  it("runDailyStars はその回の担当のリポだけを問い合わせ、実行の番号をログと通知に載せる", async () => {
    const { db } = createTestDbWithTables();
    vi.mocked(getDb).mockReturnValue(db);
    await db.insert(trackingRepos).values(
      Array.from({ length: 4 }, (_, i) => ({
        id: i + 1,
        repo: `owner${i + 1}/repo${i + 1}`,
        displayName: `repo${i + 1}`,
      })),
    );
    const queried: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/zen")) return new Response("ok", { status: 200 });
        if (url.includes("api.github.com/graphql")) {
          queried.push(String(init?.body));
          return allFound(init);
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

    const result = await runDailyStars(env, 2);

    expect(queried).toHaveLength(1);
    expect(queried[0]).toContain("owner2");
    expect(queried[0]).toContain("owner4");
    expect(queried[0]).not.toContain("owner1");
    expect(queried[0]).not.toContain("owner3");
    expect(result.inserted).toBe(2);
    expect(await db.select().from(repoStats)).toHaveLength(2);

    const done = logs
      .map((l) => {
        try {
          return JSON.parse(l) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((j) => j?.type === "daily_stars_done");
    expect(done).toMatchObject({ part: "2/2", fetched: 2 });
    expect(String(obsBodies[0].subject)).toContain("daily-stars 2/2");
  });

  it("範囲外の番号では動かない", async () => {
    const env = { DB: {} } as unknown as DailyStarsEnv;
    await expect(runDailyStars(env, 3)).rejects.toThrow(/part/);
  });
});
