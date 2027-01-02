#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { chmodSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, extname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const env = (name) => process.env[name] || "";
const fromRoot = (...parts) => join(root, ...parts);

const paths = {
  tools: fromRoot(".cache/tools"),
  tmp: fromRoot(".cache/tmp"),
  input: fromRoot("input"),
  output: fromRoot("output"),
};

function javaCommand() {
  const cachedJdk = join(paths.tools, "jdk-21", process.platform === "win32" ? "bin/java.exe" : "bin/java");
  if (existsSync(cachedJdk)) {
    return cachedJdk;
  }
  if (process.env.JAVA_HOME && existsSync(join(process.env.JAVA_HOME, process.platform === "win32" ? "bin/java.exe" : "bin/java"))) {
    return join(process.env.JAVA_HOME, process.platform === "win32" ? "bin/java.exe" : "bin/java");
  }
  return "java";
}

// Ensure directories exist
for (const dir of Object.values(paths)) {
  mkdirSync(dir, { recursive: true });
}

// App configurations
const appConfigs = {
  instagram: {
    id: "instagram",
    label: "Instagram",
    packageName: "com.instagram.android",
    apkmirrorOrg: "instagram",
    apkmirrorRepo: "instagram-instagram",
    apkmirrorType: "bundle",
    apkmirrorArch: env("INSTAGRAM_APKMIRROR_ARCH") || env("APKMIRROR_ARCH") || "arm64-v8a",
    apkmirrorFallbackArch: "universal",
    apkmirrorDpi: "nodpi",
    requestedVersion: env("INSTAGRAM_APK_VERSION"),
    input: fromRoot("input/instagram.apkm"),
    output: fromRoot("output/instagram-patched.apk"),
    result: fromRoot("output/instagram-result.json"),
    options: env("INSTAGRAM_OPTIONS") || "config/piko/instagram-options.json",
    apkpureName: "Instagram",
    apkpureSlug: "instagram",
    apkpurePage: "https://apkpure.com/instagram/com.instagram.android",
  },
  twitter: {
    id: "twitter",
    label: "X (Twitter)",
    packageName: "com.twitter.android",
    apkmirrorOrg: "x-corp",
    apkmirrorRepo: "twitter",
    apkmirrorSlug: "x",
    apkmirrorType: "bundle",
    apkmirrorArch: env("TWITTER_APKMIRROR_ARCH") || env("APKMIRROR_ARCH") || "arm64-v8a",
    apkmirrorFallbackArch: "universal",
    apkmirrorDpi: "120-640dpi",
    requestedVersion: env("TWITTER_APK_VERSION"),
    googleDriveUrl: env("TWITTER_GOOGLE_DRIVE_URL") || env("TWITTER_GDRIVE_URL"),
    googleDriveFileId: env("TWITTER_GOOGLE_DRIVE_FILE_ID") || env("TWITTER_GDRIVE_FILE_ID"),
    input: fromRoot("input/twitter.apkm"),
    output: fromRoot("output/twitter-patched.apk"),
    result: fromRoot("output/twitter-result.json"),
    options: env("TWITTER_OPTIONS") || "config/piko/twitter-options.json",
    apkpureName: "X",
    apkpureSlug: "x",
    apkpurePage: "https://apkpure.com/x/com.twitter.android",
  },
};

const cliRepo = "MorpheApp/morphe-cli";
const patchesRepo = "crimera/piko";

main().catch((error) => {
  console.error(`\nBuild failed: ${error.message}`);
  process.exit(1);
});

async function main() {
  const command = process.argv[2] || "build";

  switch (command) {
    case "tools":
      await downloadTools();
      break;
    case "options":
      await createOptions();
      break;
    case "build":
      await build();
      break;
    default:
      console.error(`Unknown command: ${command}`);
      process.exit(1);
  }
}

async function githubJson(url, attempts = 3) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "piko-builder",
  };
  const token = env("GITHUB_TOKEN");
  if (token && !token.includes("dummy")) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, { headers });
      if (!response.ok) {
        if ([408, 425, 429, 500, 502, 503, 504].includes(response.status) && attempt < attempts) {
          lastError = new Error(`GitHub request failed (${response.status}) for ${url}`);
          await new Promise((r) => setTimeout(r, 750 * attempt));
          continue;
        }
        throw new Error(`GitHub request failed (${response.status}) for ${url}`);
      }
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        await new Promise((r) => setTimeout(r, 750 * attempt));
      }
    }
  }

  // Fallback to curl when Node fetch hits idle keep-alive/socket errors.
  const curlCmd = process.platform === "win32" ? "curl.exe" : "curl";
  const curlArgs = ["-sS", "-f", "-L", "-H", "Accept: application/vnd.github+json", "-H", "User-Agent: piko-builder"];
  if (headers["Authorization"]) {
    curlArgs.push("-H", `Authorization: ${headers["Authorization"]}`);
  }
  curlArgs.push(url);
  const proc = spawnSync(curlCmd, curlArgs, { encoding: "utf8" });
  if (proc.status === 0 && proc.stdout) {
    return JSON.parse(proc.stdout);
  }

  const causeMsg = lastError?.cause?.message ? ` (${lastError.cause.message})` : "";
  throw new Error(`${lastError?.message || `GitHub request failed for ${url}`}${causeMsg}`);
}

async function downloadFile(url, destination, extraHeaders = {}) {
  try {
    const curlCmd = process.platform === "win32" ? "curl.exe" : "curl";
    const headersArgs = [];
    const token = env("GITHUB_TOKEN");
    if (token && !token.includes("dummy") && url.includes("github.com")) {
      headersArgs.push("-H", `Authorization: Bearer ${token}`);
    }
    for (const [key, value] of Object.entries(extraHeaders)) {
      headersArgs.push("-H", `${key}: ${value}`);
    }

    mkdirSync(dirname(destination), { recursive: true });
    const args = ["-L", "-o", destination, ...headersArgs, url];
    const proc = spawnSync(curlCmd, args, { stdio: "inherit" });
    if (proc.status === 0 && existsSync(destination) && statSync(destination).size > 0) {
      return { url };
    }
  } catch (err) {
    console.warn(`curl download failed, falling back to node fetch: ${err.message}`);
  }

  const headers = {
    "User-Agent": "piko-builder",
    ...extraHeaders,
  };
  const token = env("GITHUB_TOKEN");
  if (token && !token.includes("dummy") && url.includes("github.com")) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  const response = await fetch(url, { headers });
  if (!response.ok || !response.body) {
    throw new Error(`Download failed (${response.status}) for ${url}`);
  }

  mkdirSync(dirname(destination), { recursive: true });
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destination));
  return { url: response.url, headers: response.headers };
}

