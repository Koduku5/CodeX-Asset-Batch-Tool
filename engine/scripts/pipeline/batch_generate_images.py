#!/usr/bin/env python3
"""Run the current asset queue through the IntinifyCanvas image API."""

from __future__ import annotations

import json
import os
import socket
import sys
import time
from pathlib import Path
from urllib.request import ProxyHandler, build_opener


LIB_DIR = Path(__file__).resolve().parents[1] / "lib"
sys.dont_write_bytecode = True
sys.path.insert(0, str(LIB_DIR))

from api_security import (  # noqa: E402
    SameOriginRedirectHandler,
    normalize_base_url,
    require_secure_transport,
    resolves_only_to_private_addresses,
)
from api_batch.gallery_receipt import configure_gallery_receipts  # noqa: E402
from api_batch.progress_store import clean_text  # noqa: E402
from api_batch.remote_client import (  # noqa: E402
    APIError,
    NetworkError,
    configure_remote_api,
)
from api_batch.file_runtime import (  # noqa: E402
    configure_file_runtime,
    install_candidate_file_snapshot,
    install_downloaded_file_without_overwrite,
)
from api_batch.queue_runtime import (  # noqa: E402
    configure_queue_runtime,
    resolve_reference_file,
)
from api_batch.item_runner import configure_item_runner  # noqa: E402
from api_batch.batch_execution import configure_batch_execution  # noqa: E402
from api_batch.batch_lock import (  # noqa: E402
    configure_batch_lock,
)
from api_batch.batch_workflow import BatchWorkflowConfig, run_batch  # noqa: E402
from screenplay_storage_layout import resolve_screenplay_cache_root  # noqa: E402
from project_storage_layout import screenplay_storage_paths  # noqa: E402


PROCESS_START_TIME = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
PROCESS_HOST = socket.gethostname()
QUEUE_VERSION = 4
PROGRESS_VERSION = 3
IMAGE_SHEET_ORDER = ("角色", "生物", "群演", "场景", "道具")
MAX_IMAGE_ATTEMPTS = 2
RETRYABLE_CODES = {
    "image.upload_timeout",
    "image.timeout",
    "image.rate_limited",
    "image.provider_error",
    "image.network_error",
    "image.no_result",
    "task.user_limit",
    "task.interrupted_restart",
}
TERMINAL_CODES = {
    "validation.inline_image_not_allowed",
    "image.prohibited_content",
    "image.upload_too_large",
    "project_group_image_generation_disabled",
}




def required_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise SystemExit(f"{name} is required")
    return value


def required_password_env(name: str) -> str:
    """Read a password verbatim; surrounding whitespace may be intentional."""
    value = os.environ.get(name)
    if value is None or value == "":
        raise SystemExit(f"{name} is required")
    return value


def parse_args() -> tuple[Path, bool, str, bool]:
    args = sys.argv[1:]
    resume = False
    if "--resume" in args:
        args.remove("--resume")
        resume = True
    only_key = ""
    if "--only-key" in args:
        index = args.index("--only-key")
        if index + 1 >= len(args):
            raise SystemExit("--only-key requires a queue key")
        only_key = args[index + 1].strip()
        del args[index : index + 2]
        if not only_key:
            raise SystemExit("--only-key requires a non-empty queue key")
    if "--only-key" in args:
        raise SystemExit("--only-key may only be specified once")
    directory_redraw = False
    if "--directory-redraw" in args:
        args.remove("--directory-redraw")
        directory_redraw = True
    if "--directory-redraw" in args:
        raise SystemExit("--directory-redraw may only be specified once")
    if len(args) != 1:
        raise SystemExit(
            "usage: batch_generate_images.py <skill-root> [--resume] [--only-key <queue-key>] [--directory-redraw]"
        )
    return Path(args[0]).resolve(), resume, only_key, directory_redraw


