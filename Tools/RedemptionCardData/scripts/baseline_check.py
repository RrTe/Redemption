"""Golden-master baseline tool for behavior-preserving refactorings.

Two sub-commands:

* ``snapshot`` - copies all pipeline inputs/outputs into ``baseline/snapshot/``
  and records SHA-256 hashes, the AI prompt fingerprint and the unit-test
  result map in ``baseline/manifest.json``.
* ``verify``   - re-runs the deterministic stages (08 and 10; never the AI
  stage 09), the unit tests and the prompt builder, then compares everything
  against the manifest. Exit code 0 means "nothing changed".

Usage (inside the project venv)::

    python scripts/baseline_check.py snapshot
    python scripts/baseline_check.py verify [--skip-stages] [--skip-tests]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from typing import Dict, List

BASE_DIR = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = BASE_DIR / "scripts"
BASELINE_DIR = BASE_DIR / "baseline"
SNAPSHOT_DIR = BASELINE_DIR / "snapshot"
MANIFEST_FILE = BASELINE_DIR / "manifest.json"

# Files rewritten by the deterministic stages 08 and 10; compared on verify.
COMPARED_OUTPUT_GLOBS: List[str] = [
    "data/card_abilities_raw.json",
    "data/unparsed_abilities.log",
    "data/logic_verification_report.log",
    "data/dist/*.json",
]
# Inputs and manual/AI artifacts; only backed up, never recomputed here.
BACKUP_ONLY_GLOBS: List[str] = [
    "config.json",
    "data/ai_generated_abilities.json",
    "data/cards_extended_with_ordir_fuzzy.json",
    "data/carddata.txt",
    "data/semantic_audit_report.md",
    "data/REG_PDF_*.txt",
    "data/ORDIR_PDF_*.txt",
    "data/REL_PDF_*.txt",
    "mappings/*.py",
]
DETERMINISTIC_STAGE_SCRIPTS: List[str] = [
    "scripts/08_parse_abilities.py",
    "scripts/10_verify_logic.py",
]
TESTS_DIR_NAME = "tests"
RUN_TESTS_COMMAND = "_run-tests"
TEST_RESULT_MARKER = "@@TEST_RESULT@@"

logger = logging.getLogger("baseline_check")


def sha256_of(path: Path) -> str:
    """Computes the SHA-256 hex digest of a file in streaming mode.

    Args:
        path: File to hash.

    Returns:
        Lowercase hex digest.
    """
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def collect_files(globs: List[str]) -> List[Path]:
    """Expands project-relative glob patterns into a sorted list of files.

    Args:
        globs: Glob patterns relative to the project root.

    Returns:
        Sorted existing file paths (absolute).
    """
    found = {p for pattern in globs for p in BASE_DIR.glob(pattern) if p.is_file()}
    return sorted(found)


def prompt_fingerprint() -> Dict[str, str]:
    """Hashes the AI system prompt and schema template as the builder emits them.

    Why: the prompt silently steers the AI stage, but a file diff of the
    JSON outputs would never reveal an accidental prompt change.

    Returns:
        Mapping of fingerprint name to SHA-256 hex digest.
    """
    sys.path.insert(0, str(SCRIPTS_DIR))
    sys.path.insert(0, str(BASE_DIR))
    import ability_prompt  # noqa: WPS433 (deliberate late import)

    def _hash(text: str) -> str:
        return hashlib.sha256(text.encode("utf-8")).hexdigest()

    return {
        "system_prompt": _hash(ability_prompt.build_system_prompt()),
        "slim_schema_template": _hash(ability_prompt.SLIM_SCHEMA_TEMPLATE),
    }


class _OutcomeCollector(unittest.TestResult):
    """Records the outcome of every test by its stable ``test.id()``.

    Why: parsing verbose text output loses tests that have docstrings, so the
    structured TestResult API is used instead.
    """

    def __init__(self) -> None:
        """Initializes the collector with an empty outcome map."""
        super().__init__()
        self.outcomes: Dict[str, str] = {}

    def addSuccess(self, test: unittest.TestCase) -> None:  # noqa: N802
        """Records a passing test."""
        self.outcomes.setdefault(test.id(), "ok")

    def addFailure(self, test: unittest.TestCase, err: object) -> None:  # noqa: N802
        """Records a failing test."""
        self.outcomes[test.id()] = "FAIL"

    def addError(self, test: unittest.TestCase, err: object) -> None:  # noqa: N802
        """Records an erroring test."""
        self.outcomes[test.id()] = "ERROR"

    def addSkip(self, test: unittest.TestCase, reason: str) -> None:  # noqa: N802
        """Records a skipped test (reason is part of the outcome)."""
        self.outcomes[test.id()] = f"skipped: {reason}"

    def addSubTest(self, test: unittest.TestCase, subtest: unittest.TestCase, err: object) -> None:  # noqa: N802
        """Marks the parent test as failed when a subtest fails."""
        if err is not None:
            self.outcomes[test.id()] = "FAIL"


def _run_tests_in_process() -> int:
    """Discovers and runs all tests, printing the outcome map as marked JSON.

    Returns:
        Always 0; failures are reported through the outcome map.
    """
    suite = unittest.defaultTestLoader.discover(str(BASE_DIR / TESTS_DIR_NAME))
    collector = _OutcomeCollector()
    suite.run(collector)
    print(TEST_RESULT_MARKER + json.dumps(collector.outcomes, sort_keys=True))
    return 0


def run_unit_tests() -> Dict[str, str]:
    """Runs the whole unittest suite in a child process and returns outcomes.

    Returns:
        Mapping ``test id -> "ok" | "FAIL" | "ERROR" | "skipped: ..."``.
    """
    result = subprocess.run(
        [sys.executable, str(Path(__file__).resolve()), RUN_TESTS_COMMAND],
        cwd=BASE_DIR, capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    outcomes: Dict[str, str] = {}
    for line in result.stdout.splitlines():
        if line.startswith(TEST_RESULT_MARKER):
            outcomes = json.loads(line[len(TEST_RESULT_MARKER):])
    if not outcomes:
        logger.error("Test run produced no results. stderr tail: %s", result.stderr[-500:])
    logger.info("Unit tests collected: %d (exit code %d)", len(outcomes), result.returncode)
    return outcomes


def run_deterministic_stages() -> None:
    """Re-runs stages 08 and 10 so their outputs can be compared.

    Raises:
        subprocess.CalledProcessError: If a stage exits with a non-zero code.
    """
    for script in DETERMINISTIC_STAGE_SCRIPTS:
        logger.info("Running %s ...", script)
        subprocess.run([sys.executable, script], cwd=BASE_DIR, check=True, capture_output=True)


def snapshot() -> int:
    """Copies all tracked files to the snapshot dir and writes the manifest.

    Returns:
        Process exit code (0 on success).
    """
    if SNAPSHOT_DIR.exists():
        shutil.rmtree(SNAPSHOT_DIR)
    manifest: Dict[str, object] = {"compared": {}, "backup_only": {}}
    for group, globs in (("compared", COMPARED_OUTPUT_GLOBS), ("backup_only", BACKUP_ONLY_GLOBS)):
        for path in collect_files(globs):
            rel = path.relative_to(BASE_DIR).as_posix()
            target = SNAPSHOT_DIR / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target)
            manifest[group][rel] = sha256_of(path)  # type: ignore[index]
    manifest["prompt"] = prompt_fingerprint()
    manifest["tests"] = run_unit_tests()
    BASELINE_DIR.mkdir(parents=True, exist_ok=True)
    MANIFEST_FILE.write_text(json.dumps(manifest, indent=2, sort_keys=True), encoding="utf-8")
    logger.info("Snapshot written: %d compared, %d backup-only files.",
                len(manifest["compared"]), len(manifest["backup_only"]))  # type: ignore[arg-type]
    return 0


def first_difference(baseline_file: Path, current_file: Path) -> str:
    """Describes the first differing line between two text files.

    Args:
        baseline_file: Snapshot copy.
        current_file: Freshly generated file.

    Returns:
        Human-readable one-line description of the first mismatch.
    """
    with baseline_file.open(encoding="utf-8", errors="replace") as old, \
            current_file.open(encoding="utf-8", errors="replace") as new:
        for number, (old_line, new_line) in enumerate(zip(old, new), start=1):
            if old_line != new_line:
                return f"line {number}: baseline={old_line.strip()[:100]!r} current={new_line.strip()[:100]!r}"
    return "files differ in length only"


def verify(skip_stages: bool, skip_tests: bool) -> int:
    """Re-generates outputs and compares them to the stored manifest.

    Args:
        skip_stages: Do not re-run stages 08/10 (compare files as they are).
        skip_tests: Do not re-run the unit tests.

    Returns:
        0 if everything matches the baseline, 1 otherwise.
    """
    manifest = json.loads(MANIFEST_FILE.read_text(encoding="utf-8"))
    if not skip_stages:
        run_deterministic_stages()
    problems: List[str] = []

    for rel, expected in manifest["compared"].items():
        current = BASE_DIR / rel
        if not current.exists():
            problems.append(f"MISSING  {rel}")
        elif sha256_of(current) != expected:
            problems.append(f"CHANGED  {rel} -> {first_difference(SNAPSHOT_DIR / rel, current)}")
    for rel in collect_files(COMPARED_OUTPUT_GLOBS):
        rel_name = rel.relative_to(BASE_DIR).as_posix()
        if rel_name not in manifest["compared"]:
            problems.append(f"NEW FILE {rel_name}")

    if prompt_fingerprint() != manifest["prompt"]:
        problems.append("CHANGED  AI prompt fingerprint (system_prompt / schema template)")

    if not skip_tests:
        current_tests = run_unit_tests()
        for name in sorted(set(manifest["tests"]) | set(current_tests)):
            before, after = manifest["tests"].get(name), current_tests.get(name)
            if before != after:
                problems.append(f"TEST     {name}: {before} -> {after}")

    for problem in problems:
        logger.error(problem)
    logger.info("RESULT: %s", "IDENTICAL to baseline" if not problems else f"{len(problems)} difference(s)")
    return 1 if problems else 0


def main() -> int:
    """Parses CLI arguments and dispatches to the requested sub-command.

    Returns:
        Process exit code.
    """
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("snapshot", help="Store the current state as the golden master.")
    sub.add_parser(RUN_TESTS_COMMAND, help=argparse.SUPPRESS)
    verify_parser = sub.add_parser("verify", help="Compare the current state to the golden master.")
    verify_parser.add_argument("--skip-stages", action="store_true", help="Do not re-run stages 08/10.")
    verify_parser.add_argument("--skip-tests", action="store_true", help="Do not re-run unit tests.")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    try:
        if args.command == RUN_TESTS_COMMAND:
            return _run_tests_in_process()
        if args.command == "snapshot":
            return snapshot()
        return verify(args.skip_stages, args.skip_tests)
    except (OSError, subprocess.CalledProcessError, json.JSONDecodeError) as error:
        logger.exception("Baseline check failed: %s", error)
        return 2


if __name__ == "__main__":
    sys.exit(main())