async function getLatestReleaseTag(repo) {
  const release = await githubJson(`https://api.github.com/repos/${repo}/releases/latest`);
  return release.tag_name;
}

async function getReleaseByTag(repo, tag) {
  const normalized = String(tag || "").trim().toLowerCase();

  // "stable" is documented in the workflow UI; treat it as latest non-prerelease.
  if (normalized === "latest" || normalized === "stable") {
    return githubJson(`https://api.github.com/repos/${repo}/releases/latest`);
  }
  if (normalized === "dev") {
    const releases = await githubJson(`https://api.github.com/repos/${repo}/releases?per_page=100`);
    const devRelease = releases.find((r) => !r.draft && r.prerelease);
    if (!devRelease) {
      throw new Error(`No prerelease found for ${repo}`);
    }
    return devRelease;
  }
  return githubJson(`https://api.github.com/repos/${repo}/releases/tags/${tag}`);
}

async function createOptions() {
  const tools = await downloadTools();

  const targets = (env("BUILD_TARGETS") || "twitter,instagram")
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  for (const targetId of targets) {
    const app = appConfigs[targetId];
    if (!app) {
      console.warn(`Warning: unknown target: ${targetId}`);
      continue;
    }

    if (!app.options) continue;

    mkdirSync(dirname(app.options), { recursive: true });
    console.log(`\n==> Creating options for ${app.label} -> ${app.options}`);

    const procArgs = [
      "-jar", tools.cli,
      "options-create",
      "--patches", tools.patches,
      "--out", app.options,
      "--filter-package-name", app.packageName,
    ];

    const proc = spawnSync(javaCommand(), procArgs, { stdio: "inherit" });
    if (proc.status !== 0) {
      console.error(`Failed to create options for ${app.label}`);
    } else {
      console.log(`Successfully created options for ${app.label}`);
    }
  }
}

async function downloadTools() {
  console.log("==> Downloading Morphe tools...");
  const cliTag = env("MORPHE_CLI_VERSION") || "latest";
  // Prefer stable/latest by default. piko v3.8.0-dev.3+ currently breaks Instagram
  // ghost/privacy patches via a failing inbox action-bar fingerprint dependency.
  const patchesTag = env("MORPHE_PATCHES_VERSION") || "latest";

  const cliRelease = await getReleaseByTag(cliRepo, cliTag);
  const patchesRelease = await getReleaseByTag(patchesRepo, patchesTag);

  const cliAsset = cliRelease.assets.find((a) => (a.name.startsWith("morphe-cli-") || a.name.startsWith("morphe-desktop-") || a.name.startsWith("morphe-")) && a.name.endsWith("-all.jar"));
  if (!cliAsset) {
    throw new Error(`No matching morphe-cli asset found in release ${cliRelease.tag_name}`);
  }

  const patchesAsset = patchesRelease.assets.find((a) => a.name.startsWith("patches-") && a.name.endsWith(".mpp"));
  if (!patchesAsset) {
    throw new Error(`No patches asset (.mpp) found in release ${patchesRelease.tag_name}`);
  }

  const cliDest = join(paths.tools, "morphe-cli.jar");
  const patchesDest = join(paths.tools, "piko-patches.mpp");
  const patchesMetaDest = join(paths.tools, "piko-patches.json");
  const patchesListDest = join(paths.tools, "patches-list.json");
  const xShimDest = join(paths.tools, "x-shim-patches.mpp");
  const xShimMetaDest = join(paths.tools, "x-shim-patches.json");

  console.log(`Downloading morphe-cli ${cliRelease.tag_name} -> ${cliDest}`);
  await downloadFile(cliAsset.browser_download_url, cliDest);

  console.log(`Downloading piko-patches ${patchesRelease.tag_name} -> ${patchesDest}`);
  await downloadFile(patchesAsset.browser_download_url, patchesDest);
  writeFileSync(patchesMetaDest, JSON.stringify({
    repo: patchesRepo,
    tag: patchesRelease.tag_name,
    url: patchesRelease.html_url || `https://github.com/${patchesRepo}/releases/tag/${patchesRelease.tag_name}`,
    asset: patchesAsset.name,
    downloadedAt: new Date().toISOString(),
  }, null, 2));

  console.log("Downloading patches-list.json...");
  const patchesListUrl = `https://raw.githubusercontent.com/${patchesRepo}/${patchesRelease.tag_name}/patches-list.json`;
  await downloadFile(patchesListUrl, patchesListDest);

  const cleanPatchesTag = (patchesRelease.tag_name || "").replace(/^v/i, "");
  const isPiko12_5_OrNewer = compareVersions(cleanPatchesTag, "12.5.0-release.0") >= 0 || compareVersions(cleanPatchesTag, "12.5.0") >= 0;

  if (isPiko12_5_OrNewer) {
    console.log(`Piko patches ${patchesRelease.tag_name} >= 12.5.0-release.0: X-Shim is not required.`);
  } else {
    console.log("Downloading x-shim patches...");
    let xShimTag = "";
    try {
      const response = await fetch("https://gitlab.com/api/v4/projects/inotia00%2Fx-shim/releases");
      if (!response.ok) {
        throw new Error(`GitLab request failed (${response.status})`);
      }
      const releases = await response.json();
      const latestRelease = releases[0];
      if (!latestRelease) {
        throw new Error("No releases found for x-shim");
      }
      xShimTag = latestRelease.tag_name;
      const mppLink = latestRelease.assets?.links?.find(l => l.name.startsWith("patches-") && l.name.endsWith(".mpp"));
      if (!mppLink) {
        throw new Error(`No patches .mpp link found in x-shim release ${xShimTag}`);
      }
      const xShimUrl = mppLink.direct_asset_url || mppLink.url;
      console.log(`Downloading x-shim patches ${xShimTag} -> ${xShimDest}`);
      await downloadFile(xShimUrl, xShimDest);
      writeFileSync(xShimMetaDest, JSON.stringify({
        repo: "inotia00/x-shim",
        tag: xShimTag,
        url: xShimUrl,
        downloadedAt: new Date().toISOString(),
      }, null, 2));
    } catch (error) {
      console.warn(`Warning: Could not download x-shim patches: ${error.message}`);
    }
  }

  console.log("Tools downloaded successfully.");
  return {
    cli: cliDest,
    patches: patchesDest,
    patchesList: patchesListDest,
    patchesTag: patchesRelease.tag_name,
    xShimPatches: xShimDest,
  };
}

