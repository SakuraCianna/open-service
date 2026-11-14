"""Real local conversion fixtures; all files live below project/target/test-data."""

import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import uuid
import zipfile

import document_convert as converter


PROJECT = Path(__file__).absolute().parent.parent
MARKDOWN = """# 中文交接文档

这是中文段落，用于验证文档转换。

## 功能清单

- 网盘文件
- 本地文档

| 功能 | 状态 |
| --- | --- |
| 中文表格 | 已完成 |
| 格式转换 | 可使用 |
"""


class ConversionTests(unittest.TestCase):
    def setUp(self):
        self.base = PROJECT
        for part in ("target", "test-data", "documents-" + uuid.uuid4().hex):
            self.base = self.base / part
            if self.base.exists() or self.base.is_symlink():
                if converter.is_link(self.base.lstat()) or not self.base.is_dir():
                    raise RuntimeError("Unsafe test directory")
            else:
                self.base.mkdir()
        self.job = self.base / "jobs_tmp" / (uuid.uuid4().hex + uuid.uuid4().hex)
        self.job.parent.mkdir()
        self.job.mkdir()
        self.environment = patch.dict(os.environ, {name: str(self.job) for name in ("TMP", "TEMP", "TMPDIR", "XDG_CACHE_HOME", "PYTHONPYCACHEPREFIX")})
        self.environment.start()
        self.previous_tempdir = tempfile.tempdir
        tempfile.tempdir = str(self.job)

    def tearDown(self):
        tempfile.tempdir = self.previous_tempdir
        self.environment.stop()
        if self.base.is_relative_to(PROJECT / "target/test-data") and not self.base.is_symlink():
            shutil.rmtree(self.base)

    def conversion(self, source, output, target):
        return converter.convert(self.job, source, output, target, PROJECT)

    def test_all_six_directions_preserve_chinese_headings_and_tables(self):
        import fitz
        from docx import Document

        (self.job / "source.md").write_text(MARKDOWN, encoding="utf-8")
        for source, output, target in (
            ("source.md", "from_markdown.docx", "docx"),
            ("source.md", "from_markdown.pdf", "pdf"),
            ("from_markdown.docx", "from_word.md", "md"),
            ("from_markdown.docx", "from_word.pdf", "pdf"),
            ("from_markdown.pdf", "from_pdf.docx", "docx"),
            ("from_markdown.pdf", "from_pdf.md", "md"),
        ):
            with self.subTest(source=source, target=target):
                result = self.conversion(source, output, target)
                self.assertTrue(result["ok"])
                self.assertGreater(result["size"], 0)
                if target == "docx":
                    document = Document(self.job / output)
                    self.assertIn("中文交接文档", "\n".join(paragraph.text for paragraph in document.paragraphs))
                    self.assertTrue(any(paragraph.style.name.startswith("Heading") for paragraph in document.paragraphs))
                    self.assertTrue(document.tables)
                    self.assertIn("中文表格", " ".join(cell.text for row in document.tables[0].rows for cell in row.cells))
                elif target == "pdf":
                    with fitz.open(self.job / output) as document:
                        text = "".join(page.get_text() for page in document)
                        self.assertIn("中文交接文档", text)
                        self.assertIn("中文表格", text)
                else:
                    text = (self.job / output).read_text(encoding="utf-8")
                    self.assertIn("# 中文交接文档", text)
                    self.assertIn("中文表格", text)
                    self.assertIn("|", text)

    def test_scanned_and_blank_pdf_report_no_text_without_output(self):
        import fitz

        for scanned in (False, True):
            source = "scanned.pdf" if scanned else "blank.pdf"
            with fitz.open() as document:
                page = document.new_page()
                if scanned:
                    image = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, 20, 20), False)
                    image.clear_with(255)
                    page.insert_image(page.rect, stream=image.tobytes("png"))
                document.save(self.job / source)
            with self.assertRaisesRegex(converter.ConversionError, "OCR"):
                self.conversion(source, source + ".md", "md")
            self.assertFalse((self.job / (source + ".md")).exists())

    def test_zip_traversal_links_and_macros_are_rejected(self):
        for member, mode in (("../escape.txt", 0), ("word/link", stat.S_IFLNK | 0o777), ("word/vbaProject.bin", 0)):
            source = self.job / "unsafe.docx"
            with zipfile.ZipFile(source, "w") as package:
                info = zipfile.ZipInfo(member)
                info.external_attr = mode << 16
                package.writestr(info, "private")
                package.writestr("word/document.xml", "<document/>")
            with self.assertRaises(converter.ConversionError):
                self.conversion("unsafe.docx", "unsafe.md", "md")
            self.assertFalse((self.base / "escape.txt").exists())
            self.assertFalse((self.job / "unsafe.md").exists())

    def test_paths_ads_existing_outputs_and_empty_inputs_are_rejected(self):
        (self.job / "source.md").write_text(MARKDOWN, encoding="utf-8")
        (self.job / "existing.pdf").write_bytes(b"keep")
        for source, output in (("../source.md", "out.pdf"), ("source.md", "name:stream.pdf"),
                               ("source.md", "../out.pdf"), ("source.md", "existing.pdf"),
                               ("C:/private.md", "out.pdf"), ("\\\\server\\private.md", "out.pdf")):
            with self.assertRaises(converter.ConversionError):
                self.conversion(source, output, "pdf")
        self.assertEqual((self.job / "existing.pdf").read_bytes(), b"keep")
        (self.job / "empty.md").write_bytes(b"")
        with self.assertRaises(converter.ConversionError):
            self.conversion("empty.md", "empty.pdf", "pdf")
        with self.assertRaises(converter.ConversionError):
            converter.convert(PROJECT.parent / "jobs_tmp" / ("a"*64), "source.md", "out.pdf", "pdf", PROJECT)

    def test_markdown_html_images_and_links_never_access_network(self):
        import fitz

        (self.job / "offline.md").write_text("# 离线转换\n\n<script>alert('x')</script>\n\n![外链图](http://127.0.0.1:9/secret.png)\n\n[链接文字](https://example.invalid/private)\n", encoding="utf-8")
        with patch("socket.socket.connect", side_effect=AssertionError("Conversion must stay offline")):
            self.conversion("offline.md", "offline.pdf", "pdf")
            self.conversion("offline.md", "offline.docx", "docx")
        with fitz.open(self.job / "offline.pdf") as document:
            self.assertEqual(document[0].get_links(), [])
            self.assertIn("链接文字", document[0].get_text())

    def test_job_ancestor_junction_is_rejected(self):
        target = self.base / "other"
        target.mkdir()
        (target / "source.md").write_text(MARKDOWN, encoding="utf-8")
        link = self.job.parent / ("b"*64)
        if os.name == "nt":
            result = subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], cwd=PROJECT, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr.decode(errors="replace"))
        else:
            link.symlink_to(target, target_is_directory=True)
        try:
            with self.assertRaises(converter.ConversionError):
                converter.convert(link, "source.md", "out.pdf", "pdf", PROJECT)
            self.assertFalse((target / "out.pdf").exists())
        finally:
            if os.name == "nt":
                link.rmdir()
            else:
                link.unlink()


if __name__ == "__main__":
    unittest.main()