SKILL_ROOT, RESUME, ONLY_KEY, DIRECTORY_REDRAW_MODE = parse_args()
CACHE_DIR = resolve_screenplay_cache_root(SKILL_ROOT)
STORAGE = screenplay_storage_paths(CACHE_DIR)
DIRECTORY_REDRAW_CACHE_DIR = STORAGE.directory_redraw
QUEUE_PATH = (
    DIRECTORY_REDRAW_CACHE_DIR / "队列.json"
    if DIRECTORY_REDRAW_MODE
    else STORAGE.image_queue
)
PROGRESS_PATH = (
    DIRECTORY_REDRAW_CACHE_DIR / "进度.json"
    if DIRECTORY_REDRAW_MODE
    else STORAGE.image_progress
)
LOCK_PATH = STORAGE.pipeline_lock
GUARD_PATH = STORAGE.api_guard
IMAGE_OUTPUT_ROOT_PATH = SKILL_ROOT / "输出" / "资产图"
IMAGE_OUTPUT_ROOT = IMAGE_OUTPUT_ROOT_PATH.resolve()

configure_file_runtime(
    skill_root=SKILL_ROOT,
    image_output_root=IMAGE_OUTPUT_ROOT,
    directory_redraw_mode=DIRECTORY_REDRAW_MODE,
)
configure_gallery_receipts(
    skill_root=SKILL_ROOT,
    image_output_root=IMAGE_OUTPUT_ROOT,
    directory_redraw_mode=DIRECTORY_REDRAW_MODE,
)

def validated_base_url(value: str) -> str:
    try:
        return normalize_base_url(value)
    except ValueError as error:
        raise SystemExit(f"KA_API_BASE_URL is invalid: {error}") from error


BASE_URL = validated_base_url(required_env("KA_API_BASE_URL"))
API_URL = BASE_URL + "/api/v1"
USERNAME = required_env("KA_API_USERNAME")
PASSWORD = required_password_env("KA_API_PASSWORD")
PROJECT_ID = required_env("KA_API_PROJECT_ID")
MODEL_ID = required_env("KA_API_MODEL_ID")
try:
    MAX_WORKERS = int(os.environ.get("KA_API_MAX_WORKERS", "2"))
except ValueError as error:
    raise SystemExit("KA_API_MAX_WORKERS must be an integer from 1 to 16") from error
DEFAULT_ASPECT_RATIO = os.environ.get("KA_API_ASPECT_RATIO", "1:1").strip() or "1:1"
DEFAULT_IMAGE_SIZE = os.environ.get("KA_API_IMAGE_SIZE", "1K").strip() or "1K"

if not 1 <= MAX_WORKERS <= 16:
    raise SystemExit("KA_API_MAX_WORKERS must be an integer from 1 to 16")


try:
    require_secure_transport(BASE_URL)
except ValueError as error:
    raise SystemExit(f"KA_API_BASE_URL is unsafe: {error}") from error
DIRECT_API_CONNECTION = resolves_only_to_private_addresses(BASE_URL)

