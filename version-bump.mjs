import { readFileSync, writeFileSync } from "fs";

// 1. 读取 package.json 中的最新版本号 (作为单一数据源)
const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
const targetVersion = packageJson.version;

// 2. 读取 manifest.json
const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
const { minAppVersion } = manifest;

// 3. 更新 manifest.json 的版本号
manifest.version = targetVersion;
writeFileSync("manifest.json", JSON.stringify(manifest, null, "\t"));

// 4. 更新 versions.json (Obsidian 的版本兼容性记录)
let versions = JSON.parse(readFileSync("versions.json", "utf8"));
versions[targetVersion] = minAppVersion;
writeFileSync("versions.json", JSON.stringify(versions, null, "\t"));

console.log(`✅ 已将版本号 ${targetVersion} 同步至 manifest.json 和 versions.json`);