"""Offline smoke checks for the built interpreter and dependency-build guard."""

import json
from pathlib import Path
import shutil
import subprocess
import sys


def run(*args):
    return subprocess.run([str(arg) for arg in args], text=True, check=True,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout


def main():
    output = Path(sys.argv[1]).resolve(strict=True)
    if not output.is_relative_to("/checks"):
        raise RuntimeError("Test output must be bound inside /checks")
    uvr = json.loads(run("/app/.venv-uvr/bin/python", "-B", "/app/uvr/verify.py"))
    base = json.loads(run("/app/.venv/bin/python", "-B", "-c", "import importlib.util,json,onnx,torch; print(json.dumps({'onnx':onnx.__version__,'onnx_path':onnx.__file__,'torch':torch.__version__,'uvr_visible':importlib.util.find_spec('audio_separator') is not None}))"))
    assert base["onnx"] == "1.23.1"
    assert base["onnx_path"].startswith("/app/.venv/")
    assert base["torch"] == "2.11.0+cu128" and not base["uvr_visible"]
    run("/app/.venv/bin/python", "-B", "-m", "pip", "check")
    run("/app/.venv-uvr/bin/python", "-B", "-m", "pip", "check")
    source = output / "changed-dependencies"
    shutil.copytree("/app/uvr", source)
    (source / "requirements.in").write_text("audio-separator==0.47.0\n")
    rejected = subprocess.run(["/app/.venv/bin/python", "-B", "/app/uvr/dependency_manifest.py", str(source)],
                              text=True, capture_output=True)
    assert rejected.returncode != 0 and "dependencies changed" in rejected.stderr
    report = {"ok": True, "base": base, "uvr": uvr,
              "checks": ["UVR imports in a read-only container", "RVC package visibility remains isolated",
                         "both pip checks", "changed dependency inputs are rejected"]}
    (output / "environment-report.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
