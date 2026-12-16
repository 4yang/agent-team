"use strict";

const fs = require("node:fs");
const path = require("node:path");

// 解析真实路径：已存在的路径用 realpath，不存在的路径解析最近的已存在祖先再拼回后缀。
function canonicalPath(value) {
  let resolved = path.resolve(value);
  const tail = [];
  while (!fs.existsSync(resolved)) {
    const parent = path.dirname(resolved);
    if (parent === resolved) break;
    tail.unshift(path.basename(resolved));
    resolved = parent;
  }
  try { resolved = fs.realpathSync.native(resolved); } catch {}
  return tail.length ? path.join(resolved, ...tail) : resolved;
}

// 判断 file 是否在 root 之内（含 root 本身）。
// 用 path.relative 判断：Windows 上它本身大小写不敏感、跨盘符返回绝对路径；POSIX 上大小写敏感，不做 toLowerCase。
function relativeInside(file, root) {
  const rel = path.relative(root, file);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep));
}

// 解析符号链接后再判断，防止借链接逃出根目录。
function isInside(file, root) {
  return relativeInside(canonicalPath(file), canonicalPath(root));
}

// 判断 file 是否落在任一根目录内。
function insideAny(file, roots) {
  return (roots || []).some((root) => isInside(file, root));
}

// 两个路径是否互相包含（任一方在另一方之内）。
function overlaps(first, second) {
  return relativeInside(path.resolve(first), path.resolve(second)) || relativeInside(path.resolve(second), path.resolve(first));
}

// 文件名比较：Windows 文件系统大小写不敏感，其他平台按原样比较。
function sameName(first, second) {
  if (process.platform === "win32") return first.localeCompare(second, undefined, { sensitivity: "accent" }) === 0;
  return first === second;
}

module.exports = { canonicalPath, isInside, insideAny, overlaps, relativeInside, sameName };
