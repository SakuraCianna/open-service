"""Audio-only input trees shared by managed selectors and batch engines."""

import os
from pathlib import Path
import stat

from rvc.lib.workspace import checked_path


AUDIO_EXTENSIONS = frozenset({
    ".wav", ".mp3", ".flac", ".ogg", ".opus", ".m4a", ".mp4",
    ".aac", ".alac", ".wma", ".aiff", ".webm", ".ac3",
})


def audio_directory_files(folder):
    folder = Path(checked_path(folder, recursive=True))
    if not folder.is_dir():
        raise ValueError("Choose an audio folder")
    files = []
    for current, directories, names in os.walk(folder, followlinks=False):
        for name in directories + names:
            entry = Path(current) / name
            metadata = entry.lstat()
            if stat.S_ISLNK(metadata.st_mode) or getattr(metadata, "st_file_attributes", 0) & 0x400:
                raise ValueError("Audio folders cannot contain links")
            checked_path(entry)
            if name in directories:
                if not stat.S_ISDIR(metadata.st_mode):
                    raise ValueError("Choose an audio folder")
                continue
            if not stat.S_ISREG(metadata.st_mode) or entry.suffix.lower() not in AUDIO_EXTENSIONS or metadata.st_size == 0:
                raise ValueError("Audio folders must contain only audio files")
            files.append(entry)
    if not files:
        raise ValueError("The folder contains no audio files")
    return sorted(files)


def batch_audio_outputs(input_folder, output_folder, export_format="WAV"):
    source = Path(checked_path(input_folder, recursive=True))
    destination = Path(checked_path(output_folder, write=True, recursive=True))
    if destination.is_relative_to(source):
        raise ValueError("Choose an output folder outside the input folder")
    if export_format not in ("WAV", "MP3", "FLAC", "OGG", "M4A"):
        raise ValueError("Choose a supported audio format")
    used = set()
    result = []
    for file in audio_directory_files(source):
        relative = file.relative_to(source)
        name = relative.stem + "_output"
        candidate = destination / relative.parent / (name + ".wav")
        suffix = 1
        while True:
            final = candidate.with_suffix("." + export_format.lower())
            checked_path(candidate, write=True)
            checked_path(final, write=True)
            if not any(str(path).casefold() in used or path.exists() for path in (candidate, final)):
                break
            candidate = destination / relative.parent / f"{name}({suffix}).wav"
            suffix += 1
        used.update(str(path).casefold() for path in (candidate, final))
        result.append((str(file), checked_path(candidate, write=True)))
    return result


def training_audio_entries(folder):
    root = Path(checked_path(folder, recursive=True))
    result = []
    for index, file in enumerate(audio_directory_files(root)):
        relative = file.relative_to(root)
        speaker = int(relative.parts[0]) if len(relative.parts) > 1 and relative.parts[0].isdecimal() else 0
        result.append((str(file), index, speaker))
    return result
