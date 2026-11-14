"""Local DOCX/PDF/Markdown conversion with text and basic block structure."""

from __future__ import annotations

import argparse
from collections import Counter
from contextlib import redirect_stdout
from dataclasses import dataclass, field
import html
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import zipfile


MAX_INPUT_BYTES = 32 * 1024 * 1024
MAX_OUTPUT_BYTES = 64 * 1024 * 1024
MAX_EXPANDED_BYTES = 128 * 1024 * 1024
MAX_TEXT_CHARS = 2_000_000
FORMATS = ("docx", "pdf", "md")
NOTICE = "保留文字和基本标题、段落、列表、表格；图片、复杂版式、页眉页脚及精细样式可能改变。扫描 PDF 不支持 OCR。"


class ConversionError(ValueError):
    pass


@dataclass
class Block:
    kind: str
    text: str = ""
    level: int = 0
    ordered: bool = False
    rows: list[list[str]] = field(default_factory=list)


def clean_text(value: str) -> str:
    return "".join(character for character in value if character in "\t\n\r" or
                   (ord(character) >= 32 and not 0xD800 <= ord(character) <= 0xDFFF
                    and ord(character) not in (0xFFFE, 0xFFFF)))


def is_link(metadata: os.stat_result) -> bool:
    return stat.S_ISLNK(metadata.st_mode) or bool(getattr(metadata, "st_file_attributes", 0) & 0x400)


def validate_job(job_dir: Path, project_root: Path | None = None) -> Path:
    project = (project_root or Path(__file__).absolute().parent.parent).absolute()
    job = job_dir.absolute()
    if ".." in job.parts or not job.is_relative_to(project) or job.parent.name != "jobs_tmp" \
            or not re.fullmatch(r"[0-9a-f]{64}", job.name):
        raise ConversionError("任务目录必须位于项目内的 jobs_tmp 随机目录。")
    for component in reversed((job, *job.parents)):
        metadata = component.lstat()
        if is_link(metadata) or not stat.S_ISDIR(metadata.st_mode):
            raise ConversionError("任务目录不能经过链接或目录联接。")
    return job


def job_file(job: Path, filename: str, must_exist: bool) -> Path:
    if not filename or filename in (".", "..") or any(character in filename for character in "/\\:\0") \
            or any(ord(character) < 32 for character in filename) or filename.rstrip(" .") != filename:
        raise ConversionError("文档文件名不能包含路径、控制字符或 ADS。")
    path = job / filename
    try:
        metadata = path.lstat()
    except FileNotFoundError:
        if must_exist:
            raise ConversionError("输入文档不存在。") from None
        return path
    if is_link(metadata) or not stat.S_ISREG(metadata.st_mode):
        raise ConversionError("文档文件不能是链接或目录。")
    if not must_exist:
        raise ConversionError("输出文件已存在，未覆盖原文件。")
    if metadata.st_size == 0 or metadata.st_size > MAX_INPUT_BYTES:
        raise ConversionError("文档为空或超过 32 MiB 限制。")
    return path


def validate_docx(path: Path) -> None:
    try:
        with zipfile.ZipFile(path) as package:
            members = package.infolist()
            if len(members) > 4096 or sum(member.file_size for member in members) > MAX_EXPANDED_BYTES:
                raise ConversionError("Word 文档解压后过大，请精简后重试。")
            for member in members:
                name = member.orig_filename
                mode = member.external_attr >> 16
                if not name or name.startswith("/") or "\\" in name or ":" in name \
                        or any(part == ".." for part in name.split("/")) \
                        or any(ord(character) < 32 for character in name) \
                        or stat.S_IFMT(mode) not in (0, stat.S_IFDIR, stat.S_IFREG):
                    raise ConversionError("Word 文档包含非法 ZIP 路径或链接。")
                if "vbaproject" in name.lower() or name.lower().endswith(".bin") and "/vba" in name.lower():
                    raise ConversionError("不支持包含宏的 Word 文档。")
                if name.endswith((".xml", ".rels")):
                    if member.file_size > MAX_INPUT_BYTES:
                        raise ConversionError("Word 文档结构过大。")
                    data = package.read(member)
                    if b"<!DOCTYPE" in data.upper() or b"<!ENTITY" in data.upper():
                        raise ConversionError("Word 文档包含不支持的 XML 实体。")
                    if name == "[Content_Types].xml" and b"macroenabled" in data.lower():
                        raise ConversionError("不支持包含宏的 Word 文档。")
            if "word/document.xml" not in package.namelist():
                raise ConversionError("文件不是有效的 DOCX 文档。")
    except zipfile.BadZipFile:
        raise ConversionError("Word 文件损坏或不是 DOCX 格式。") from None


