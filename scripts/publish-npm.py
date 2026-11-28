"""Publish an npm version once, while preserving registry and authentication failures."""
import json
import os
from pathlib import Path
import subprocess


def main():
    """Permit a retry only when npm already contains this exact package version."""
    package = json.loads(Path("package.json").read_text())
    result = subprocess.run(["npm", "view", f"{package['name']}@{package['version']}", "version", "gitHead", "--json"], text=True, capture_output=True)
    if result.returncode == 0:
        existing = json.loads(result.stdout)
        if isinstance(existing, list) and len(existing) == 1:
            existing = existing[0]
        if not isinstance(existing, dict) or existing.get("version") != package["version"]:
            raise ValueError("Registry returned an unexpected version")
        if existing.get("gitHead") != os.environ["RELEASE_SHA"]:
            raise ValueError("Existing npm version belongs to a different source commit; investigate before retrying")
        print("npm version already published; completing release checkpoint")
        return
    # npm emits structured errors on stdout or stderr, depending on CLI version.
    error = None
    for output in [result.stdout, result.stderr]:
        try:
            error = json.loads(output).get("error", {})
        except (ValueError, AttributeError):
            continue
        if error:
            break
    if not error or error.get("code") != "E404":
        raise RuntimeError("npm registry lookup failed; inspect credentials and registry availability")
    subprocess.run(["npm", "publish", "--provenance", "--access", "public"], check=True)


if __name__ == "__main__":
    main()