function resolveRecommendedVersion(patchesListPath, packageName) {
  try {
    const list = JSON.parse(readFileSync(patchesListPath, "utf8"));
    const defaultVersions = compatibleVersionsForPackage(list, packageName, { defaultOnly: true });
    const versions = defaultVersions.length ? defaultVersions : compatibleVersionsForPackage(list, packageName);
    return versions[0] || "";
  } catch (error) {
    console.warn(`Could not resolve recommended version from patches-list: ${error.message}`);
    return "";
  }
}

function compatibleVersionsForPackage(patchesList, packageName, { defaultOnly = false } = {}) {
  const versions = new Set();
  for (const patch of patchesList.patches || []) {
    if (defaultOnly && patch.default !== true) continue;
    for (const entry of compatiblePackageEntries(patch, packageName)) {
      for (const version of compatibleVersionsFromEntry(entry)) {
        versions.add(String(version));
      }
    }
  }

  return [...versions].sort(compareVersions).reverse();
}

function compatiblePackageEntries(patch, packageName) {
  const compatible = patch?.compatiblePackages;
  if (!compatible) return [];

  if (Array.isArray(compatible)) {
    return compatible.filter((entry) => entry?.packageName === packageName);
  }

  if (Object.prototype.hasOwnProperty.call(compatible, packageName)) {
    return [compatible[packageName]];
  }

  return [];
}

function compatibleVersionsFromEntry(entry) {
  if (Array.isArray(entry?.targets)) {
    return entry.targets
      .filter((target) => !(target?.isExperimental || target?.experimental))
      .map((target) => target?.version)
      .filter(Boolean);
  }

  if (Array.isArray(entry)) {
    return entry.filter(Boolean);
  }

  return [];
}

function canonicalVersion(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[-_.](release|prod|stable|beta|alpha|final)(?:[._-]\d+)?/g, "")
    .replace(/[^0-9.]/g, "")
    .replace(/\.+$/, "");
}

function patchSupportsPackageVersion(patch, packageName, version) {
  const entries = compatiblePackageEntries(patch, packageName);
  if (!entries.length) return null;

  const requested = canonicalVersion(version);
  return entries.some((entry) => compatibleVersionsFromEntry(entry)
    .some((candidate) => canonicalVersion(candidate) === requested));
}

function incompatiblePatchNames(patchesListPath, packageName, version) {
  try {
    const list = JSON.parse(readFileSync(patchesListPath, "utf8"));
    return (list.patches || [])
      .filter((patch) => patch?.name && patchSupportsPackageVersion(patch, packageName, version) === false)
      .map((patch) => patch.name);
  } catch (error) {
    console.warn(`Could not determine version-specific patch disables: ${error.message}`);
    return [];
  }
}

function expectedVersionCodeFor(app, patchesListPath, version) {
  if (!patchesListPath || !existsSync(patchesListPath) || !version) return "";
  const arch = String(app.apkmirrorArch || "").split(/[\s,]+/).find(Boolean) || "";
  const normalized = arch.trim().toLowerCase();
  const abiKey = normalized === "arm64-v8a"
    ? "ARM64_V8A"
    : (normalized === "armeabi-v7a" || normalized === "arm-v7a")
      ? "ARM_V7A"
      : normalized === "x86_64"
        ? "X86_64"
        : normalized === "x86"
          ? "X86"
          : "";
  if (!abiKey) return "";

  try {
    const list = JSON.parse(readFileSync(patchesListPath, "utf8"));
    for (const patch of list.patches || []) {
      for (const entry of compatiblePackageEntries(patch, app.packageName)) {
        for (const target of entry?.targets || []) {
          if (String(target?.version || "") !== version) continue;
          const code = target?.versionCodes?.[abiKey];
          if (code) return String(code);
        }
      }
    }
  } catch (error) {
    console.warn(`Could not resolve expected versionCode for ${app.label}: ${error.message}`);
  }

  return "";
}

function resolveConfiguredVersion(app, patchesListPath) {
  if (app.requestedVersion) {
    console.log(`Using user-requested version: ${app.requestedVersion}`);
    return app.requestedVersion;
  }

  const version = resolveRecommendedVersion(patchesListPath, app.packageName);
  console.log(`Resolved recommended version for ${app.label}: ${version}`);
  return version;
}

