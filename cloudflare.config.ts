import { bindings, defineConfig, triggers } from "cf/config";

// Sentry のリリース番号。deploy.yml だけが渡す。設定はビルドのときに読まれるので、ビルドのステップに渡す
const sentryRelease = process.env.SENTRY_RELEASE;

// Worker の秘密の値 (GITHUB_TOKEN など) はここに書かない。cf deploy は登録済みの秘密を残したまま新しい版を出す
export default defineConfig({
  worker: {
    name: "shirankedo",
    compatibilityDate: "2026-03-14",
    compatibilityFlags: ["nodejs_compat"],
    // Astro の build 出力に scheduled handler を併載するための custom entrypoint
    entrypoint: "src/worker.ts",
    // Cloudflare Dashboard でログ検索（無料枠で約7日保持）
    observability: { enabled: true },
    // Cron Triggers（4本、 5分刻みで深夜 23:55-00:10 JST 帯に集約。アカウント全体の上限は 5 本で、残りは WorldPulse の 1 本）:
    //   UTC 14:55 = JST 23:55: stars 1/2 (tracking_repos の id が奇数)
    //   UTC 15:00 = JST 00:00: articles
    //   UTC 15:05 = JST 00:05: stars 2/2 (id が偶数)
    //   UTC 15:10 = JST 00:10: repos (新しいリポの repo_stats を書くので stars の 2 回より後に置く)
    //   stars を 2 回に分けるのは 1 実行の subrequest 上限 50 回のため (src/lib/cron/daily-stars.ts の DAILY_STARS_CRONS)
    // 各 WF は DAILY_XXX_ENABLED="true" で実走、未設定は dry-run。
    triggers: [
      triggers.scheduled({ schedule: "55 14 * * *" }),
      triggers.scheduled({ schedule: "0 15 * * *" }),
      triggers.scheduled({ schedule: "5 15 * * *" }),
      triggers.scheduled({ schedule: "10 15 * * *" }),
    ],
    // level=error / exception を observability-tail Worker に流し、Notion の観測性 DB に warning として記録する (Discord には毎日 23:00 のまとめに載る)
    tailConsumers: [{ worker: "observability-tail" }],
    env: {
      DAILY_ARTICLES_ENABLED: bindings.text("true"),
      DAILY_REPOS_ENABLED: bindings.text("true"),
      ...(sentryRelease && { SENTRY_RELEASE: bindings.text(sentryRelease) }),
      DB: bindings.d1({
        name: "shirankedo",
        id: "bb2f61cf-ede8-4d66-97bb-01b39d52550d",
      }),
      KV: bindings.kv({ id: "e0cfe70075d74f31b080b1653617acff" }),
      // Astro のセッション用 (@astrojs/cloudflare が使う名前)
      SESSION: bindings.kv({ id: "7bbb82f78e13429d9053645d42043575" }),
      // cron の観測性通知 (notifyObs) を observability-tail の /obs-notify に送る。
      // 同じアカウントの Worker 同士は workers.dev の URL を fetch できない (error 1042) ので Service binding で呼ぶ
      OBS: bindings.worker({ worker: "observability-tail" }),
      // Gemini を米国から呼ぶ中継 (gemini-relay)。cron は実行のたびに拠点が変わり、香港で動いた日は
      // Gemini が 400「User location is not supported」を返すので、Gemini 呼び出しはここを通す。
      // 中継の配置指定は fetch() で呼んだときだけ効く (RPC にはしない)
      GEMINI_RELAY: bindings.worker({ worker: "gemini-relay" }),
    },
  },
});
