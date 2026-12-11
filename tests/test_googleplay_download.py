import contextlib
import io
import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from scripts import googleplay_download


class GooglePlayDownloadTest(unittest.TestCase):
    package = "com.facebook.katana"
    version = "589.0.0.103.55"
    code = 707827137

    def setUp(self):
        self.directory = self.enterContext(tempfile.TemporaryDirectory())
        self.metadata = {
            "packageName": self.package,
            "versionCode": self.code,
            "versionName": "",
            "files": [{"name": "base.apk", "type": "base", "url": "https://example.invalid/base.apk"}],
        }

    def run_download(self, *, package=None, version=None, code=None):
        metadata_response = io.BytesIO(json.dumps(self.metadata).encode())
        metadata_response.status = 200
        badging = f"package: name='{package or self.package}' versionCode='{code or self.code}' versionName='{version or self.version}'\n"
        args = [
            "googleplay_download.py", "--package-name", self.package, "--version", self.version,
            "--version-code", str(self.code), "--out-dir", self.directory,
        ]
        stdout = io.StringIO()
        with (
            patch.object(sys, "argv", args),
            patch("urllib.request.urlopen", return_value=metadata_response),
            patch("shutil.which", return_value="aapt2"),
            patch("subprocess.check_output", return_value=badging),
            patch.object(googleplay_download, "download", side_effect=lambda url, path, size: path.write_bytes(b"APK")),
            contextlib.redirect_stdout(stdout),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            self.assertEqual(googleplay_download.main(), 0)
        return json.loads(stdout.getvalue())

    def test_empty_version_name_is_read_from_base_apk(self):
        result = self.run_download()
        self.assertEqual(result["version"], self.version)
        with zipfile.ZipFile(result["path"]) as bundle:
            manifest = json.loads(bundle.read("manifest.json"))
            self.assertEqual(manifest["version_name"], self.version)
            self.assertEqual(manifest["version_code"], str(self.code))

    def test_empty_version_name_requires_matching_manifest(self):
        for overrides in ({"version": "588.0.0.42.55"}, {"code": 707827135}, {"package": "com.facebook.orca"}):
            with self.subTest(overrides=overrides), self.assertRaisesRegex(RuntimeError, "base APK"):
                self.run_download(**overrides)
        self.assertEqual(list(Path(self.directory).glob("*.xapk")), [])

    def test_wrong_proxy_version_code_still_fails(self):
        self.metadata["versionCode"] = 707827135
        with self.assertRaisesRegex(RuntimeError, "Google Play returned a different build"):
            self.run_download()

    def test_wrong_proxy_version_name_still_fails(self):
        self.metadata["versionName"] = "588.0.0.42.55"
        with self.assertRaisesRegex(RuntimeError, "Google Play returned a different build"):
            self.run_download()


if __name__ == "__main__":
    unittest.main()