async function build() {
  const tools = await downloadTools();

  const targets = (env("BUILD_TARGETS") || "twitter,instagram")
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  for (const targetId of targets) {
    const app = appConfigs[targetId];
    if (!app) {
      console.warn(`Warning: unknown target: ${targetId}`);
      continue;
    }

    console.log(`\n==================================================`);
    console.log(`Building ${app.label}`);
    console.log(`==================================================`);

    const hasCustomGoogleDriveInput = Boolean(app.googleDriveUrl || app.googleDriveFileId);

    // 1. Resolve APK version. Custom Google Drive inputs override this after download.
    let version = "";
    if (hasCustomGoogleDriveInput) {
      if (app.requestedVersion) {
        console.log(`Custom Google Drive input provided for ${app.label}; configured version ${app.requestedVersion} will only be used if package metadata is unavailable.`);
      } else {
        console.log(`Custom Google Drive input provided for ${app.label}; package metadata will determine the version.`);
      }
    } else {
      version = resolveConfiguredVersion(app, tools.patchesList);
    }

    if (!hasCustomGoogleDriveInput && !version) {
      throw new Error(`Could not resolve version for ${app.label}. Please specify ${app.id.toUpperCase()}_APK_VERSION.`);
    }

    // 2. Download APK/APKM from a custom Google Drive link, APKMirror, or APKPure fallback.
    let downloadSucceeded = false;
    let actualInputPath = app.input;

    if (hasCustomGoogleDriveInput) {
      actualInputPath = downloadGoogleDriveInput(app);
      downloadSucceeded = true;
      console.log(`Using custom Google Drive input for ${app.label}: ${actualInputPath}`);
      const inputMetadata = readCustomInputMetadata(app, actualInputPath);
      if (inputMetadata.packageName && inputMetadata.packageName !== app.packageName) {
        throw new Error(`${app.label}: Google Drive input package name is ${inputMetadata.packageName}, expected ${app.packageName}.`);
      }
      actualInputPath = normalizeCustomInputPath(app, actualInputPath, inputMetadata);
      if (inputMetadata.version) {
        version = inputMetadata.version;
        console.log(`${app.label}: overriding configured version with Google Drive package version ${version}.`);
      } else {
        version = resolveConfiguredVersion(app, tools.patchesList);
        console.warn(`${app.label}: could not detect a package version from the Google Drive input; using configured version ${version || "unknown"}.`);
      }
    }

    if (!version) {
      throw new Error(`Could not resolve version for ${app.label}. Please specify ${app.id.toUpperCase()}_APK_VERSION or provide package metadata in the custom input.`);
    }

    if (!downloadSucceeded) {
      const expectedVersionCode = hasCustomGoogleDriveInput
        ? ""
        : expectedVersionCodeFor(app, tools.patchesList, version);
      const arch = String(app.apkmirrorArch || "").split(/[\s,]+/).find(Boolean) || "arm64-v8a";

      console.log(`Downloading ${app.label} v${version} (${app.apkmirrorArch}${expectedVersionCode ? `, versionCode ${expectedVersionCode}` : ""}) from APKMirror...`);
      const downloadArgs = [
        join(root, "scripts/apkmirror_download.py"),
        "--app-name", app.label,
        "--package-name", app.packageName,
        "--org", app.apkmirrorOrg,
        "--repo", app.apkmirrorRepo,
        "--version", version,
        "--arch", app.apkmirrorArch,
        "--fallback-arch", app.apkmirrorFallbackArch,
        "--dpi", app.apkmirrorDpi,
        "--type", app.apkmirrorType,
        "--out-dir", paths.input,
        "--out-file", basename(app.input),
      ];

      if (app.apkmirrorSlug) {
        downloadArgs.push("--slug", app.apkmirrorSlug);
      }
      if (expectedVersionCode) {
        downloadArgs.push("--version-code", expectedVersionCode);
      }

      const downloadProc = spawnSync("python", downloadArgs, { stdio: "inherit" });
      if (downloadProc.status === 0 && existsSync(app.input)) {
        downloadSucceeded = true;
      } else {
        console.warn(`APKMirror download failed for ${app.label} v${version}. Trying APKPure native/catalog API${expectedVersionCode ? ` (versionCode ${expectedVersionCode})` : ""}...`);
        const apiOutDir = join(paths.tmp, "apkpure-api", app.id);
        rmSync(apiOutDir, { recursive: true, force: true });
        mkdirSync(apiOutDir, { recursive: true });
        const apiArgs = [
          join(root, "scripts/apkpure_api_download.py"),
          "--app-name", app.apkpureName || app.label,
          "--package-name", app.packageName,
          "--out-dir", apiOutDir,
          "--version", version,
          "--expect-abi", arch,
          "--expect-arch", arch,
        ];
        if (expectedVersionCode) {
          apiArgs.push("--version-code", expectedVersionCode, "--allow-nearby-codes");
        }
        const apiDownloadedPath = runPythonJsonDownloader(app, "APKPure API", apiArgs);
        if (apiDownloadedPath) {
          actualInputPath = apiDownloadedPath;
          downloadSucceeded = true;
        }

        if (!downloadSucceeded) {
          console.warn(`Trying APKPure web fallback for ${app.label} v${version}...`);
          const apkpureArgs = [
            join(root, "scripts/apkpure_download.py"),
            "--app-name", app.apkpureName || app.label,
            "--package-name", app.packageName,
            "--source-page", app.apkpurePage || `https://apkpure.com/${app.id}/${app.packageName}`,
            "--out-dir", paths.input,
            "--version", version,
            "--arch", arch,
          ];
          console.log(`Running APKPure downloader: python ${apkpureArgs.join(" ")}`);
          const downloadedPath = runPythonJsonDownloader(app, "APKPure", apkpureArgs);
          if (downloadedPath) {
            actualInputPath = downloadedPath;
            downloadSucceeded = true;
          }
        }

        if (!downloadSucceeded) {
          console.warn(`APKPure web download failed for ${app.label} v${version}. Trying apkeep fallback...`);
          try {
            actualInputPath = await downloadWithApkeep(app, version);
            downloadSucceeded = true;
            console.log(`Successfully downloaded ${app.label} v${version} with apkeep: ${actualInputPath}`);
          } catch (apkeepErr) {
            console.error(`apkeep fallback failed for ${app.label} v${version}: ${apkeepErr.message}`);
          }
        }
      }
    }

    if (!downloadSucceeded) {
      throw new Error(`Failed to download ${app.label} APK/APKM/XAPK from APKMirror, APKPure web, and APKPure apkeep.`);
    }

    // Never patch a silently substituted "latest" package. Some mirrors
    // normalize release/prod suffixes and may return a different build when
    // the requested version is unavailable; that package is not compatible
    // with the Piko patch catalog and must not reach a release.
    if (!hasCustomGoogleDriveInput) {
      const inputMetadata = readCustomInputMetadata(app, actualInputPath);
      const canonicalVersion = (value) => String(value || "")
        .toLowerCase()
        .replace(/[-_.](release|prod|stable|beta|alpha|final)(?:[._-]\d+)?/g, "")
        .replace(/[^0-9.]/g, "")
        .replace(/\.+$/, "");
      if (inputMetadata.packageName && inputMetadata.packageName !== app.packageName) {
        throw new Error(`${app.label}: mirror returned package ${inputMetadata.packageName}, expected ${app.packageName}.`);
      }
      if (inputMetadata.version && canonicalVersion(inputMetadata.version) !== canonicalVersion(version)) {
        throw new Error(`${app.label}: mirror returned version ${inputMetadata.version}, expected ${version}. Refusing to patch an incompatible APK.`);
      }
    }

    console.log(`Using input file: ${actualInputPath}`);

    // 3. Patch the APK
    const temporaryFilesPath = join(paths.tmp, app.id);
    mkdirSync(temporaryFilesPath, { recursive: true });
    let optionsFilePath = app.options;
    let incompatibleTwitterPatches = [];

    if (app.id === "twitter") {
      incompatibleTwitterPatches = incompatiblePatchNames(tools.patchesList, app.packageName, version);
      if (incompatibleTwitterPatches.length && app.options && existsSync(app.options)) {
        try {
          const options = JSON.parse(readFileSync(app.options, "utf8"));
          for (const bundle of Array.isArray(options) ? options : [options]) {
            for (const patchName of incompatibleTwitterPatches) {
              const patch = bundle?.patches?.[patchName];
              if (patch && typeof patch === "object") {
                patch.enabled = false;
              } else if (bundle?.patches && Object.prototype.hasOwnProperty.call(bundle.patches, patchName)) {
                bundle.patches[patchName] = false;
              }
            }
          }
          optionsFilePath = join(temporaryFilesPath, "twitter-options-compatible.json");
          writeFileSync(optionsFilePath, JSON.stringify(options, null, 2));
          console.log(`Using version-filtered Twitter options: ${optionsFilePath}`);
        } catch (error) {
          console.warn(`Could not create version-filtered Twitter options: ${error.message}`);
        }
      }
    }

    const patchArgs = [
      "-jar", tools.cli,
      "patch",
      "--patches", tools.patches,
    ];

    const cleanPatchesTag = (tools.patchesTag || "").replace(/^v/i, "");
    const isPiko12_5_OrNewer = compareVersions(cleanPatchesTag, "12.5.0-release.0") >= 0 || compareVersions(cleanPatchesTag, "12.5.0") >= 0;
    const isTwitterShimNeeded = app.id === "twitter" && compareVersions(version, "11.88") >= 0 && !isPiko12_5_OrNewer;
    if (isTwitterShimNeeded) {
      if (!existsSync(tools.xShimPatches)) {
        throw new Error(`x-shim patches file is required for patching Twitter version >= 11.88 but it was not found at ${tools.xShimPatches}.`);
      }
      patchArgs.push("--patches", tools.xShimPatches);

      // Download fields.json mapping file for this version code to bypass connection timeout inside Java patcher
      const metadata = readCustomInputMetadata(app, actualInputPath);
      const versionCode = metadata.versionCode;
      if (versionCode) {
        const jsonUrl = `https://gitlab.com/inotia00/piko-proguard-mock/-/raw/main/mock/${versionCode}.json`;
        const jsonDest = join(paths.tmp, app.id, `fields-${versionCode}.json`);
        console.log(`Downloading fields mapping JSON for version code ${versionCode} from: ${jsonUrl}`);
        try {
          await downloadFile(jsonUrl, jsonDest);
          if (existsSync(jsonDest)) {
            patchArgs.push("-O", `fieldJSON=${jsonDest}`);
            patchArgs.push("-e", "Abstract shim layer");
            console.log(`Using fields mapping JSON file: ${jsonDest}`);
          }
        } catch (error) {
          console.warn(`Warning: Could not download fields mapping JSON from mock repo: ${error.message}`);
        }
      } else {
        console.warn(`Warning: Could not read version code from the input APK to download compatibility mapping JSON.`);
      }
    }

    if (app.id === "twitter") {
      let bringBackTwitterCompatible = null;
      try {
        const patchesList = JSON.parse(readFileSync(tools.patchesList, "utf8"));
        const bringBackTwitter = (patchesList.patches || []).find((patch) => patch?.name === "Bring back twitter");
        bringBackTwitterCompatible = bringBackTwitter
          ? patchSupportsPackageVersion(bringBackTwitter, app.packageName, version)
          : null;
      } catch (error) {
        console.warn(`Could not inspect Bring back twitter compatibility: ${error.message}`);
      }

      if (bringBackTwitterCompatible !== false) {
        patchArgs.push("--enable", "Bring back twitter");
      } else {
        console.log(`Skipping Bring back twitter: it is incompatible with Twitter ${version}.`);
      }
    }

    if (optionsFilePath && existsSync(optionsFilePath)) {
      console.log(`Using options file: ${optionsFilePath}`);
      patchArgs.push("--options-file", optionsFilePath);
    }

    if (app.id === "twitter") {
      if (incompatibleTwitterPatches.length) {
        console.log(`Disabling ${incompatibleTwitterPatches.length} Twitter patches incompatible with ${version}.`);
        for (const patchName of incompatibleTwitterPatches) {
          patchArgs.push("--disable", patchName);
        }
      }
    }

    patchArgs.push(
      "--out", app.output,
      "--result-file", app.result,
      "--temporary-files-path", temporaryFilesPath,
      "--force"
    );

    // Append keystore signing if present
    const keystoreFile = env("KEYSTORE_FILE");
    const keystorePassword = env("KEYSTORE_PASSWORD");
    const keystoreAlias = env("KEYSTORE_ALIAS");
    const keystoreEntryPassword = env("KEYSTORE_ENTRY_PASSWORD");

    if (keystoreFile && existsSync(keystoreFile)) {
      console.log(`Using keystore ${keystoreFile} to sign the APK`);
      patchArgs.push(
        "--keystore", keystoreFile,
        "--keystore-password", keystorePassword,
        "--keystore-entry-alias", keystoreAlias,
        "--keystore-entry-password", keystoreEntryPassword || keystorePassword
      );
    }

    const extraArgs = parseJsonArrayEnv("MORPHE_EXTRA_ARGS_JSON");
    patchArgs.push(...extraArgs);

    patchArgs.push(actualInputPath);

    console.log(`\nRunning Morphe CLI patcher: java -Xmx1536M ${patchArgs.join(" ")}`);
    const patchProc = spawnSync(javaCommand(), ["-Xmx1536M", ...patchArgs], { stdio: "inherit" });

    // Always surface failed-patch details when a result file exists. With
    // --continue-on-error the process can still exit 0 even though some patches failed.
    if (existsSync(app.result)) {
      try {
        const resultJson = JSON.parse(readFileSync(app.result, "utf8"));
        const failed = Array.isArray(resultJson.failedPatches) ? resultJson.failedPatches : [];
        if (failed.length > 0) {
          console.error(`\n${app.label}: ${failed.length} patch(es) failed:`);
          for (const entry of failed) {
            const name = entry?.patch?.name || entry?.patch || "Unknown";
            const reason = String(entry?.reason || "No reason provided").trim();
            console.error(`\n- ${name}\n${reason}`);
          }
          logKnownPatchFailureHints(app, failed);
        }
      } catch (err) {
        console.warn(`Could not parse result file for ${app.label}: ${err.message}`);
      }
    }

    if (patchProc.status !== 0) {
      console.error(`Patcher failed for ${app.label}. Check stdout logs above.`);
      if (env("CONTINUE_ON_ERROR") !== "true") {
        throw new Error(`Patching failed for ${app.label}.`);
      }
    } else {
      console.log(`\nSuccessfully patched ${app.label}!`);
    }

    await renameVersionedBuildOutput(app, version);
    if (existsSync(app.output)) {
      console.log(`Patched APK output: ${app.output}`);
    }
  }

  // 4. Generate and write build summary
  console.log(`\n==================================================`);
  console.log(`Piko Build Run Summary`);
  console.log(`==================================================`);

  let summaryMd = `### Patching Results\n\n`;

  for (const targetId of targets) {
    const app = appConfigs[targetId];
    if (!app) continue;

    summaryMd += `#### ${app.label}\n`;
    const success = existsSync(app.output);
    if (success) {
      console.log(`- ${app.label}: SUCCESS`);
      summaryMd += `- **Status**: Success\n`;
    } else {
      console.log(`- ${app.label}: FAILED`);
      summaryMd += `- **Status**: Failed (Patched APK not generated)\n`;
    }

    if (existsSync(app.result)) {
      try {
        const resultJson = JSON.parse(readFileSync(app.result, "utf8"));
        const appliedCount = Array.isArray(resultJson.appliedPatches) ? resultJson.appliedPatches.length : 0;
        const failedCount = Array.isArray(resultJson.failedPatches) ? resultJson.failedPatches.length : 0;
        console.log(`  Stats: ${appliedCount} patches applied, ${failedCount} patches failed.`);
        summaryMd += `- **Patches Applied**: ${appliedCount}\n`;
        summaryMd += `- **Patches Failed**: ${failedCount}\n`;

        if (failedCount > 0) {
          summaryMd += `  <details><summary>Click to view failed patches</summary>\n\n  \`\`\`\n`;
          for (const entry of resultJson.failedPatches) {
            const name = entry?.patch?.name || entry?.patch || "Unknown";
            const reason = String(entry?.reason || "No reason provided").trim();
            // Keep the full nested exception so root fingerprint/dependency failures are visible.
            const indented = reason
              .split("\n")
              .map((line, index) => (index === 0 ? `  - ${name}: ${line}` : `    ${line}`))
              .join("\n");
            summaryMd += `${indented}\n`;
          }
          const hint = knownPatchFailureHint(app, resultJson.failedPatches);
          if (hint) {
            summaryMd += `\n  ${hint}\n`;
          }
          summaryMd += `  \`\`\`\n  </details>\n`;
        }
      } catch (err) {
        console.error(`  Error parsing result file: ${err.message}`);
        summaryMd += `- **Error**: Failed to parse patch results JSON: ${err.message}\n`;
      }
    } else {
      console.log(`  Stats: No results file found.`);
      summaryMd += `- **Error**: Result JSON not found\n`;
    }
    summaryMd += `\n`;
  }

  writeFileSync(fromRoot("output/build-summary.md"), summaryMd);
  console.log(`\nWritten build summary to output/build-summary.md`);
}