def validate_blocks(blocks: list[Block], pdf: bool = False) -> list[Block]:
    count = 0
    for block in blocks:
        block.text = clean_text(block.text)
        block.rows = [[clean_text(cell) for cell in row] for row in block.rows]
        count += len(block.text.strip()) + sum(len(cell.strip()) for row in block.rows for cell in row)
    if count == 0:
        if pdf:
            raise ConversionError("PDF 未检测到可提取文字，可能是扫描件；当前不提供 OCR。")
        raise ConversionError("文档没有可转换的文字。")
    if count > MAX_TEXT_CHARS:
        raise ConversionError("文档文字过多，请分成较小文档后重试。")
    return blocks


def read_docx(path: Path) -> list[Block]:
    from docx import Document
    from docx.table import Table

    validate_docx(path)
    document = Document(path)
    blocks = []
    for item in document.iter_inner_content():
        if isinstance(item, Table):
            rows = [[cell.text for cell in row.cells] for row in item.rows]
            if rows:
                blocks.append(Block("table", rows=rows))
            continue
        text = item.text
        if not text.strip():
            continue
        style = item.style.name.lower() if item.style else ""
        heading = re.search(r"(?:heading|标题)\s*(\d)", style)
        if heading:
            blocks.append(Block("heading", text, level=min(6, int(heading.group(1)))))
        elif style == "title":
            blocks.append(Block("heading", text, level=1))
        elif "list bullet" in style or "list number" in style:
            blocks.append(Block("list", text, ordered="number" in style))
        elif "quote" in style:
            blocks.append(Block("quote", text))
        else:
            blocks.append(Block("paragraph", text))
    return validate_blocks(blocks)


def inline_text(token) -> str:
    if token.children is None:
        return token.content
    parts = []
    for child in token.children:
        if child.type in ("text", "code_inline", "html_inline"):
            parts.append(child.content)
        elif child.type in ("softbreak", "hardbreak"):
            parts.append("\n")
        elif child.type == "image":
            parts.append(f"[图片：{child.content}]" if child.content else "[图片]")
    return "".join(parts)


def read_markdown(path: Path) -> list[Block]:
    from markdown_it import MarkdownIt

    try:
        text = path.read_text(encoding="utf-8-sig")
    except UnicodeError:
        raise ConversionError("Markdown 请保存为 UTF-8 编码后重试。") from None
    parser = MarkdownIt("commonmark", {"html": False, "linkify": False}).enable("table")
    tokens = parser.parse(text)
    blocks = []
    lists = []
    quote = 0
    index = 0
    while index < len(tokens):
        token = tokens[index]
        if token.type in ("bullet_list_open", "ordered_list_open"):
            lists.append(token.type == "ordered_list_open")
        elif token.type in ("bullet_list_close", "ordered_list_close"):
            if lists:
                lists.pop()
        elif token.type == "blockquote_open":
            quote += 1
        elif token.type == "blockquote_close":
            quote = max(0, quote - 1)
        elif token.type == "heading_open":
            index += 1
            blocks.append(Block("heading", inline_text(tokens[index]), level=int(token.tag[1:])))
        elif token.type == "paragraph_open":
            index += 1
            kind = "list" if lists else "quote" if quote else "paragraph"
            blocks.append(Block(kind, inline_text(tokens[index]), level=len(lists), ordered=lists[-1] if lists else False))
        elif token.type in ("fence", "code_block"):
            blocks.append(Block("code", token.content.rstrip()))
        elif token.type == "hr":
            blocks.append(Block("rule"))
        elif token.type == "table_open":
            rows = []
            row = []
            index += 1
            while index < len(tokens) and tokens[index].type != "table_close":
                cell_token = tokens[index]
                if cell_token.type == "tr_open":
                    row = []
                elif cell_token.type == "inline":
                    row.append(inline_text(cell_token))
                elif cell_token.type == "tr_close":
                    rows.append(row)
                index += 1
            if rows:
                blocks.append(Block("table", rows=rows))
        index += 1
    return validate_blocks(blocks)


