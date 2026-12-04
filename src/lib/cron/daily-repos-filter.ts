// daily-repos で取り込まないリポ。リポ名 (owner/name) に含まれていたら弾く
const BLOCKLIST = [
  "awesome",
  "interview",
  "free-programming-books",
  "build-your-own",
  "public-apis",
  "developer-roadmap",
  "system-design",
  "cheatsheet",
  "learn-",
  "tutorial",
  "roadmap",
  "study-plan",
  "coding-guide",
  "freeCodeCamp",
  "computer-science",
  "project-based-learning",
  "the-art-of-command-line",
  "the-book-of-secret-knowledge",
  // DeepSeek Harness の制限を外す脱獄プラグイン。同名の写しが複数ある
  "dsh-purge",
].map((kw) => kw.toLowerCase());

export function isBlockedRepo(repo: string): boolean {
  const name = repo.toLowerCase();
  return BLOCKLIST.some((kw) => name.includes(kw));
}
