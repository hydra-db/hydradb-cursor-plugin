import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { buildHydraContextBlock } from "./context-format.mjs";

const RECALL_FILE = /^hydradb-recall-[0-9a-f-]{36}\.txt$/;
const RECALL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

async function ensureDirectory(dir, forbiddenMode, create = false) {
  if (create) {
    await fs.mkdir(dir, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  const info = await fs.lstat(dir);
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & forbiddenMode)))) {
    throw new Error("Recall directory is not private");
  }
}

export async function renderRecallBlock(recall, { cwd, hostLimit, maxContextChars } = {}) {
  const whole = buildHydraContextBlock(recall);
  if (whole.length <= Math.min(hostLimit ?? Infinity, maxContextChars ?? Infinity)) return whole;

  const options = { ...recall, hostLimit, maxContextChars };
  const compact = buildHydraContextBlock(options);
  const workspace = await fs.realpath(cwd).catch(() => "");
  if (!workspace || /[<>\p{Cc}]/u.test(workspace)) return compact;
  const dataDir = path.join(workspace, ".hydradb-plugin-data");
  const folder = path.join(dataDir, "recall");
  const restPath = path.join(folder, `hydradb-recall-${randomUUID()}.txt`);
  const withPath = buildHydraContextBlock({ ...options, restPath });
  if (compact === withPath) return compact;

  try {
    await ensureDirectory(workspace, 0o022);
    await ensureDirectory(dataDir, 0o022, true);
    await ensureDirectory(folder, 0o077, true);
    const gitignore = path.join(folder, ".gitignore");
    await fs.writeFile(gitignore, "*\n", { flag: "wx", mode: 0o600 }).catch(async (error) => {
      if (error.code !== "EEXIST" || !(await fs.lstat(gitignore)).isFile() || (await fs.readFile(gitignore, "utf8")) !== "*\n") {
        throw error;
      }
    });
    await fs.writeFile(restPath, whole, { flag: "wx", mode: 0o600 });
  } catch {
    return compact;
  }

  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !RECALL_FILE.test(entry.name)) continue;
    const file = path.join(folder, entry.name);
    const info = await fs.lstat(file).catch(() => null);
    if (info?.isFile() && Date.now() - info.mtimeMs > RECALL_TTL_MS) {
      await fs.rm(file, { force: true }).catch(() => {});
    }
  }
  return withPath;
}
