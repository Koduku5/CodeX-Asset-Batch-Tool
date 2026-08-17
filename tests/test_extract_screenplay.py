import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from docx import Document
from docx.oxml import parse_xml
from docx.oxml.ns import nsdecls


ROOT = Path(__file__).resolve().parents[1]
EXTRACT_SCRIPT = ROOT / "engine" / "scripts" / "pipeline" / "extract_screenplay.py"
LIB_ROOT = ROOT / "engine" / "scripts" / "lib"
if str(LIB_ROOT) not in sys.path:
    sys.path.insert(0, str(LIB_ROOT))

from screenplay_sources import read_docx, read_text, read_txt
from screenplay_cache import cache_has_project_data


class ExtractScreenplayTests(unittest.TestCase):
    def test_transaction_guard_is_protocol_state_not_project_data(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory)
            (cache / ".pipeline.transaction.lock").write_text("{}\n", encoding="utf-8")

            self.assertFalse(cache_has_project_data(cache))

    def test_txt_reader_supports_utf16_bom_and_bomless_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            expected = ["第1集", "场景一", "角色：对白"]
            with_bom = root / "with-bom.txt"
            without_bom = root / "without-bom.txt"
            text = "\n".join(expected) + "\n"
            with_bom.write_bytes(text.encode("utf-16"))
            without_bom.write_bytes(text.encode("utf-16-le"))

            self.assertEqual(expected, read_txt(with_bom))
            self.assertEqual(expected, read_txt(without_bom))

    def test_docx_reader_includes_body_textbox_paragraphs(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "textbox.docx"
            document = Document()
            document.add_paragraph("正文段落")
            host = document.add_paragraph("文本框前缀")
            host._p.append(
                parse_xml(
                    f'<w:r {nsdecls("w")} xmlns:v="urn:schemas-microsoft-com:vml">'
                    '<w:pict><v:shape>'
                    '<v:textbox><w:txbxContent><w:p><w:r>'
                    '<w:t>文本框里的剧本内容</w:t>'
                    '</w:r></w:p></w:txbxContent></v:textbox>'
                    '</v:shape></w:pict></w:r>'
                )
            )
            document.save(path)

            self.assertEqual(
                ["正文段落", "文本框前缀", "文本框里的剧本内容"],
                read_docx(path),
            )

    def test_markdown_reader_and_headings_split_into_episodes(self):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            screenplay = project / "剧本"
            screenplay.mkdir(parents=True)
            source = screenplay / "雾港盲测.md"
            source.write_text(
                "# 雾港没有第十四盏灯\n\n"
                "## 第1集：雾潮\n场景一\n角色：对白\n\n"
                "## 第2集 失灯\n场景二\n角色：对白\n",
                encoding="utf-8",
            )

            self.assertEqual("# 雾港没有第十四盏灯", read_text(source)[0])
            environment = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONUTF8": "1"}
            completed = subprocess.run(
                [sys.executable, str(EXTRACT_SCRIPT), str(project)],
                check=False,
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=environment,
            )

            self.assertEqual(0, completed.returncode, completed.stderr)
            self.assertEqual([1, 2], json.loads(completed.stdout)["episodes"])
            cache = project / "cache" / "screenplay" / "单集原文"
            first = json.loads((cache / "第001集.json").read_text(encoding="utf-8"))
            second = json.loads((cache / "第002集.json").read_text(encoding="utf-8"))
            self.assertEqual("雾港盲测.md", first["source"])
            self.assertEqual("第1集：雾潮", first["title"])
            self.assertEqual("第2集 失灯", second["title"])

    def test_filename_fallback_supports_arabic_txt_and_chinese_docx_episode_numbers(self):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            screenplay = project / "剧本"
            screenplay.mkdir(parents=True)
            (screenplay / "第12集.txt").write_text(
                "没有正文集标题的纯文本剧本内容\n第二段内容\n",
                encoding="utf-8",
            )
            document = Document()
            document.add_paragraph("同样没有正文集标题的 Word 剧本内容")
            document.add_paragraph("第二段 Word 内容")
            document.save(screenplay / "第十三集.docx")

            environment = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
            completed = subprocess.run(
                [sys.executable, str(EXTRACT_SCRIPT), str(project)],
                check=False,
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=environment,
            )

            self.assertEqual(0, completed.returncode, completed.stderr)
            receipt = json.loads(completed.stdout)
            self.assertEqual([12, 13], receipt["episodes"])
            cache = project / "cache" / "screenplay"
            raw_12 = json.loads(
                (cache / "单集原文" / "第012集.json").read_text(encoding="utf-8")
            )
            raw_13 = json.loads(
                (cache / "单集原文" / "第013集.json").read_text(encoding="utf-8")
            )
            self.assertEqual("第12集.txt", raw_12["source"])
            self.assertEqual(12, raw_12["episode"])
            self.assertEqual("第十三集.docx", raw_13["source"])
            self.assertEqual(13, raw_13["episode"])
            manifest = json.loads(
                (cache / "元数据" / "screenplay-manifest.json").read_text(encoding="utf-8")
            )
            self.assertEqual(1, manifest["protocolVersion"])
            self.assertEqual(2, manifest["layoutVersion"])
            self.assertEqual("screenplay-pipeline", manifest["owner"])
            self.assertEqual(
                json.loads(
                    (cache / "元数据" / "阅读进度.json").read_text(encoding="utf-8")
                )["sourceManifest"],
                manifest["sourceManifest"],
            )
            self.assertEqual(
                {"version": 3, "owner": "ka-project-storage"},
                json.loads(
                    (project / "cache" / ".layout.json").read_text(encoding="utf-8")
                ),
            )

    def test_legacy_project_state_requires_layout_migration_before_extraction(self):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            screenplay = project / "剧本"
            screenplay.mkdir(parents=True)
            (screenplay / "第1集.txt").write_text("第1集\n场景一\n角色：对白\n", encoding="utf-8")
            cache = project / "cache"
            cache.mkdir()
            (cache / "prompt-studio-batch-drafts.v1.json").write_text(
                json.dumps({"version": 1, "updatedAt": "2026-08-11T00:00:00Z", "styles": {"cg": {}}}),
                encoding="utf-8",
            )
            self.assertFalse(cache_has_project_data(cache))

            environment = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONUTF8": "1"}
            completed = subprocess.run(
                [sys.executable, str(EXTRACT_SCRIPT), str(project)],
                check=False,
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=environment,
            )

            self.assertEqual(1, completed.returncode, completed.stderr)
            self.assertIn("发现旧版项目状态文件，必须先运行项目布局迁移", completed.stderr)
            self.assertFalse((cache / ".layout.json").exists())
            self.assertFalse((cache / "screenplay" / "元数据" / "screenplay-manifest.json").exists())
            self.assertTrue((cache / "prompt-studio-batch-drafts.v1.json").is_file())


if __name__ == "__main__":
    unittest.main()