configure_queue_runtime(
    image_sheet_order=IMAGE_SHEET_ORDER,
    queue_version=QUEUE_VERSION,
    directory_redraw_mode=DIRECTORY_REDRAW_MODE,
    only_key=ONLY_KEY,
    queue_path=QUEUE_PATH,
    progress_path=PROGRESS_PATH,
    skill_root=SKILL_ROOT,
    cache_dir=CACHE_DIR,
    image_output_root=IMAGE_OUTPUT_ROOT,
    image_output_root_path=IMAGE_OUTPUT_ROOT_PATH,
    base_url=BASE_URL,
    project_id=PROJECT_ID,
    model_id=MODEL_ID,
    default_aspect_ratio=DEFAULT_ASPECT_RATIO,
    default_image_size=DEFAULT_IMAGE_SIZE,
)
configure_item_runner(
    directory_redraw_mode=DIRECTORY_REDRAW_MODE,
    only_key=ONLY_KEY,
    max_image_attempts=MAX_IMAGE_ATTEMPTS,
    base_url=BASE_URL,
    project_id=PROJECT_ID,
    model_id=MODEL_ID,
    default_aspect_ratio=DEFAULT_ASPECT_RATIO,
    default_image_size=DEFAULT_IMAGE_SIZE,
)
configure_batch_lock(
    cache_dir=CACHE_DIR,
    guard_path=GUARD_PATH,
    lock_path=LOCK_PATH,
    directory_redraw_mode=DIRECTORY_REDRAW_MODE,
    only_key=ONLY_KEY,
    resume=RESUME,
    process_start_time=PROCESS_START_TIME,
    process_host=PROCESS_HOST,
    base_url=BASE_URL,
    project_id=PROJECT_ID,
    model_id=MODEL_ID,
    default_aspect_ratio=DEFAULT_ASPECT_RATIO,
    default_image_size=DEFAULT_IMAGE_SIZE,
)
configure_batch_execution(
    max_workers=MAX_WORKERS,
    base_url=BASE_URL,
    project_id=PROJECT_ID,
    model_id=MODEL_ID,
    default_aspect_ratio=DEFAULT_ASPECT_RATIO,
    default_image_size=DEFAULT_IMAGE_SIZE,
)


def proxy_handler() -> ProxyHandler:
    return ProxyHandler({}) if DIRECT_API_CONNECTION else ProxyHandler()


API_OPENER = build_opener(proxy_handler(), SameOriginRedirectHandler(BASE_URL))
IMAGE_OPENER = build_opener(proxy_handler(), SameOriginRedirectHandler(BASE_URL))
configure_remote_api(
    api_opener=API_OPENER,
    image_opener=IMAGE_OPENER,
    api_url=API_URL,
    base_url=BASE_URL,
    username=USERNAME,
    password=PASSWORD,
    project_id=PROJECT_ID,
    model_id=MODEL_ID,
    default_aspect_ratio=DEFAULT_ASPECT_RATIO,
    default_image_size=DEFAULT_IMAGE_SIZE,
    max_image_attempts=MAX_IMAGE_ATTEMPTS,
    retryable_codes=RETRYABLE_CODES,
    terminal_codes=TERMINAL_CODES,
    resolve_reference_file=resolve_reference_file,
    install_candidate_file_snapshot=install_candidate_file_snapshot,
    install_downloaded_file_without_overwrite=install_downloaded_file_without_overwrite,
)


def main() -> None:
    run_batch(BatchWorkflowConfig(
        progress_path=PROGRESS_PATH,
        generation_started_path=STORAGE.image_generation_started,
        progress_version=PROGRESS_VERSION,
        directory_redraw_mode=DIRECTORY_REDRAW_MODE,
        only_key=ONLY_KEY,
        base_url=BASE_URL,
        project_id=PROJECT_ID,
        model_id=MODEL_ID,
        aspect_ratio=DEFAULT_ASPECT_RATIO,
        image_size=DEFAULT_IMAGE_SIZE,
        max_image_attempts=MAX_IMAGE_ATTEMPTS,
    ))


if __name__ == "__main__":
    try:
        main()
    except NetworkError:
        print(
            json.dumps(
                {
                    "status": "failed",
                    "code": "api.network_error",
                    "message": "无法连接 API 服务，请检查服务地址、网络和服务状态后重试。",
                },
                ensure_ascii=False,
            ),
            file=sys.stderr,
            flush=True,
        )
        raise SystemExit(1)
    except APIError as error:
        message = clean_text(
            error.payload.get("message")
            or error.payload.get("error")
            or error.payload.get("detail")
        ) or f"API 返回 HTTP {error.status}"
        print(
            json.dumps(
                {
                    "status": "failed",
                    "code": error.code or "api.request_failed",
                    "message": message,
                },
                ensure_ascii=False,
            ),
            file=sys.stderr,
            flush=True,
        )
        raise SystemExit(1)
