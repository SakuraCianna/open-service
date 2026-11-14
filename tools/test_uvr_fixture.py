"""Fetch a small, attributed public music fixture in an isolated Docker run."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import urllib.request


ROOT = Path("/test-output")
SOURCE_PAGE = "https://ai.honu.io/papers/htdemucs/index.html"
SOURCE_ROOT = "https://ai.honu.io/papers/htdemucs/audio/Reference/song_1/"
NAMES = ("mixture", "vocals", "drums", "bass", "other")


def main():
    assert Path("/.dockerenv").is_file(), "Use the Docker runtime"
    assert ROOT.is_dir() and not ROOT.is_symlink()
    for name in ("home", "tmp", "cache", "sources", "fixtures"):
        destination = ROOT / name
        destination.mkdir(exist_ok=True)
        assert destination.is_dir() and not destination.is_symlink()
    report_path = ROOT / "fixture-source.json"
    assert not report_path.exists(), "Use a fresh test output directory"
    report = {
        "artist": "The Easton Ellises",
        "title": "Falcon 69",
        "source_page": SOURCE_PAGE,
        "source_label": "CC BY-NC SA",
        "license": "CC BY-NC-SA 3.0",
        "license_evidence": "https://sigsep.github.io/datasets/musdb.html",
        "purpose": "Private noncommercial UVR integration validation, not redistribution",
        "files": [],
    }
    for name in NAMES:
        target = ROOT / "sources" / (name + ".mp3")
        request = urllib.request.Request(SOURCE_ROOT + target.name,
                                         headers={"User-Agent": "Open-Service UVR fixture validation"})
        digest = hashlib.sha256()
        size = 0
        with urllib.request.urlopen(request, timeout=40) as response, target.open("xb") as stream:
            assert response.status == 200
            declared = response.headers.get("Content-Length")
            while block := response.read(65536):
                size += len(block)
                assert size <= 4 * 1024 * 1024, "Unexpectedly large demo asset"
                stream.write(block)
                digest.update(block)
        if declared:
            assert size == int(declared)
        process = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries",
             "format=duration:stream=sample_rate,channels,codec_name", "-of", "json", str(target)],
            cwd=ROOT, env=os.environ.copy(), check=True, capture_output=True, text=True, timeout=20,
        )
        metadata = json.loads(process.stdout)
        duration = float(metadata["format"]["duration"])
        report["files"].append({"name": target.name, "url": SOURCE_ROOT + target.name,
                                "bytes": size, "sha256": digest.hexdigest(),
                                "duration": duration, "metadata": metadata})
    durations = [entry["duration"] for entry in report["files"]]
    assert max(durations) - min(durations) < 0.1
    report["continuous_seconds"] = min(durations)
    report["long_gpu_fixture_eligible"] = min(durations) >= 30
    if report["long_gpu_fixture_eligible"]:
        for name in NAMES:
            subprocess.run(
                ["ffmpeg", "-hide_banner", "-loglevel", "error", "-n", "-i",
                 str(ROOT / "sources" / (name + ".mp3")), "-t", "32", "-ar", "44100",
                 "-ac", "2", "-c:a", "pcm_f32le", str(ROOT / "fixtures" / (name + ".wav"))],
                cwd=ROOT, env=os.environ.copy(), check=True, timeout=30,
            )
        report["derived"] = {"transform": "First up to 32 seconds, stereo float32 PCM WAV at 44.1 kHz",
                             "files": [str(ROOT / "fixtures" / (name + ".wav")) for name in NAMES]}
    with report_path.open("x", encoding="utf-8") as stream:
        json.dump(report, stream, ensure_ascii=False, indent=2)
    print(json.dumps({"report": str(report_path), "bytes": sum(item["bytes"] for item in report["files"]),
                      "continuous_seconds": min(durations),
                      "long_gpu_fixture_eligible": report["long_gpu_fixture_eligible"]}))


def full_track():
    assert Path("/.dockerenv").is_file() and ROOT.is_dir() and not ROOT.is_symlink()
    url = ("https://archive.scene.org/pub/music/groups/enough_records/"
           "enrmp363_the_easton_ellises_-_nightwavs/03_the_easton_ellises_-_falcon_69.mp3")
    page = "https://enoughrecords.scene.org/release/enrmp363"
    publisher_data = "https://enoughrecords.scene.org/build/build.js"
    source = ROOT / "sources" / "full-track-falcon69.mp3"
    report_path = ROOT / "full-track-source.json"
    assert not source.exists() and not report_path.exists(), "Use a fresh fixture target"
    with urllib.request.urlopen(publisher_data, timeout=40) as response:
        catalog = response.read(8 * 1024 * 1024).decode()
    start = catalog.index('cat:"enrmp363"')
    end = catalog.index('cat:"enrmp364"', start)
    entry = catalog[start:end]
    assert url in entry and 'cc:"https://creativecommons.org/licenses/by-nc-sa/4.0/"' in entry
    with (ROOT / "publisher-source.txt").open("x", encoding="utf-8") as stream:
        stream.write(entry)
    digest = hashlib.sha256()
    size = 0
    with urllib.request.urlopen(url, timeout=60) as response, source.open("xb") as stream:
        assert response.status == 200
        declared = response.headers.get("Content-Length")
        while block := response.read(65536):
            size += len(block)
            assert size <= 12 * 1024 * 1024, "Unexpectedly large source track"
            digest.update(block)
            stream.write(block)
    assert size == int(declared)
    result = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=sample_rate,channels,codec_name",
                             "-of", "json", str(source)], cwd=ROOT, capture_output=True,
                            text=True, check=True, timeout=30)
    metadata = json.loads(result.stdout)
    assert float(metadata["format"]["duration"]) >= 92
    clip = ROOT / "fixtures" / "falcon69-continuous-32s.wav"
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-n", "-ss", "60", "-i", str(source),
                    "-t", "32", "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le", str(clip)],
                   cwd=ROOT, check=True, timeout=40)
    metadata_clip = json.loads(subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=sample_rate,channels,codec_name",
         "-of", "json", str(clip)], cwd=ROOT, capture_output=True, text=True,
        check=True, timeout=20).stdout)
    assert float(metadata_clip["format"]["duration"]) >= 32
    report = {"artist": "The Easton Ellises", "title": "Falcon 69", "publisher": "Enough Records / ENRMP363",
              "source_page": page, "publisher_data": publisher_data,
              "publisher_entry_sha256": hashlib.sha256(entry.encode()).hexdigest(),
              "license": "CC BY-NC-SA 4.0", "license_url": "https://creativecommons.org/licenses/by-nc-sa/4.0/",
              "source": {"url": url, "bytes": size, "sha256": digest.hexdigest(), "metadata": metadata},
              "derived": {"path": str(clip), "start_seconds": 60, "seconds": 32,
                          "transform": "Contiguous 60–92s, stereo PCM16 WAV at 44.1kHz; no repeat, loop or padding",
                          "bytes": clip.stat().st_size, "sha256": hashlib.sha256(clip.read_bytes()).hexdigest(),
                          "metadata": metadata_clip},
              "long_gpu_fixture_eligible": True, "reference_stems": False,
              "purpose": "Private noncommercial UVR integration test; not publishing or redistributing audio"}
    with report_path.open("x", encoding="utf-8") as stream:
        json.dump(report, stream, ensure_ascii=False, indent=2)
    print(json.dumps({"report": str(report_path), "source_bytes": size,
                      "source_seconds": float(metadata["format"]["duration"]), "clip_seconds": 32}))


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--full-track"]:
            full_track()
        else:
            main()
    except Exception as error:
        print(type(error).__name__ + ": " + str(error), file=sys.stderr)
        raise
