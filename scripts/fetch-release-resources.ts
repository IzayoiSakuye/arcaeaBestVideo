import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const base = "https://assets.sakuye.dpdns.org/arc-data/";
type Resource = { path: string; size: number; sha256: string };
type Download = Resource & { url: string };

async function request(url: string) {
  if (new URL(url).protocol !== "https:") throw new Error("资源地址必须使用 HTTPS");
  const response = await fetch(url);
  if (!response.ok) throw new Error("下载失败：" + url + "，HTTP " + response.status);
  return response;
}

function verify(file: Resource, bytes: Buffer) {
  if (bytes.length !== file.size || createHash("sha256").update(bytes).digest("hex") !== file.sha256.toLowerCase()) {
    throw new Error("资源校验失败：" + file.path);
  }
}

async function download(file: Download, target: string) {
  const bytes = Buffer.from(await (await request(file.url)).arrayBuffer());
  verify(file, bytes);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, bytes);
}

const catalog = await (await request(base + "latest.json")).json();
if (catalog.schema_version !== 1 || catalog.game !== "arcaea" || !catalog.archive?.url || !Array.isArray(catalog.files)) {
  throw new Error("曲库清单无效");
}
const op = await (await request(base + "op-latest.json")).json();
if (op.schema_version !== 1 || op.game !== "arcaea" || op.resource !== "op-audio" ||
    !Array.isArray(op.files) || op.files.length !== 7) {
  throw new Error("OP 清单无效");
}

const stage = mkdtempSync(path.join(tmpdir(), "arcaea-release-"));
try {
  const archive = path.join(stage, "arcaea-data.zip");
  await download(catalog.archive, archive);
  const unpacked = path.join(stage, "catalog");
  mkdirSync(unpacked);
  execFileSync(path.join(process.env.SystemRoot!, "System32", "tar.exe"), ["-xf", archive, "-C", unpacked]);

  const paths = new Map<string, string>();
  for (const file of catalog.files) {
    if (!/^(data\/[a-zA-Z0-9_./-]+|meta\.json)$/.test(file.path) || file.path.includes("..") || paths.has(file.path)) {
      throw new Error("曲库路径无效：" + file.path);
    }
    const source = path.join(unpacked, file.path);
    if (!lstatSync(source).isFile()) throw new Error("曲库文件无效：" + file.path);
    verify(file, readFileSync(source));
    paths.set(file.path, source);
  }
  if (!paths.has("data/arcaea-catalog.json") || !paths.has("data/arcaea-backgrounds.json")) {
    throw new Error("曲库缺少安装包所需文件");
  }
  paths.delete("meta.json");
  for (const file of op.files) {
    if (!/^templates\/audio\/op[1-7]\.wav$/.test(file.path) || paths.has(file.path)) {
      throw new Error("OP 路径无效：" + file.path);
    }
    const source = path.join(stage, file.path);
    await download(file, source);
    paths.set(file.path, source);
  }

  // 全部校验通过后，只复制清单内的安装资源。
  for (const [name, source] of paths) {
    const target = path.join(root, name);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