/** Instagram ghost/privacy patches that share chat+inbox action-bar dependencies. */
const INSTAGRAM_GHOST_PRIVACY_PATCHES = new Set([
  "Disable typing status",
  "View DMs anonymously",
  "View live anonymously",
  "View stories anonymously",
]);

function knownPatchFailureHint(app, failedPatches) {
  if (!app || app.id !== "instagram" || !Array.isArray(failedPatches) || failedPatches.length === 0) {
    return "";
  }

  const failedNames = failedPatches.map((entry) => entry?.patch?.name || entry?.patch || "");
  const ghostFailures = failedNames.filter((name) => INSTAGRAM_GHOST_PRIVACY_PATCHES.has(name));
  if (ghostFailures.length === 0) {
    return "";
  }

  const reasons = failedPatches
    .map((entry) => String(entry?.reason || ""))
    .join("\n");
  const looksLikeSharedDependency =
    /depends on "BytecodePatch@/i.test(reasons) || /Failed to match the fingerprint/i.test(reasons);

  if (!looksLikeSharedDependency) {
    return "";
  }

  return [
    "Note: These Instagram privacy/ghost patches all depend on shared unnamed",
    "chat/inbox action-bar bytecode patches in crimera/piko. On piko v3.8.0-dev.3+",
    "the new inbox action-bar fingerprint often fails on Instagram 435.x, which",
    "cascades to all four patches. Workaround: set patches_version to `latest`",
    "(stable v3.7.0) or `v3.8.0-dev.2` until upstream fixes the fingerprint.",
  ].join(" ");
}