def read_pdf(path: Path) -> list[Block]:
    import fitz

    with path.open("rb") as stream:
        if b"%PDF-" not in stream.read(1024):
            raise ConversionError("文件不是有效的 PDF 文档。")
    blocks = []
    with fitz.open(path, filetype="pdf") as document:
        if document.needs_pass:
            raise ConversionError("PDF 已加密，请先解除密码保护。")
        if len(document) > 500:
            raise ConversionError("PDF 超过 500 页，请分批转换。")
        for page in document:
            raw_blocks = [block for block in page.get_text("dict", sort=True)["blocks"] if block["type"] == 0]
            sizes = Counter()
            for block in raw_blocks:
                for line in block.get("lines", []):
                    for span in line.get("spans", []):
                        sizes[round(span["size"], 1)] += max(1, len(span["text"]))
            body_size = sizes.most_common(1)[0][0] if sizes else 11
            tables = []
            try:
                tables = page.find_tables(strategy="lines_strict").tables
            except Exception:
                pass
            positioned = []
            for table in tables:
                rows = [[cell or "" for cell in row] for row in table.extract()]
                if rows:
                    positioned.append((table.bbox[1], table.bbox[0], Block("table", rows=rows)))
            for raw in raw_blocks:
                x0, y0, x1, y1 = raw["bbox"]
                if any(table.bbox[0] <= (x0+x1)/2 <= table.bbox[2] and table.bbox[1] <= (y0+y1)/2 <= table.bbox[3] for table in tables):
                    continue
                lines = ["".join(span["text"] for span in line.get("spans", [])) for line in raw.get("lines", [])]
                text = "\n".join(lines).strip()
                if not text:
                    continue
                maximum = max((span["size"] for line in raw.get("lines", []) for span in line.get("spans", [])), default=body_size)
                level = 1 if maximum >= body_size*1.7 else 2 if maximum >= body_size*1.35 else 3 if maximum >= body_size*1.15 else 0
                positioned.append((y0, x0, Block("heading" if level else "paragraph", text, level=level)))
            blocks.extend(item[2] for item in sorted(positioned, key=lambda item: (item[0], item[1])))
    return validate_blocks(blocks, pdf=True)


def markdown_escape(value: str) -> str:
    return re.sub(r"([\\`*_{}\[\]()<>#+.!|~-])", r"\\\1", value)


def write_markdown(blocks: list[Block], stream) -> None:
    parts = []
    for block in blocks:
        if block.kind == "heading":
            parts.append("#" * max(1, min(6, block.level)) + " " + markdown_escape(block.text))
        elif block.kind == "table":
            width = max((len(row) for row in block.rows), default=0)
            rows = [[markdown_escape(cell).replace("\n", " / ") for cell in row] + [""] * (width-len(row)) for row in block.rows]
            if rows:
                parts.append("\n".join(["| " + " | ".join(rows[0]) + " |", "| " + " | ".join(["---"]*width) + " |"] + ["| " + " | ".join(row) + " |" for row in rows[1:]]))
        elif block.kind == "list":
            parts.append(("1. " if block.ordered else "- ") + markdown_escape(block.text))
        elif block.kind == "quote":
            parts.append("> " + markdown_escape(block.text).replace("\n", "\n> "))
        elif block.kind == "code":
            fence = "`" * max(3, 1 + max((len(match.group()) for match in re.finditer(r"`+", block.text)), default=0))
            parts.append(f"{fence}\n{block.text}\n{fence}")
        elif block.kind == "rule":
            parts.append("---")
        else:
            parts.append(markdown_escape(block.text))
    stream.write(("\n\n".join(parts) + "\n").encode("utf-8"))


def write_docx(blocks: list[Block], stream) -> None:
    from docx import Document
    from docx.oxml.ns import qn
    from docx.shared import Pt

    document = Document()
    style = document.styles["Normal"]
    style.font.name = "Calibri"
    style.font.size = Pt(11)
    style.element.get_or_add_rPr().rFonts.set(qn("w:eastAsia"), "Microsoft YaHei")
    for block in blocks:
        if block.kind == "heading":
            document.add_heading(block.text, max(1, min(6, block.level)))
        elif block.kind == "table":
            width = max((len(row) for row in block.rows), default=0)
            if width:
                table = document.add_table(rows=len(block.rows), cols=width)
                table.style = "Table Grid"
                for row_index, row in enumerate(block.rows):
                    for column, text in enumerate(row):
                        table.cell(row_index, column).text = text
        elif block.kind == "list":
            document.add_paragraph(block.text, style="List Number" if block.ordered else "List Bullet")
        elif block.kind == "quote":
            document.add_paragraph(block.text, style="Quote")
        elif block.kind == "rule":
            document.add_paragraph("——")
        else:
            document.add_paragraph(block.text)
    document.save(stream)


