"""Run the pinned UVR model in its isolated Python environment."""

import argparse
from contextlib import redirect_stdout
import importlib
import importlib.metadata
import json
import logging
import os
from pathlib import Path
import subprocess
import sys
import time

from rvc.lib.workspace import checked_path
from tabs.plugins.installed.UVR.model import default_model, digest_file, model_files, regular_file


PROTOCOL_OUTPUT = sys.stdout


def emit(kind, **data):
    print("UVR_EVENT " + json.dumps({"type": kind, **data}, ensure_ascii=False), flush=True, file=PROTOCOL_OUTPUT)


def read_request(path):
    path = regular_file(path, write=True)
    workspace = Path(os.environ["APPLIO_WORKSPACE"]).resolve(strict=True)
    jobs = workspace / ".runtime/uvr-jobs"
    if path.name != "request.json" or path.parent.parent != jobs or len(path.parent.name) != 32:
        raise ValueError("Invalid UVR job request path")
    request = json.loads(path.read_text(encoding="utf-8"))
    if request.get("job_id") != path.parent.name or request.get("profile") not in ("quality", "low_memory"):
        raise ValueError("Invalid UVR job request")
    return path.parent, request


def normalize_audio(source, destination):
    formats = {".wav": "wav", ".mp3": "mp3", ".flac": "flac", ".ogg": "ogg", ".opus": "ogg",
               ".m4a": "mov", ".mp4": "mov", ".aac": "aac", ".aif": "aiff", ".aiff": "aiff"}
    demuxer = formats.get(source.suffix.lower())
    if demuxer is None:
        raise ValueError("Unsupported input audio format")
    command = ["/usr/bin/ffmpeg", "-hide_banner", "-loglevel", "error", "-n", "-protocol_whitelist", "file,pipe", "-f", demuxer]
    if demuxer == "mov":
        command += ["-enable_drefs", "0"]
    command += ["-i", str(source), "-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", "2", "-ar", "44100",
                "-threads", "2", "-c:a", "pcm_f32le", str(destination)]
    result = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    if result.returncode:
        raise ValueError("Audio decoding failed: " + result.stderr.strip()[-1000:])


def run(path):
    job, request = read_request(path)
    source = regular_file(request["input_path"])
    workspace = Path(os.environ["APPLIO_WORKSPACE"]).resolve(strict=True)
    if not source.is_relative_to(workspace):
        raise ValueError("Input audio must be inside the current workspace")
    stage = Path(checked_path(job / "stems", write=True))
    if not stage.is_dir() or stage.is_symlink():
        raise ValueError("Invalid output stage")
    normalized = Path(checked_path(job / "work" / "input.wav", write=True))
    emit("stage", stage="decoding")
    started = time.monotonic()
    normalize_audio(source, normalized)
    import soundfile as sf
    import torch
    if not torch.cuda.is_available():
        raise RuntimeError("cuda_unavailable")
    if importlib.metadata.version("audio-separator") != "0.48.0":
        raise RuntimeError("Unexpected audio-separator version")
    info = sf.info(normalized)
    if info.frames <= 0 or info.samplerate != 44100 or info.channels != 2:
        raise ValueError("Decoded audio is invalid")
    model = default_model()
    weight, config = model_files(model)
    from audio_separator.separator import Separator
    class LocalSeparator(Separator):
        def download_model_files(self, filename):
            if filename != model["filename"]:
                raise ValueError("Only the administrator's default UVR model is enabled")
            self.model_is_uvr_vip = False
            self.model_friendly_name = model["name"]
            return filename, "MDXC", model["name"], str(weight), str(config)
    params = {"batch_size": 1, "overlap": 4, "pitch_shift": 0, "segment_size": 801,
              "override_model_segment_size": request["profile"] == "low_memory"}
    torch.cuda.reset_peak_memory_stats()
    emit("stage", stage="loading")
    separator = LocalSeparator(log_level=logging.WARNING,
        model_file_dir=os.environ["AUDIO_SEPARATOR_MODEL_DIR"], output_dir=str(stage), output_format="WAV",
        normalization_threshold=1.0, amplification_threshold=0.0, sample_rate=44100,
        use_soundfile=True, use_autocast=True, use_torch_compile=False, mdxc_params=params)
    separator.load_model(model["filename"])
    if separator.torch_device.type != "cuda":
        raise RuntimeError("cuda_unavailable")
    architecture_instance = separator.model_instance
    primary, secondary = architecture_instance.primary_stem_name, architecture_instance.secondary_stem_name
    if primary.lower() != "vocals" or secondary.lower() not in ("instrument", "instrumental"):
        raise ValueError("The registered model must separate vocals and accompaniment")
    output_names = {primary: "vocals", secondary: "instrumental"}
    architecture = importlib.import_module(type(architecture_instance).__module__)
    original_progress = architecture.tqdm
    def completed_chunks(iterable, *args, **kwargs):
        total = len(iterable)
        emit("progress", completed=0, total=total)
        for completed, item in enumerate(iterable, 1):
            yield item
            emit("progress", completed=completed, total=total)
    architecture.tqdm = completed_chunks
    emit("stage", stage="separating")
    try:
        separator.separate(str(normalized), custom_output_names=output_names)
    finally:
        architecture.tqdm = original_progress
    outputs = {}
    for kind in ("vocals", "instrumental"):
        result = regular_file(stage / f"{kind}.wav", write=True)
        output = sf.info(result)
        if output.frames <= 0 or output.samplerate != 44100 or output.channels != 2:
            raise ValueError("Separated audio output is invalid")
        outputs[kind] = {"sha256": digest_file(result), "frames": output.frames,
                         "sample_rate": output.samplerate, "channels": output.channels}
    actual_frames = architecture_instance.segment_size if architecture_instance._use_model_segment_override(info.duration) else architecture_instance.model_data_cfgdict.inference.dim_t
    actual_hop = architecture_instance.model_data_cfgdict.model.stft_hop_length
    report = {"model_id": model["id"], "model_name": model["name"], "model_sha256": model["weight_sha256"],
        "config_sha256": model["config_sha256"], "profile": request["profile"],
        "device": str(separator.torch_device), "device_name": torch.cuda.get_device_name(),
        "torch_version": torch.__version__, "separator_version": importlib.metadata.version("audio-separator"),
        "architecture": type(architecture_instance).__name__, "precision": str(separator.effective_precision),
        "stem_names": {"vocals": primary, "instrumental": secondary},
        "chunk_samples": actual_hop * (actual_frames - 1), "overlap": architecture_instance.overlap,
        "batch_size": architecture_instance.batch_size, "autocast": True,
        "torch_compile": False, "peak_allocated_bytes": torch.cuda.max_memory_allocated(),
        "peak_reserved_bytes": torch.cuda.max_memory_reserved(), "duration_seconds": round(time.monotonic() - started, 3),
        "input": {"sha256": digest_file(source), "decoded_sha256": digest_file(normalized),
                  "frames": info.frames, "sample_rate": info.samplerate, "channels": info.channels},
        "staged_outputs": outputs}
    emit("result", report=report)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True, type=Path)
    args = parser.parse_args()
    try:
        with redirect_stdout(sys.stderr):
            run(args.request)
    except Exception as error:
        detail = str(error)[:1500]
        code = "cuda_unavailable" if detail == "cuda_unavailable" else "gpu_out_of_memory" if "out of memory" in detail.lower() else "separation_failed"
        emit("error", code=code, detail=detail)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