function logKnownPatchFailureHints(app, failedPatches) {
  const hint = knownPatchFailureHint(app, failedPatches);
  if (hint) {
    console.error(`\n${hint}`);
  }
}

async function renameVersionedBuildOutput(app, version) {
  if (!existsSync(app.output)) return;

  const outputVersion = buildResultVersion(app) || version || "unknown";
  const safeVersion = safeNamePart(outputVersion);
  const safeArch = safeNamePart(displayArch(app.apkmirrorArch || env("APKMIRROR_ARCH") || "arm64-v8a"));
  const destination = join(dirname(app.output), `${app.id}-${safeVersion}-${safeArch}-patched.apk`);

  if (resolve(destination) !== resolve(app.output)) {
    rmSync(destination, { force: true });
    renameSync(app.output, destination);
    app.output = destination;
    console.log(`${app.label}: renamed APK output to ${app.output}`);
  }

  updateBuildResultOutput(app, outputVersion, displayArch(app.apkmirrorArch || env("APKMIRROR_ARCH") || "arm64-v8a"));
}

function downloadGoogleDriveInput(app) {
  const source = googleDriveSource(app);
  const python = env("PYTHON_BIN") || "python";
  const destination = app.input;
  const args = [
    "-m", "gdown",
    "--fuzzy",
    "--continue",
    "-O", destination,
    source,
  ];

  console.log(`Downloading custom ${app.label} input from Google Drive...`);
  rmSync(destination, { force: true });
  const proc = spawnSync(python, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (proc.stdout?.trim()) {
    console.log(proc.stdout.trim());
  }
  if (proc.stderr?.trim()) {
    console.error(proc.stderr.trim());
  }
  if (proc.status !== 0) {
    throw new Error(`Google Drive download failed for ${app.label}.`);
  }
  if (!existsSync(destination) || statSync(destination).size === 0) {
    throw new Error(`Google Drive download did not create a usable file at ${destination}.`);
  }

  app.input = destination;
  return destination;
}

function googleDriveSource(app) {
  const value = (app.googleDriveUrl || app.googleDriveFileId || "").trim();
  if (!value) {
    throw new Error(`${app.label}: Google Drive source is empty.`);
  }

  if (/^https?:\/\//i.test(value)) {
    return value;
  }

  if (/^[A-Za-z0-9_-]{10,}$/.test(value)) {
    return `https://drive.google.com/uc?id=${encodeURIComponent(value)}`;
  }

  throw new Error(`${app.label}: Google Drive input must be a Drive URL or file ID.`);
}

function readCustomInputMetadata(app, filePath) {
  const python = env("PYTHON_BIN") || "python";
  const script = String.raw`
import json
import struct
import sys
import zipfile
from pathlib import Path

path = Path(sys.argv[1])

def text_value(data, *keys):
    for key in keys:
        value = data.get(key)
        if value is not None and str(value).strip():
            return str(value).strip()
    return ""

def metadata_from_json(data, source):
    if not isinstance(data, dict):
        return {}
    return {
        "source": source,
        "packageName": text_value(data, "pname", "package_name", "packageName", "package"),
        "version": text_value(data, "release_version", "version_name", "versionName", "version"),
        "versionCode": text_value(data, "versioncode", "version_code", "versionCode"),
        "title": text_value(data, "apk_title", "release_title", "name"),
    }

def read_length8(data, offset):
    value = data[offset]
    offset += 1
    if value & 0x80:
        value = ((value & 0x7f) << 8) | data[offset]
        offset += 1
    return value, offset

def read_length16(data, offset):
    value = struct.unpack_from("<H", data, offset)[0]
    offset += 2
    if value & 0x8000:
        value = ((value & 0x7fff) << 16) | struct.unpack_from("<H", data, offset)[0]
        offset += 2
    return value, offset

def parse_string_pool(data, offset):
    chunk_start = offset
    _, header_size, chunk_size = struct.unpack_from("<HHI", data, offset)
    string_count, _, flags, strings_start, _ = struct.unpack_from("<IIIII", data, offset + 8)
    offsets_start = offset + header_size
    is_utf8 = bool(flags & 0x100)
    strings = []

    for index in range(string_count):
        string_offset = struct.unpack_from("<I", data, offsets_start + index * 4)[0]
        cursor = chunk_start + strings_start + string_offset
        if is_utf8:
            _, cursor = read_length8(data, cursor)
            byte_length, cursor = read_length8(data, cursor)
            strings.append(data[cursor:cursor + byte_length].decode("utf-8", "replace"))
        else:
            char_length, cursor = read_length16(data, cursor)
            byte_length = char_length * 2
            strings.append(data[cursor:cursor + byte_length].decode("utf-16le", "replace"))

    return strings, chunk_start + chunk_size

def string_at(strings, index):
    if index == 0xffffffff or index < 0 or index >= len(strings):
        return ""
    return strings[index]

def typed_value(strings, raw_value, data_type, value):
    raw = string_at(strings, raw_value)
    if raw:
        return raw
    if data_type == 0x03:
        return string_at(strings, value)
    if data_type in (0x10, 0x11):
        return str(value)
    if data_type == 0x12:
        return "true" if value else "false"
    return str(value) if value else ""

def parse_binary_manifest(manifest):
    try:
        _, _, file_size = struct.unpack_from("<HHI", manifest, 0)
        offset = 8
        strings = []

        while offset < min(file_size, len(manifest)):
            chunk_type, header_size, chunk_size = struct.unpack_from("<HHI", manifest, offset)
            if chunk_size <= 0:
                break
            if chunk_type == 0x0001:
                strings, offset = parse_string_pool(manifest, offset)
                continue
            if chunk_type == 0x0102:
                element_offset = offset + header_size
                name_index = struct.unpack_from("<I", manifest, element_offset + 4)[0]
                element_name = string_at(strings, name_index)
                if element_name == "manifest":
                    attr_start, attr_size, attr_count = struct.unpack_from("<HHH", manifest, element_offset + 8)
                    attrs = {}
                    attrs_offset = element_offset + attr_start
                    for index in range(attr_count):
                        attr_offset = attrs_offset + index * attr_size
                        attr_name = string_at(strings, struct.unpack_from("<I", manifest, attr_offset + 4)[0])
                        raw_value = struct.unpack_from("<I", manifest, attr_offset + 8)[0]
                        data_type = manifest[attr_offset + 15]
                        value = struct.unpack_from("<I", manifest, attr_offset + 16)[0]
                        attrs[attr_name] = typed_value(strings, raw_value, data_type, value)
                    return {
                        "source": "AndroidManifest.xml",
                        "packageName": attrs.get("package", ""),
                        "version": attrs.get("versionName", ""),
                        "versionCode": attrs.get("versionCode", ""),
                    }
            offset += chunk_size
    except Exception:
        return {}
    return {}

metadata = {}
try:
    with zipfile.ZipFile(path) as archive:
        names = archive.namelist()
        lower_names = [name.lower() for name in names]
        root_manifest = "androidmanifest.xml" in lower_names
        nested_apks = [name for name in names if name.lower().endswith(".apk")]
        preferred = ["info.json", "manifest.json"]
        candidates = []
        for wanted in preferred:
            candidates.extend(name for name in names if name.lower() == wanted)
        candidates.extend(name for name in names if name.lower().endswith(".json") and name not in candidates)

        for name in candidates:
            try:
                data = json.loads(archive.read(name).decode("utf-8"))
            except Exception:
                continue

            candidate = metadata_from_json(data, name)
            if candidate.get("version") or candidate.get("packageName"):
                metadata = {key: value for key, value in candidate.items() if value}
                break
        if not metadata and "AndroidManifest.xml" in names:
            metadata = {key: value for key, value in parse_binary_manifest(archive.read("AndroidManifest.xml")).items() if value}
        if root_manifest:
            metadata["fileType"] = "apk"
        elif nested_apks:
            metadata["fileType"] = "apkm"
except zipfile.BadZipFile:
    pass

print(json.dumps(metadata))
`;

  const proc = spawnSync(python, ["-c", script, filePath], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (proc.stderr?.trim()) {
    console.warn(`${app.label}: package metadata reader warning: ${proc.stderr.trim()}`);
  }
  if (proc.status !== 0) {
    console.warn(`${app.label}: package metadata reader exited with ${proc.status}.`);
    return {};
  }

  try {
    return JSON.parse(proc.stdout || "{}") || {};
  } catch (error) {
    console.warn(`${app.label}: could not parse package metadata: ${error.message}`);
    return {};
  }
}

function normalizeCustomInputPath(app, filePath, metadata) {
  const extensionByType = {
    apk: ".apk",
    apkm: ".apkm",
    xapk: ".xapk",
    apks: ".apks",
  };
  const expectedExtension = extensionByType[String(metadata.fileType || "").toLowerCase()];
  if (!expectedExtension || extname(filePath).toLowerCase() === expectedExtension) {
    return filePath;
  }

  const destination = filePath.slice(0, filePath.length - extname(filePath).length) + expectedExtension;
  rmSync(destination, { force: true });
  renameSync(filePath, destination);
  app.input = destination;
  console.log(`${app.label}: detected ${expectedExtension.slice(1).toUpperCase()} input; renamed custom file to ${destination}.`);
  return destination;
}

function updateBuildResultOutput(app, version, arch) {
  if (!existsSync(app.result)) return;

  try {
    const result = JSON.parse(readFileSync(app.result, "utf8"));
    writeFileSync(app.result, JSON.stringify({
      ...result,
      packageVersion: result.packageVersion || version,
      artifactArch: arch,
      output: app.output,
      artifactName: basename(app.output),
    }, null, 2));
  } catch (error) {
    console.warn(`Could not update result metadata for ${app.label}: ${error.message}`);
  }
}

function displayArch(arch) {
  return arch === "armeabi-v7a" ? "arm-v7a" : arch;
}

function buildResultVersion(app) {
  if (!existsSync(app.result)) return "";

  try {
    const result = JSON.parse(readFileSync(app.result, "utf8"));
    return result.packageVersion || "";
  } catch {
    return "";
  }
}

function compareVersions(a, b) {
  const left = versionSortParts(a);
  const right = versionSortParts(b);
  const length = Math.max(left.length, right.length);

  for (let index = 0; index < length; index += 1) {
    const leftPart = left[index] ?? 0;
    const rightPart = right[index] ?? 0;
    if (leftPart === rightPart) continue;
    if (typeof leftPart === "number" && typeof rightPart === "number") return leftPart - rightPart;
    return String(leftPart).localeCompare(String(rightPart));
  }

  return 0;
}

function versionSortParts(version) {
  return String(version)
    .split(/(\d+)/)
    .filter(Boolean)
    .map((part) => (/^\d+$/.test(part) ? Number(part) : part.toLowerCase()));
}

function safeNamePart(value) {
  return String(value || "unknown")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "unknown";
}

function parseJsonArrayEnv(name) {
  const value = env(name);
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    console.warn(`Could not parse JSON array from environment variable ${name}: ${error.message}`);
    return [];
  }
}

function runPythonJsonDownloader(app, sourceLabel, args) {
  const proc = spawnSync("python", args, { stdio: ["inherit", "pipe", "inherit"] });
  if (proc.status !== 0) {
    console.error(`${sourceLabel} downloader process failed with exit code ${proc.status}`);
    return "";
  }
  try {
    const stdoutStr = proc.stdout.toString().trim();
    const jsonMatch = stdoutStr.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      console.error(`${sourceLabel} stdout did not contain JSON: ${stdoutStr}`);
      return "";
    }
    const metadata = JSON.parse(jsonMatch[0]);
    if (!metadata.path || !existsSync(metadata.path)) {
      console.error(`${sourceLabel} download path ${metadata.path} does not exist.`);
      return "";
    }
    const moved = moveDownloadedInput(app, metadata.path);
    const verLabel = metadata.version ? ` v${metadata.version}` : "";
    const codeLabel = metadata.versionCode ? ` (versionCode ${metadata.versionCode})` : "";
    console.log(`Successfully downloaded ${app.label}${verLabel}${codeLabel} from ${sourceLabel}: ${moved}`);
    return moved;
  } catch (err) {
    console.error(`Error parsing ${sourceLabel} download output: ${err.message}`);
    return "";
  }
}

