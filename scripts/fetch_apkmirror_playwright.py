#!/usr/bin/env python3
"""Download APKMirror APKs/bundles with a real browser (Playwright).

Why this exists: APKMirror serves a Cloudflare JavaScript/cookie challenge
to datacenter IPs, so the scripted downloader in scripts/apkmirror_download.py
(curl_cffi + cloudscraper + urllib) gets HTTP 403 on every version page and
never reaches variant selection. A real Chromium session passes the same
challenge — a browser download of the exact Facebook 588.0.0.42.55 bundle
(code 707615136) succeeded from APKMirror on 2026-11-26, while the scripted
downloader failed the same day.

This script reuses the pure helpers from apkmirror_download.py (variant
parsing, arch/dpi selection, split-archive combining, JSON metadata) and
replaces only the network layer: pages are loaded in Playwright Chromium,
and each variant is downloaded through the browser's download event, so
Cloudflare cookies and the challenge are handled exactly as a human visit.

CLI and stdout JSON shape match scripts/apkmirror_download.py, so
.github/scripts/build-hushfacebook.sh can call either downloader
interchangeably. Only the Python standard library plus playwright and
beautifulsoup4 (both already used by the existing downloaders) are needed.
Playwright + Chromium are installed by .github/workflows/build-hushfacebook.yml
("Install browser tooling for Facebook scraper") before the build step runs.

Progress goes to stderr (the build script saves it and prints the tail on
failure); stdout carries only the final JSON, so it stays parseable. Each
invocation has a 5-minute overall budget and each page load is capped at
60 seconds, so a stuck Cloudflare challenge fails fast instead of
retrying silently for half an hour.

Usage: fetch_apkmirror_playwright.py --app-name Facebook \
    --package-name com.facebook.katana --org meta-platforms-inc --repo facebook \
    --slug facebook --out-dir .cache/hushfacebook-apkmirror-707615136 \
    --version 588.0.0.42.55 --version-code 707615136 --arch arm64-v8a \
    --dpi any --type bundle
"""

import argparse
import json
import os
import re
import sys
import tempfile
import time
from pathlib import Path

# Pure helpers from the scripted downloader: no network calls at import time
# beyond creating a curl session object (unused here).
sys.path.insert(0, str(Path(__file__).resolve().parent))
from apkmirror_download import (  # noqa: E402
    BASE_URL,
    absolute_url,
    combine_split_archives,
    ensure_compatible_variant_set,
    format_bytes,
    metadata_for_combined_variants,
    metadata_for_single_variant,
    parse_variants,
    selected_variants_for_arches,
)

CHALLENGE_MARKERS = ("Just a moment...", "Enable JavaScript and cookies to continue")

# Fail fast: one Playwright invocation gets at most 5 minutes total. Run #29
# spent ~37 minutes silently retrying APKMirror pages because each page load
# retried for up to 3 minutes and the build script discarded stderr, so the
# workflow log showed nothing until the run failed.
PLAYWRIGHT_BUDGET_SECONDS = 300

_START = time.time()


def log(*a):
    print(f"[{time.time() - _START:6.0f}s]", *a, file=sys.stderr, flush=True)


def _check_budget(deadline, stage):
    if time.time() > deadline:
        raise RuntimeError(
            f"Playwright APKMirror download exceeded its {PLAYWRIGHT_BUDGET_SECONDS // 60}-minute budget at: {stage}"
        )


