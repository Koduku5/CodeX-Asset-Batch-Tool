"""Extract deterministic main-document screenplay text from DOCX bytes on stdin."""

from __future__ import annotations

import json
import sys
import tempfile
import unicodedata
from pathlib import Path


LIB_ROOT = Path(__file__).resolve().parents[1] / "lib"
if str(LIB_ROOT) not in sys.path:
    sys.path.insert(0, str(LIB_ROOT))

from screenplay_sources import (  # noqa: E402
    MAX_TOTAL_PARAGRAPHS,
    MAX_TOTAL_TEXT_CHARACTERS,
    read_docx,
)
from source_manifest_protocol import MAX_SOURCE_FILE_BYTES, UserError  # noqa: E402

MAX_NORMALIZED_SCREENPLAY_BYTES = 5 * 1024 * 1024


def main() -> int:
    raw = sys.stdin.buffer.read(MAX_SOURCE_FILE_BYTES + 1)
    if not raw or len(raw) > MAX_SOURCE_FILE_BYTES:
        raise UserError("Word 剧本为空或超过 200 MiB 文件安全上限")
    with tempfile.TemporaryDirectory(prefix="ka-docx-extract-") as temporary:
        source = Path(temporary) / "screenplay.docx"
        source.write_bytes(raw)
        lines = read_docx(source)
    text = unicodedata.normalize(
        "NFC",
        "\n".join(lines)
        .removeprefix("\ufeff")
        .replace("\r\n", "\n")
        .replace("\r", "\n"),
    )
    if len(text.encode("utf-8")) > MAX_NORMALIZED_SCREENPLAY_BYTES:
        json.dump(
            {"bodyTooLarge": True},
            sys.stdout,
            ensure_ascii=False,
            separators=(",", ":"),
        )
        return 0
    if len(lines) > MAX_TOTAL_PARAGRAPHS:
        raise UserError("Word 剧本正文段落数量超过安全上限")
    if len(text) > MAX_TOTAL_TEXT_CHARACTERS:
        raise UserError("Word 剧本正文字符数量超过安全上限")
    json.dump({"text": text}, sys.stdout, ensure_ascii=False, separators=(",", ":"))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except UserError as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(2) from None
