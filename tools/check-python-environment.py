from __future__ import annotations

import argparse
import importlib
import json
import sys
from collections import deque
from importlib.metadata import PackageNotFoundError, distribution, distributions, version
from pathlib import Path

from packaging.requirements import Requirement
from packaging.utils import canonicalize_name


ROOT = Path(__file__).resolve().parents[1]
CONTRACT_PATH = ROOT / "packaging" / "runtime-contract.json"
EXPERIMENT_REQUIREMENTS_PATH = ROOT / "experiments" / "splink_shadow" / "requirements.txt"
IMPORT_NAMES = {
    "python-docx": "docx",
    "Pillow": "PIL",
    "RapidFuzz": "rapidfuzz",
}
PRODUCTION_TOOLING_PACKAGES = frozenset(
    canonicalize_name(name) for name in ("packaging", "pip", "setuptools", "wheel")
)


def _parse_requirement(requirement: str) -> tuple[str, str]:
    name, separator, expected = requirement.partition("==")
    if not separator or not name or not expected:
        raise ValueError(f"requirement must be pinned with ==: {requirement}")
    return name, expected


def _read_experiment_requirements() -> list[str]:
    return [
        line.strip()
        for line in EXPERIMENT_REQUIREMENTS_PATH.read_text(encoding="utf-8").splitlines()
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


def _production_dependency_closure(requirements: list[str]) -> set[str]:
    allowed = {
        canonicalize_name(_parse_requirement(requirement)[0])
        for requirement in requirements
    }
    pending = deque(allowed)
    while pending:
        package_name = pending.popleft()
        package = distribution(package_name)
        for dependency_text in package.requires or ():
            dependency = Requirement(dependency_text)
            if dependency.marker is not None and not dependency.marker.evaluate({"extra": ""}):
                continue
            normalized = canonicalize_name(dependency.name)
            if normalized not in allowed:
                allowed.add(normalized)
                pending.append(normalized)
    return allowed


def _check_production_only(requirements: list[str]) -> None:
    allowed = _production_dependency_closure(requirements) | PRODUCTION_TOOLING_PACKAGES
    installed = {
        canonicalize_name(package.metadata["Name"])
        for package in distributions()
        if package.metadata["Name"]
    }
    unexpected = sorted(installed - allowed)
    if unexpected:
        raise RuntimeError(
            "unexpected Python packages outside production dependency closure: "
            + ", ".join(unexpected)
        )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--include-experiments", action="store_true")
    parser.add_argument("--production-only", action="store_true")
    args = parser.parse_args()
    if args.include_experiments and args.production_only:
        parser.error("--include-experiments and --production-only are mutually exclusive")

    contract = json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))
    minimum = tuple(map(int, contract["requirements"]["pythonMinimum"].split(".")))
    if sys.version_info[: len(minimum)] < minimum:
        raise RuntimeError(
            f"Python {contract['requirements']['pythonMinimum']} or later is required; "
            f"found {sys.version.split()[0]}"
        )

    requirements = list(contract["requirements"]["pythonPackages"])
    if args.include_experiments:
        requirements.extend(_read_experiment_requirements())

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

    if args.production_only:
        _check_production_only(requirements)
    _check_pillow_webp()
    print(f"python={sys.version.split()[0]} {' '.join(resolved)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
