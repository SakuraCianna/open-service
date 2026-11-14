"""Validate an OOXML upload without extracting any archive members."""
import pathlib
import re
import stat
import sys
from urllib.parse import unquote
import xml.etree.ElementTree as ET
import zipfile


def check_docx(filename):
    total = 0
    names = set()
    with zipfile.ZipFile(filename) as archive:
        members = archive.infolist()
        if len(members) > 4096:
            raise ValueError("DOCX contains too many archive members")
        for member in members:
            name = member.filename
            components = name.rstrip("/").split("/")
            if (not name or "\\" in name or "\x00" in member.orig_filename or ":" in name
                    or name.startswith("/") or any(part in ("", ".", "..") for part in components)
                    or any(ord(char) < 32 for char in name)):
                raise ValueError("DOCX contains an unsafe member path")
            if name.casefold() in names:
                raise ValueError("DOCX contains duplicate archive members")
            names.add(name.casefold())
            mode = member.external_attr >> 16
            if stat.S_ISLNK(mode) or (stat.S_IFMT(mode) and not (stat.S_ISREG(mode) or stat.S_ISDIR(mode))):
                raise ValueError("DOCX contains a link or special file")
            if member.flag_bits & 1 or member.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                raise ValueError("DOCX uses unsupported archive encoding")
            total += member.file_size
            if member.file_size > 32 * 1024 * 1024 or total > 128 * 1024 * 1024:
                raise ValueError("DOCX expands beyond the allowed size")
            if member.file_size > max(1024 * 1024, member.compress_size * 200):
                raise ValueError("DOCX archive compression ratio is too high")
            lower = name.lower()
            if "vbaproject" in lower or lower.startswith("word/embeddings/") or lower.endswith(".bin"):
                raise ValueError("DOCX macros and embedded programs are disabled")
            if lower.endswith((".xml", ".rels")):
                if member.file_size > 8 * 1024 * 1024:
                    raise ValueError("DOCX XML member is too large")
                content = archive.read(member)
                if re.search(br"<!\s*(DOCTYPE|ENTITY)\b", content.replace(b"\x00", b""), re.IGNORECASE):
                    raise ValueError("DOCX external XML entities are disabled")
                root = ET.fromstring(content)
                if lower.endswith(".rels"):
                    for relationship in root:
                        target = unquote(relationship.attrib.get("Target", ""))
                        if relationship.attrib.get("TargetMode", "").lower() == "external":
                            # Hyperlinks are metadata, never resources to load.
                            kind = relationship.attrib.get("Type", "")
                            if kind.endswith("/hyperlink") and re.match(r"^(https?://|mailto:)", target, re.IGNORECASE):
                                continue
                            raise ValueError("DOCX external resource references are disabled")
                        if ("\\" in target or target.startswith("/") or ":" in target or "\x00" in target):
                            raise ValueError("DOCX contains an unsafe relationship target")
                        parent = pathlib.PurePosixPath(name).parent.parent
                        parts = list(parent.parts)
                        for part in target.split("/"):
                            if part == "..":
                                if not parts:
                                    raise ValueError("DOCX relationship escapes its package")
                                parts.pop()
                            elif part not in ("", "."):
                                parts.append(part)
        if "[content_types].xml" not in names or "word/document.xml" not in names:
            raise ValueError("The upload is not a Word DOCX package")


if __name__ == "__main__":
    try:
        if len(sys.argv) != 2:
            raise ValueError("Expected a DOCX input file")
        check_docx(sys.argv[1])
    except (OSError, ValueError, zipfile.BadZipFile, ET.ParseError, RuntimeError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