function moveDownloadedInput(app, sourcePath) {
  const ext = extname(sourcePath).toLowerCase() || ".apk";
  const targetPath = app.input.slice(0, app.input.length - extname(app.input).length) + ext;
  if (resolve(sourcePath) !== resolve(targetPath)) {
    if (existsSync(targetPath)) {
      rmSync(targetPath, { force: true });
    }
    renameSync(sourcePath, targetPath);
  }
  return targetPath;
}

function apkeepAssetName() {
  if (process.platform === "win32" && process.arch === "x64") return "apkeep-x86_64-pc-windows-msvc.exe";
  if (process.platform === "linux" && process.arch === "x64") return "apkeep-x86_64-unknown-linux-gnu";
  if (process.platform === "linux" && process.arch === "arm64") return "apkeep-aarch64-unknown-linux-gnu";
  throw new Error(`Unsupported platform for automatic apkeep download: ${process.platform}/${process.arch}`);
}

async function ensureApkeep() {
  const apkeepPath = join(paths.tools, process.platform === "win32" ? "apkeep.exe" : "apkeep");
  if (existsSync(apkeepPath) && statSync(apkeepPath).size > 0) {
    if (process.platform !== "win32") {
      chmodSync(apkeepPath, 0o755);
    }
    return apkeepPath;
  }

  const assetName = apkeepAssetName();
  const release = await githubJson("https://api.github.com/repos/EFForg/apkeep/releases/latest");
  const asset = release.assets?.find((a) => a.name === assetName);
  if (!asset) {
    throw new Error(`No ${assetName} release asset found for EFForg/apkeep ${release.tag_name}`);
  }

  console.log(`Downloading EFForg/apkeep ${release.tag_name}: ${asset.name}`);
  await downloadFile(asset.browser_download_url, apkeepPath);
  if (process.platform !== "win32") {
    chmodSync(apkeepPath, 0o755);
  }
  if (!existsSync(apkeepPath) || statSync(apkeepPath).size === 0) {
    throw new Error(`Downloaded apkeep binary at ${apkeepPath} is missing or empty.`);
  }
  return apkeepPath;
}

