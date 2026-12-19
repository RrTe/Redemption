---
name: process-ast-inbox
description: Processes open AST data defects from ast_bug_inbox.md generically across parser, sanitizer, regression tests, and pipeline verification.
---

# Process Upstream AST Bug Inbox

When the user asks to process open items (`- [ ]`) in `../../ast_bug_inbox.md`, follow these steps:

1. Read `../../ast_bug_inbox.md` and collect all open `- [ ]` entries.
2. Group related patterns and run a short Python scan over `data/carddata.txt` and `data/dist/cards_logic.json` to find all sibling cards sharing the same wording or structural pattern.
3. Inspect `schema.py` / `ast_constants` (and `../../Redemption Coliseum/shared/astConstants.js` if needed and consult data/REG_PDF_11.1.0.txt / data/ORDIR_PDF_7.1.0.txt via targeted search if rule or timing details are unclear) so no undocumented AST fields are invented.
4. Implement the fix strictly generically in the parser (`08_parse_abilities.py` / helper modules) and/or sanitizer (`10_verify_logic.py` / `zone_scope_rules.py`) without card ID hardcodes, and add targeted regression tests in `tests/test_*.py`.
5. Run ONLY the affected `unittest` file (`python -m unittest tests/test_<module>.py`).
6. Delete all resolved entries from `../../ast_bug_inbox.md` and run `python scripts/08_parse_abilities.py`, `python scripts/10_verify_logic.py`, and `python scripts/baseline_check.py snapshot` once at the end.
