#!/usr/bin/env python3
"""Download an exact Google Play split bundle through the public APK proxy.

The proxy obtains the files from Google Play's delivery service and exposes
the requested version code in its response.  This is used as a last-resort
source for Facebook because APKMirror is periodically unavailable to CI and
other mirrors frequently return a nearby delivery code.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path


API_BASE = "https://apk.niek.nl/api/download"
USER_AGENT = "Morph-build/1.0 (+https://github.com/mistu01/Morph)"


def download(url: str, destination: Path, expected_size: int | None = None) -> None:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=180) as response:
        if response.status != 200:
            raise RuntimeError(f"Google Play delivery returned HTTP {response.status}")
        content_length = int(response.headers.get("content-length", "0") or 0)
        if expected_size and content_length and content_length != expected_size:
            raise RuntimeError(
                f"Google Play delivery size mismatch: {content_length} != {expected_size}"
            )
        with destination.open("wb") as handle:
            shutil.copyfileobj(response, handle, length=1024 * 1024)
    if expected_size and destination.stat().st_size != expected_size:
        raise RuntimeError(
            f"Google Play download was truncated: {destination.stat().st_size} != {expected_size}"
        )


def verify_base_apk(path: Path, package: str, version: str, code: int) -> None:
    aapt2 = shutil.which("aapt2")
    sdk_root = os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT")
    if not aapt2 and sdk_root:
        executable = "aapt2.exe" if os.name == "nt" else "aapt2"
        build_tools = Path(sdk_root) / "build-tools"
        aapt2 = max(build_tools.glob(f"*/{executable}"), default=None)
    if not aapt2:
        raise RuntimeError("Google Play omitted the version name and Android SDK aapt2 is unavailable")

    badging = subprocess.check_output([str(aapt2), "dump", "badging", str(path)], text=True, encoding="utf-8")
    package_line = next((line for line in badging.splitlines() if line.startswith("package: ")), "")
    fields = dict(re.findall(r"(\w+)='([^']*)'", package_line))
    actual = (fields.get("name"), fields.get("versionName"), fields.get("versionCode"))
    if actual != (package, version, str(code)):
        raise RuntimeError(f"Google Play base APK identifies as {actual}, expected {package} {version} ({code})")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package-name", required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--version-code", required=True, type=int)
    parser.add_argument("--arch", default="arm64-v8a")
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args()

    arch = {"arm64-v8a": "arm64", "armeabi-v7a": "arm", "x86_64": "amd64", "x86": "x86"}.get(args.arch)
    if not arch:
        raise SystemExit(f"Unsupported Google Play architecture: {args.arch}")

    query = urllib.parse.urlencode({"vc": args.version_code, "arch": arch, "fetch": "1"})
    endpoint = f"{API_BASE}/{urllib.parse.quote(args.package_name, safe='')}?{query}"
    request = urllib.request.Request(endpoint, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=90) as response:
        if response.status != 200:
            raise RuntimeError(f"Google Play metadata returned HTTP {response.status}")
        metadata = json.loads(response.read().decode("utf-8"))

    actual_code = int(metadata.get("versionCode", 0))
    actual_version = str(metadata.get("versionName") or "").strip()
    if actual_code != args.version_code or (actual_version and actual_version != args.version):
        raise RuntimeError(
            "Google Play returned a different build: "
            f"{actual_version} ({actual_code}), expected {args.version} ({args.version_code})"
        )

    files = metadata.get("files") or []
    if not files:
        raise RuntimeError("Google Play metadata contained no split files")
    if not any(item.get("type") == "base" for item in files):
        raise RuntimeError("Google Play metadata contained no base APK")

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    output = out_dir / f"{args.package_name}-{args.version}-{args.version_code}.xapk"

    with tempfile.TemporaryDirectory(prefix="googleplay-", dir=out_dir) as temp_name:
        temp_dir = Path(temp_name)
        downloaded: list[tuple[str, Path]] = []
        for item in files:
            name = Path(str(item.get("name", ""))).name
            url = str(item.get("url", ""))
            if not name or not url or not name.lower().endswith(".apk"):
                raise RuntimeError(f"Invalid Google Play file entry: {item!r}")
            path = temp_dir / name
            print(f"Downloading Google Play split {name}...", file=sys.stderr)
            download(url, path, int(item.get("size", 0) or 0))
            if not actual_version and item.get("type") == "base":
                verify_base_apk(path, args.package_name, args.version, args.version_code)
                actual_version = args.version
            downloaded.append((name, path))

        manifest = {
            "xapk_version": 2,
            "package_name": args.package_name,
            "version_code": str(args.version_code),
            "version_name": args.version,
            "split_apks": [
                {"file": name, "id": "base" if item.get("type") == "base" else name.removesuffix(".apk")}
                for item, (name, _) in zip(files, downloaded)
            ],
            "total_size": sum(path.stat().st_size for _, path in downloaded),
        }
        with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_STORED) as bundle:
            bundle.writestr("manifest.json", json.dumps(manifest, indent=2) + "\n")
            for name, path in downloaded:
                bundle.write(path, name)

    print(json.dumps({
        "appName": args.package_name,
        "packageName": args.package_name,
        "downloadUrl": endpoint,
        "path": str(output),
        "filename": output.name,
        "requestedVersionCode": str(args.version_code),
        "versionCode": str(actual_code),
        "version": actual_version,
        "fileType": "XAPK",
        "source": "google-play-delivery",
    }))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:  # noqa: BLE001 - CLI should report the exact source failure
        print(f"Google Play exact download failed: {error}", file=sys.stderr)
        raise SystemExit(1)
