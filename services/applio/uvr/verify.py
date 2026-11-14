"""Check interpreter separation, the fixed CUDA stack and UVR imports offline."""

import argparse
import importlib.metadata as metadata
import json
from pathlib import Path
import sys

from dependency_manifest import verify


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--require-cuda", action="store_true")
    args = parser.parse_args()
    root = Path(__file__).resolve().parent
    verify(root)
    target = Path("/app/.venv-uvr")
    if Path(sys.prefix).resolve() != target:
        raise RuntimeError("UVR must run with its isolated interpreter")
    for item in json.loads((root / "artifacts.lock.json").read_text())["artifacts"]:
        if metadata.version(item["name"]) != item["version"]:
            raise RuntimeError(f"UVR package version differs from lock: {item['name']}")
    import numpy
    import onnx
    import onnxruntime
    import samplerate
    import torch
    import torchaudio
    import torchvision
    from audio_separator.separator import Separator
    from audio_separator.separator.uvr_lib_v5.roformer.bs_roformer import BSRoformer

    base_site = Path("/app/.venv/lib/python3.12/site-packages")
    for module in (torch, torchaudio, torchvision, numpy, onnxruntime):
        if not Path(module.__file__).resolve().is_relative_to(base_site):
            raise RuntimeError(f"UVR replaced the shared RVC module: {module.__name__}")
    if not Path(onnx.__file__).resolve().is_relative_to(target):
        raise RuntimeError("UVR ONNX must be isolated from RVC")
    if torch.__version__ != "2.11.0+cu128" or torch.version.cuda != "12.8":
        raise RuntimeError("UVR changed the validated Torch/CUDA version")
    samples = samplerate.resample(numpy.ones(16, dtype=numpy.float32), 0.5, "sinc_fastest")
    if len(samples) != 8 or not numpy.isfinite(samples).all():
        raise RuntimeError("samplerate runtime check failed")
    available = torch.cuda.is_available()
    if args.require_cuda:
        if not available:
            raise RuntimeError("CUDA is not available to the UVR container")
        result = torch.ones(8, device="cuda").sum().item()
        if result != 8:
            raise RuntimeError("CUDA computation failed")
    print(json.dumps({"ok": True, "python": sys.version.split()[0], "uvr": metadata.version("audio-separator"),
                      "torch": torch.__version__, "cuda": torch.version.cuda, "cuda_available": available,
                      "onnx": onnx.__version__, "onnx_path": onnx.__file__,
                      "ort_providers": onnxruntime.get_available_providers(),
                      "separator_import": Separator.__name__, "roformer_import": BSRoformer.__name__}))


if __name__ == "__main__":
    main()