function findDownloadedPackage(directory) {
  if (!existsSync(directory)) return "";
  const entries = readdirSync(directory, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      const nested = findDownloadedPackage(fullPath);
      if (nested) return nested;
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase();
      if ([".apk", ".apkm", ".xapk", ".apks"].includes(ext) && statSync(fullPath).size > 0) {
        return fullPath;
      }
    }
  }
  return "";
}

async function downloadWithApkeep(app, version) {
  const apkeep = await ensureApkeep();
  const apkeepDir = join(paths.tmp, "apkeep", app.id);
  const appId = `${app.packageName}@${version}`;
  const arch = String(app.apkmirrorArch || "").split(/[\s,]+/).find(Boolean) || "";

  const optionSets = arch
    ? [
        ["acknowledge_dangers=true", `arch=${arch}`],
        ["acknowledge_dangers=true"],
      ]
    : [["acknowledge_dangers=true"]];

  let lastError = "apkeep produced no APK/XAPK file";
  for (const options of optionSets) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      rmSync(apkeepDir, { recursive: true, force: true });
      mkdirSync(apkeepDir, { recursive: true });
      const joinedOptions = options.join(",");
      console.log(`Downloading ${app.label} ${version} with apkeep (${appId}, options=${joinedOptions}, attempt ${attempt}/2)...`);
      const proc = spawnSync(
        apkeep,
        ["-a", appId, "-d", "apk-pure", "-o", joinedOptions, apkeepDir],
        { stdio: "inherit" }
      );
      if (proc.error) {
        lastError = proc.error.message;
        continue;
      }
      const candidate = findDownloadedPackage(apkeepDir);
      if (proc.status === 0 && candidate) {
        return moveDownloadedInput(app, candidate);
      }
      lastError = proc.status !== 0
        ? `apkeep exited with status ${proc.status} (options=${joinedOptions})`
        : `apkeep exited 0 but no package file found (options=${joinedOptions})`;
    }
  }

  throw new Error(lastError);
}
