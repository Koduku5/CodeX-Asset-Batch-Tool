"""Durable state transitions shared by one API image queue item run."""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Callable

from api_batch.file_runtime import normalize_install_candidate_snapshot
from api_batch.progress_store import ProgressStore, clean_text
from api_batch.remote_client import APIError, SubmissionGate, failure_details


@dataclass
class ItemTransitions:
    """Own mutable progress state while the item runner performs remote I/O."""

    index: int
    item: dict
    store: ProgressStore
    submission_gate: SubmissionGate | None
    max_image_attempts: int
    state: dict
    task_id: str

    @property
    def key(self) -> str:
        return self.item["key"]

    @staticmethod
    def now() -> str:
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

    def stop_new_submissions(self) -> None:
        if self.submission_gate is not None:
            self.submission_gate.stop()

    def preserve_in_flight(self, error: Exception, remote_status: str) -> dict:
        self.stop_new_submissions()
        self.state.update(
            {
                "status": "generating",
                "backend": "api",
                "remoteStatus": remote_status,
                "error": clean_text(error)[:2000] or error.__class__.__name__,
                "updatedAt": self.now(),
                "inputFingerprint": self.item["inputFingerprint"],
                "outputPath": self.item["outputPath"],
                "retryable": True,
                "terminal": False,
            }
        )
        if self.task_id:
            self.state["taskId"] = self.task_id
        if isinstance(error, APIError):
            if error.code:
                self.state["failureCode"] = error.code
            if error.category:
                self.state["failureCategory"] = error.category
        self.store.set(self.key, dict(self.state))
        return {
            "index": self.index,
            "key": self.key,
            "status": "generating",
            "task_id": self.task_id,
            "error": self.state["error"],
            "stop_submissions": True,
        }

    def fail_state(
        self,
        error: Exception,
        remote_status: str = "failed",
        *,
        retryable_override: bool | None = None,
        stop_submissions: bool = False,
    ) -> dict:
        attempts = int(self.state.get("attempts") or 0)
        details = failure_details(error, attempts)
        if retryable_override is not None:
            details["retryable"] = retryable_override
            details["terminal"] = (
                not retryable_override
            ) or attempts >= self.max_image_attempts
        if stop_submissions:
            self.stop_new_submissions()
        self.state.update(
            {
                "status": "failed",
                "backend": "api",
                "remoteStatus": remote_status,
                "error": clean_text(error)[:2000] or error.__class__.__name__,
                "updatedAt": self.now(),
                "inputFingerprint": self.item["inputFingerprint"],
                "outputPath": self.item["outputPath"],
                **details,
            }
        )
        self.store.set(self.key, dict(self.state))
        result = {
            "index": self.index,
            "key": self.key,
            "status": "failed",
            "error": self.state["error"],
            "retryable": self.state["retryable"],
        }
        if stop_submissions:
            result["stop_submissions"] = True
        return result

    def download_callbacks(self) -> tuple[Callable[[str], None], Callable[[str, dict], None]]:
        def on_download_attempt(image_url: str) -> None:
            self.state.update(
                {
                    "status": "generating",
                    "remoteStatus": "download_installing",
                    "downloadCandidate": image_url,
                    "updatedAt": self.now(),
                }
            )
            self.state.pop("installCandidateSnapshot", None)
            self.store.set(self.key, dict(self.state))

        def on_install_candidate(image_url: str, candidate_snapshot: dict) -> None:
            normalized_snapshot = normalize_install_candidate_snapshot(candidate_snapshot)
            remote_images = self.state.get("remoteImages")
            if (
                normalized_snapshot is None
                or not isinstance(remote_images, list)
                or image_url not in remote_images
                or self.state.get("downloadCandidate") != image_url
            ):
                raise RuntimeError("download candidate state changed before installation")
            self.state.update(
                {
                    "status": "generating",
                    "remoteStatus": "download_installing",
                    "downloadCandidate": image_url,
                    "installCandidateSnapshot": normalized_snapshot,
                    "updatedAt": self.now(),
                }
            )
            self.store.set(self.key, dict(self.state))

        return on_download_attempt, on_install_candidate
