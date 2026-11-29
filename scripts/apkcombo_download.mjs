#!/usr/bin/env node
// Download a specific app version from APKCombo.
// Tries both APK and bundle formats because Meta apps are commonly published
// as split bundles and APKCombo may reject an APK-only lookup when no APK
// variant exists.

import { createWriteStream, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { load } from "cheerio";
import { APKComboDownloader } from "@nirewen/apkcombo-downloader";

const [version, outDir, org = "facebook-messenger", repo = "com.facebook.orca", label = "Messenger"] = process.argv.slice(2);
if (!version || !outDir) {
  console.error("Usage: node scripts/apkcombo_download.mjs <version> <out-dir> [org] [repo] [label]");
  process.exit(2);
}

const writeResult = console.log.bind(console);
console.log = (...values) => console.error(...values);

let lastError = null;
for (const type of ["bundle", "apk"]) {
  try {
    console.error(`Trying APKCombo ${type} download for ${version}...`);
    const result = await APKComboDownloader.download(
      { org, repo },
      {
        version,
        arch: "arm64-v8a",
        dpi: "any",
        type,
        outDir,
        overwrite: true,
      },
    );
    writeResult(JSON.stringify({ path: resolve(result.dest), fileType: type }));
    process.exit(0);
  } catch (error) {
    lastError = error;
    console.error(`APKCombo ${type} download failed for ${label}: ${error.message}`);
  }
}

// @nirewen/apkcombo-downloader currently calls apkcombo.app/checkin, but the
// live site serves downloads from apkcombo.com. Keep this fallback here so a
// dead helper hostname cannot block exact-version recovery builds.
try {
  const pageUrl = `https://apkcombo.com/${org}/${repo}/old-versions/${version}/`;
  const pageResponse = await fetch(pageUrl, {
    headers: { "User-Agent": "Mozilla/5.0", Accept: "text/html,application/xhtml+xml" },
  });
  if (!pageResponse.ok) throw new Error(`APKCombo.com page returned HTTP ${pageResponse.status}`);

  const html = await pageResponse.text();
  const $ = load(html);
  const fileToken = $("input[name=soqplay_download_file]").attr("value");
  if (!fileToken) throw new Error("APKCombo.com download token was not present");

  const downloadRequest = randomBytes(16).toString("hex");
  const downloadResponse = await fetch(pageUrl, {
    method: "POST",
    redirect: "manual",
    headers: {
      "User-Agent": "Mozilla/5.0",
      Accept: "text/html,application/xhtml+xml",
      "Content-Type": "application/x-www-form-urlencoded",
      Referer: pageUrl,
    },
    body: new URLSearchParams({
      soqplay_download_file: fileToken,
      soqplay_download_request: downloadRequest,
    }),
  });
  const directUrl = downloadResponse.headers.get("location");
  if (![301, 302, 303, 307, 308].includes(downloadResponse.status) || !directUrl) {
    throw new Error(`APKCombo.com did not return a download redirect (HTTP ${downloadResponse.status})`);
  }

  const fileResponse = await fetch(directUrl, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!fileResponse.ok || !fileResponse.body) {
    throw new Error(`APKCombo.com CDN returned HTTP ${fileResponse.status}`);
  }

  mkdirSync(outDir, { recursive: true });
  const extension = ".xapk";
  const contentDisposition = fileResponse.headers.get("content-disposition") || "";
  const filenameMatch = contentDisposition.match(/filename\*?=(?:UTF-8''|\")?([^\";]+)/i);
  const filename = filenameMatch?.[1] ? decodeURIComponent(filenameMatch[1]) : `${label}-${version}${extension}`;
  const destination = join(outDir, basename(filename).replace(/\.(apk|xapk|apkm)$/i, extension));
  await pipeline(Readable.fromWeb(fileResponse.body), createWriteStream(destination));
  writeResult(JSON.stringify({ path: resolve(destination), fileType: "bundle", source: "apkcombo.com" }));
  process.exit(0);
} catch (error) {
  lastError = error;
  console.error(`APKCombo.com fallback failed for ${label}: ${error.message}`);
}

console.error(`APKCombo could not download ${label} ${version} in any supported format.`);
process.exit(1);