def write_pdf(blocks: list[Block], stream) -> None:
    from reportlab.lib import colors
    from reportlab.lib.enums import TA_LEFT
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.cidfonts import UnicodeCIDFont
    from reportlab.platypus import HRFlowable, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

    pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
    body = ParagraphStyle("DocumentBody", fontName="STSong-Light", fontSize=11, leading=17,
                          alignment=TA_LEFT, wordWrap="CJK", spaceAfter=8)
    cell = ParagraphStyle("DocumentCell", parent=body, fontSize=10, leading=14, spaceAfter=0)
    story = []
    for block in blocks:
        if block.kind == "table":
            width = max((len(row) for row in block.rows), default=0)
            rows = [[Paragraph(html.escape(text).replace("\n", "<br/>"), cell) for text in row]
                    + [Paragraph("", cell)]*(width-len(row)) for row in block.rows]
            if rows:
                table = Table(rows, colWidths=[(A4[0]-88)/width]*width, repeatRows=1, splitInRow=1)
                table.setStyle(TableStyle([
                    ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#b8bec7")),
                    ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#edf2f7")),
                    ("VALIGN", (0, 0), (-1, -1), "TOP"),
                    ("LEFTPADDING", (0, 0), (-1, -1), 6), ("RIGHTPADDING", (0, 0), (-1, -1), 6),
                    ("TOPPADDING", (0, 0), (-1, -1), 5), ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
                ]))
                story.extend([table, Spacer(1, 10)])
        elif block.kind == "rule":
            story.append(HRFlowable(width="100%", thickness=0.5, color=colors.grey, spaceAfter=10))
        else:
            style = body
            if block.kind == "heading":
                size = max(12, 23-block.level*3)
                style = ParagraphStyle(f"DocumentHeading{block.level}", parent=body, fontSize=size, leading=size+7, spaceBefore=10, spaceAfter=8)
            text = html.escape(block.text).replace("\n", "<br/>")
            if block.kind == "list":
                text = ("1. " if block.ordered else "• ") + text
            elif block.kind == "quote":
                text = "&gt; " + text
            story.append(Paragraph(text, style))
    SimpleDocTemplate(stream, pagesize=A4, leftMargin=44, rightMargin=44, topMargin=44, bottomMargin=44).build(story)


def convert(job_dir: Path, input_name: str, output_name: str, target: str, project_root: Path | None = None) -> dict:
    if target not in FORMATS:
        raise ConversionError("目标格式只支持 DOCX、PDF 和 Markdown。")
    job = validate_job(job_dir, project_root)
    source = job_file(job, input_name, must_exist=True)
    output = job_file(job, output_name, must_exist=False)
    source_format = source.suffix.lower().lstrip(".")
    source_format = "md" if source_format == "markdown" else source_format
    if source_format not in FORMATS or source_format == target or output.suffix.lower() != "." + target:
        raise ConversionError("请选择不同的有效输入与输出格式。")
    for name in ("TMP", "TEMP", "TMPDIR", "XDG_CACHE_HOME", "PYTHONPYCACHEPREFIX"):
        os.environ[name] = str(job)
    tempfile.tempdir = str(job)
    readers = {"docx": read_docx, "pdf": read_pdf, "md": read_markdown}
    writers = {"docx": write_docx, "pdf": write_pdf, "md": write_markdown}
    blocks = readers[source_format](source)
    created = False
    try:
        with output.open("xb") as stream:
            created = True
            writers[target](blocks, stream)
            stream.flush()
            os.fsync(stream.fileno())
        size = output.stat().st_size
        if size == 0 or size > MAX_OUTPUT_BYTES:
            raise ConversionError("转换结果为空或超过 64 MiB 限制。")
        return {"ok": True, "filename": output.name, "size": size, "notice": NOTICE}
    except Exception:
        if created:
            output.unlink(missing_ok=True)
        raise


def capabilities() -> dict:
    missing = [name for name in ("docx", "fitz", "reportlab", "markdown_it") if importlib.util.find_spec(name) is None]
    return {"ok": True, "available": not missing, "input_formats": list(FORMATS), "output_formats": list(FORMATS),
            "max_input_bytes": MAX_INPUT_BYTES, "max_pdf_pages": 500, "notice": NOTICE,
            "message": "文档转换已就绪" if not missing else "文档转换依赖未就绪，请安装项目文档依赖。"}


def main(argv=None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--capabilities", action="store_true")
    parser.add_argument("--job-dir", type=Path)
    parser.add_argument("--input")
    parser.add_argument("--output")
    parser.add_argument("--target", choices=FORMATS)
    args = parser.parse_args(argv)
    if args.capabilities:
        print(json.dumps(capabilities(), ensure_ascii=False))
        return 0
    try:
        if not all((args.job_dir, args.input, args.output, args.target)):
            raise ConversionError("缺少文档转换参数。")
        with redirect_stdout(sys.stderr):
            result = convert(args.job_dir, args.input, args.output, args.target)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except ConversionError as error:
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False))
        return 2
    except (ImportError, ModuleNotFoundError):
        print(json.dumps({"ok": False, "error": "文档转换依赖未就绪，请安装项目文档依赖。"}, ensure_ascii=False))
        return 3
    except Exception as error:
        print(f"[document-convert] {type(error).__name__}", file=sys.stderr)
        print(json.dumps({"ok": False, "error": "文档损坏或包含不支持的结构，转换失败；原文件保留。"}, ensure_ascii=False))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
