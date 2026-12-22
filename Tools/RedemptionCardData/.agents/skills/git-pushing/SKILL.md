---
name: git-pushing
description: "Stage Tools/RedemptionCardData changes only (excluding sibling projects and temporary files), update .gitignore if needed, create a descriptive conventional commit, and push to the remote branch."
risk: critical
source: community
date_added: "2026-02-27"
---

# Git Push Workflow (Tools/RedemptionCardData)

Stage all changes strictly within `Tools/RedemptionCardData/`, update `.gitignore` for any temporary files, create a descriptive conventional commit, and push to the remote branch.

## When to Use

Activate when the user explicitly asks to commit and push changes in `Tools/RedemptionCardData` (e.g., `/git-pushing`, "push this", "commit and push", "save to github").

## Strict Scope & Hygiene Rules (ALWAYS Enforce)

1. **Project Isolation (`Tools/RedemptionCardData/` only):** Never stage, commit, or push files outside `Tools/RedemptionCardData/` (e.g., sibling projects in parent directories like `Redemption Coliseum/` or `../../ast_bug_inbox.md`).
2. **Temporary Files & `.gitignore`:** Before staging, inspect `git status` for temporary/debug/scratch files (e.g., `temp_*`, `*.tmp`, `*.log`, test dumps, scratch scripts). Do NOT stage or push them—add their patterns to `Tools/RedemptionCardData/.gitignore` instead (and stage `.gitignore`).
3. **Descriptive Conventional Commit Message:** Analyze `git status` and `git diff --stat` first, then always pass a clear, descriptive conventional commit message (e.g., `"feat(parser): normalize whole-hand look selection and star optionality"`) to `smart_commit.sh` instead of relying on a generic message.

## Workflow

**ALWAYS use the script** after verifying scope and `.gitignore` - do NOT use manual `git commit` / `git push` commands:

```bash
bash skills/git-pushing/scripts/smart_commit.sh "<descriptive conventional commit message>"
```

Local commit only (skip push):

```bash
bash skills/git-pushing/scripts/smart_commit.sh "<descriptive conventional commit message>" --no-push
```

Script handles: staging, conventional commit message, footer, and conditional push with `-u` flag.

## Limitations

- Use this skill only when the user explicitly approves committing/pushing.
- Never stage sibling repositories or untracked scratch/temp files.
- Stop and ask for clarification if required inputs, permissions, safety boundaries, or success criteria are missing.
