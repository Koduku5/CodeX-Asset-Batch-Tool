from __future__ import annotations

import argparse
import importlib
import json
import sys
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
CONTRACT_PATH = ROOT / "packaging" / "runtime-contract.json"
PROTOTYPE_REQUIREMENTS_PATH = (
    ROOT / "engine" / "asset_evidence_compiler" / "requirements-prototype.txt"
)
IMPORT_NAMES = {
    "python-docx": "docx",
    "Pillow": "PIL",
    "RapidFuzz": "rapidfuzz",
}


def _parse_requirement(requirement: str) -> tuple[str, str]:
    name, separator, expected = requirement.partition("==")
    if not separator or not name or not expected:
        raise ValueError(f"requirement must be pinned with ==: {requirement}")
    return name, expected


def _read_prototype_requirements() -> list[str]:
    return [
        line.strip()
        for line in PROTOTYPE_REQUIREMENTS_PATH.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    ]


def _check_pillow_webp() -> None:
    from io import BytesIO

    from PIL import Image, features

    if not features.check("webp"):
        raise RuntimeError("Pillow WebP codec is unavailable")
    buffer = BytesIO()
    Image.new("RGBA", (2, 1), (17, 34, 51, 255)).save(
        buffer, format="WEBP", lossless=True
    )
    buffer.seek(0)
    decoded = Image.open(buffer)
    decoded.load()
    if decoded.convert("RGBA").getpixel((0, 0)) != (17, 34, 51, 255):
        raise RuntimeError("Pillow WebP lossless round-trip failed")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--include-prototype", action="store_true")
    args = parser.parse_args()

    contract = json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))
    minimum = tuple(map(int, contract["requirements"]["pythonMinimum"].split(".")))
    if sys.version_info[: len(minimum)] < minimum:
        raise RuntimeError(
            f"Python {contract['requirements']['pythonMinimum']} or later is required; "
            f"found {sys.version.split()[0]}"
        )

    requirements = list(contract["requirements"]["pythonPackages"])
    if args.include_prototype:
        requirements.extend(_read_prototype_requirements())

    resolved: list[str] = []
    for requirement in requirements:
        package_name, expected = _parse_requirement(requirement)
        try:
            actual = version(package_name)
        except PackageNotFoundError as error:
            raise RuntimeError(f"missing Python package: {requirement}") from error
        if actual != expected:
            raise RuntimeError(
                f"Python package version mismatch: {package_name}={actual}, expected {expected}"
            )
        importlib.import_module(IMPORT_NAMES.get(package_name, package_name))
        resolved.append(f"{package_name}={actual}")

    _check_pillow_webp()
    print(f"python={sys.version.split()[0]} {' '.join(resolved)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