def _launch_browser(p):
    """Launch Chromium the same way fetch_uptodown.py does."""
    launch_kwargs = dict(
        headless=not os.environ.get("DISPLAY") and os.environ.get("HEADED") != "1",
        args=["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
    )
    try:
        browser = p.chromium.launch(channel="chrome", **launch_kwargs)
        log("browser: real Google Chrome")
    except Exception as e:
        log(f"chrome channel unavailable ({e}); falling back to chromium")
        browser = p.chromium.launch(**launch_kwargs)
    return browser


def _wait_for_page(page, url, selector, timeout=30000):
    """Load a page and wait out any Cloudflare challenge.

    APKMirror's challenge page has neither the variants table nor a download
    button, so waiting for a content selector (instead of a fixed sleep) both
    proves the challenge passed and fails fast when it did not. Capped at
    60 seconds per page: a challenge that has not cleared by then is not
    going to clear in this session, and retrying longer only burns CI time.
    """
    deadline = time.time() + 60
    last_err = None
    while time.time() < deadline:
        try:
            page.goto(url, wait_until="domcontentloaded", timeout=30000)
        except Exception as e:  # noqa: BLE001 - timeouts happen on challenge pages
            last_err = e
            log(f"goto {url} failed ({e}); retrying")
            time.sleep(2)
            continue
        if any(m in page.content() for m in CHALLENGE_MARKERS):
            log("Cloudflare challenge page shown; waiting for it to clear...")
            try:
                page.wait_for_selector(selector, timeout=timeout)
                return
            except Exception as e:  # noqa: BLE001
                last_err = e
                log(f"challenge did not clear ({e}); reloading")
                time.sleep(2)
                continue
        try:
            page.wait_for_selector(selector, timeout=30000)
            return
        except Exception as e:  # noqa: BLE001
            last_err = e
            log(f"selector {selector} not found on {url} ({e}); reloading")
            time.sleep(2)
    raise RuntimeError(f"APKMirror page did not load usable content: {url} ({last_err})")


def _soup(page, url, selector):
    from bs4 import BeautifulSoup

    _wait_for_page(page, url, selector)
    return BeautifulSoup(page.content(), "html.parser")


def _version_page_url(page, org, repo, requested, slug):
    """Resolve the APKMirror version page, mirroring apkmirror_download.py.

    Tries the direct release URLs for both orgs (meta-platforms-inc and
    facebook-2), then falls back to scraping the app's version list.
    """
    from bs4 import BeautifulSoup

    if requested and requested not in {"latest", "stable"}:
        requested_clean = re.sub(
            r"-+(arm64-v8a|arm64_v8a|arm64|armeabi-v7a|armeabi_v7a|armv7|arm-v7a|armeabi|x86_64|x86-64|x86|mips|mips64|universal)$",
            "",
            requested,
            flags=re.IGNORECASE,
        )
        release_slug = slug or repo
        # Only this org's URLs: build-hushfacebook.sh already loops over both
        # orgs and calls this script once per org, so trying both here would
        # double the work (and the retry time) on every failure.
        candidate_orgs = [org]
        dots_to_dashes = requested_clean.replace(".", "-")
        urls = []
        for c_org in candidate_orgs:
            urls.extend([
                f"{BASE_URL}/apk/{c_org}/{repo}/{release_slug}-{dots_to_dashes}-release/",
                f"{BASE_URL}/apk/{c_org}/{repo}/{release_slug}-{dots_to_dashes}/",
            ])
        for url in urls:
            log(f"trying version page candidate: {url}")
            try:
                _wait_for_page(page, url, ".variants-table", timeout=30000)
                return {"name": requested_clean, "url": url}
            except Exception as e:  # noqa: BLE001 - try the next candidate URL
                log(f"version page candidate unavailable: {url} ({e})")
        # Scrape the version list for a matching name.
        list_url = f"{BASE_URL}/apk/{org}/{repo}/"
        soup = _soup(page, list_url, '.listWidget:has(a[name="all_versions"])')
        version_list = soup.select_one('.listWidget:has(a[name="all_versions"])')
        if version_list:
            for row in version_list.select(".table-row"):
                link = row.select_one(".table-cell:nth-of-type(2) a[href]")
                if not link:
                    continue
                name = link.get_text(" ", strip=True)
                href = link.get("href")
                if not name or not href:
                    continue

                def clean(v: str) -> str:
                    v = v.lower().strip()
                    v = re.sub(r"[-_]", ".", v)
                    v = re.sub(r"\b(release|stable|beta|alpha|ripped|prod|final|android)\b", "", v)
                    v = re.sub(r"\.+", ".", v)
                    return v.strip(".")

                if clean(name) == clean(requested_clean) or clean(requested_clean) in clean(name):
                    return {"name": name, "url": absolute_url(href)}
        raise RuntimeError(f"Could not resolve APKMirror version page for {requested}")

    url = f"{BASE_URL}/apk/{org}/{repo}/"
    soup = _soup(page, url, '.listWidget:has(a[name="all_versions"])')
    versions = []
    version_list = soup.select_one('.listWidget:has(a[name="all_versions"])')
    if version_list:
        for row in version_list.select(".table-row"):
            link = row.select_one(".table-cell:nth-of-type(2) a[href]")
            if not link:
                continue
            name = link.get_text(" ", strip=True)
            href = link.get("href")
            if name and href:
                versions.append({"name": name, "url": absolute_url(href)})
    if not versions:
        raise RuntimeError(f"Could not find APKMirror versions for {org}/{repo}")
    if requested == "stable":
        selected = next(
            (item for item in versions if "beta" not in item["name"].lower() and "alpha" not in item["name"].lower()),
            None,
        )
    else:
        selected = versions[0]
    if not selected:
        raise RuntimeError(f"Could not find a suitable APKMirror {requested or 'latest'} version for {org}/{repo}")
    return selected


def _select_variants(page, version_page, args):
    soup = _soup(page, version_page["url"], ".variants-table")
    variants = parse_variants(soup)
    if variants:
        candidates = variants
        if args.version_code:
            candidates = [item for item in variants if item.get("versionCode") == args.version_code]
            if not candidates:
                available = ", ".join(sorted({item.get("versionCode", "") for item in variants if item.get("versionCode")}))
                raise RuntimeError(
                    f"No APKMirror variant has version code {args.version_code}. "
                    f"Codes listed for {version_page['name']}: {available or 'none'}"
                )
        selected = selected_variants_for_arches(candidates, args)
        if selected:
            return selected
    direct = soup.select_one("a.downloadButton[href*='/download/']")
    if direct and not args.version_code:
        return [{
            "version": version_page["name"],
            "type": args.type,
            "arch": args.arch,
            "dpi": args.dpi,
            "url": absolute_url(direct.get("href")),
        }]
    if variants:
        summary = ", ".join(
            f"{item['version']} code={item.get('versionCode', 'unknown')} {item['type']} {item['arch']} {item['dpi']}"
            for item in variants[:24]
        )
        raise RuntimeError(
            f"Could not find APKMirror {args.type.upper()} variant for "
            f"versionCode={args.version_code or 'any'}, arch={args.arch}, dpi={args.dpi}. Available: {summary or 'none'}"
        )
    raise RuntimeError(f"Could not find APKMirror variants at {version_page['url']}")


def _download_variant(page, variant, tmp_path):
    """Download one variant through the browser session.

    Variant page -> "Download APK" button -> download page -> download.php
    link. The download.php URL is fetched with the browser context's own
    request API, so it carries the Cloudflare clearance cookies from the
    session and follows the redirect to the real file instead of being
    challenged again.
    """
    _wait_for_page(page, variant["url"], "a.downloadButton[href*='/download/']")
    button = page.locator("a.downloadButton[href*='/download/']").first
    download_page_url = absolute_url(button.get_attribute("href"))
    _wait_for_page(page, download_page_url, "a[href*='download.php']")
    link = page.locator("a[href*='download.php']").first
    download_php = absolute_url(link.get_attribute("href"))
    log(f"fetching {download_php} via browser session")
    resp = page.context.request.get(
        download_php,
        headers={"Referer": download_page_url},
        timeout=180000,
    )
    if resp.status != 200:
        raise RuntimeError(f"{variant['arch']}: APKMirror file request returned HTTP {resp.status} for {download_php}")
    content_type = resp.headers.get("content-type", "")
    if "text/html" in content_type.lower():
        raise RuntimeError(f"{variant['arch']}: APKMirror returned HTML instead of an APK for {download_php}")
    with tmp_path.open("wb") as output:
        output.write(resp.body())
    if tmp_path.stat().st_size == 0:
        raise RuntimeError(f"APKMirror returned an empty file for {variant['url']}")
    log(f"downloaded {variant['arch']} {variant['dpi']} ({format_bytes(tmp_path.stat().st_size)})")


def main() -> int:
    parser = argparse.ArgumentParser(description="Download APKMirror APKs via a real browser (Playwright).")
    parser.add_argument("--app-name", required=True)
    parser.add_argument("--package-name", required=True)
    parser.add_argument("--org", required=True)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--slug", default="")
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--version", default="latest")
    parser.add_argument("--version-code", default="", help="Select an exact APKMirror variant version code")
    parser.add_argument("--arch", default="universal")
    parser.add_argument("--fallback-arch", default="")
    parser.add_argument("--dpi", default="nodpi")
    parser.add_argument("--type", default="apk", choices=["apk", "bundle"])
    parser.add_argument("--out-file", default="")
    args = parser.parse_args()

    from playwright.sync_api import sync_playwright

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    deadline = time.time() + PLAYWRIGHT_BUDGET_SECONDS
    log(
        f"Playwright APKMirror: org={args.org} version={args.version} "
        f"code={args.version_code or 'any'} arch={args.arch} "
        f"budget={PLAYWRIGHT_BUDGET_SECONDS}s"
    )

    with sync_playwright() as p:
        browser = _launch_browser(p)
        log("browser launched")
        context = browser.new_context(
            locale="en-US",
            viewport={"width": 1920, "height": 1080},
            user_agent=(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
            ),
        )
        page = context.new_page()

        version_page = _version_page_url(page, args.org, args.repo, args.version, args.slug)
        log(f"version page: {version_page['url']}")
        _check_budget(deadline, "version page resolved")
        variants = _select_variants(page, version_page, args)
        log(f"selected {len(variants)} variant(s) for code {args.version_code or 'any'}")
        _check_budget(deadline, "variants selected")

        if len(variants) == 1:
            variant = variants[0]
            filename = args.out_file or f"{args.repo}-{variant['version']}.apk"
            path = out_dir / filename
            log(f"downloading single variant {variant['arch']} {variant['dpi']}")
            _download_variant(page, variant, path)
            download_url = variant["url"]
            print(json.dumps(metadata_for_single_variant(args, version_page, variant, download_url, download_url, path)))
            browser.close()
            return 0

        if args.type != "bundle":
            raise RuntimeError(f"{args.app_name}: multiple APKMirror variants can only be packed when --type bundle is used.")
        ensure_compatible_variant_set(args.app_name, variants)

        filename = args.out_file or f"{args.repo}-{variants[0]['version']}.apkm"
        path = out_dir / filename

        with tempfile.TemporaryDirectory(prefix="apkmirror-playwright-") as tmp:
            tmp_dir = Path(tmp)
            downloaded = []
            for index, variant in enumerate(variants, start=1):
                _check_budget(deadline, f"variant {index}/{len(variants)} download")
                log(f"downloading variant {index}/{len(variants)}: {variant['arch']} {variant['dpi']}")
                variant_path = tmp_dir / f"{index:02d}-{variant['arch']}-{variant['dpi']}.apkm"
                _download_variant(page, variant, variant_path)
                downloaded.append({
                    "variant": variant,
                    "downloadPage": variant["url"],
                    "downloadUrl": variant["url"],
                    "path": variant_path,
                    "size": format_bytes(variant_path.stat().st_size),
                })
            combine_split_archives(args.app_name, downloaded, path)

        print(json.dumps(metadata_for_combined_variants(args, version_page, downloaded, path)))
        browser.close()
        return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        raise SystemExit(1)
