---
name: delete-comment
description: Remove code comments from this repository, or from a path given as the argument. Classifies each comment as tautology, stale, excuse or decision record, deletes the first three, moves decision records into ADRs, drafts an issue for every excuse, then lowers the comment ratchet baseline. Use when asked to "delete comments", "run the comment cleanup", or "lower the comment ratchet".
---

# /delete-comment [path]

Comments in this repository are being removed over time. A ratchet (`scripts/comment-ratchet.mjs`, baseline `.comment-ratchet.json`) fails when any file gains comment lines, so the count can only go down. This skill is how it goes down.

## Scope

In scope: `//` and `/* */` comments in JS/TS, and `#` comments in Python.

Never touch:

- JSDoc blocks (`/** */`) and Python docstrings. They are API documentation.
- Tool directives: `eslint-*`, `@ts-*`, `prettier-ignore`, `istanbul`/`c8`/`v8 ignore`, `webpack*` magic comments, `/// <reference`, `noqa`, `type:`, `pragma`, `pylint`, shebangs, encoding lines.
- Licence and copyright headers.

The ratchet does not count any of these.

## Steps

1. Pick the files. With a path argument, use it. Otherwise run `node scripts/comment-ratchet.mjs --json` and take the files with the most comment lines, about 800 comment lines per pass.
2. Read each file fully and put every in-scope comment in one category:
   - **Tautology**: repeats what the code already says. Delete.
   - **Stale**: describes code or behaviour that is no longer there, or is commented-out code. Delete.
   - **Excuse**: admits a hack, a shortcut, a TODO/FIXME, a "temporary" workaround, or a known bug left in. Delete it and draft an issue.
   - **Decision record**: explains a non-obvious choice, a trap, an invariant, or why the obvious alternative is wrong. Remove it from the code and move it into an ADR.
   - Cannot tell: leave it. The ratchet allows it to stay.
3. Before deleting a decision record, search the tests and docs for a distinctive phrase from it. If a test reads the source text, or a doc points at "the comment in <file>", leave the comment and say so.
4. Change comments only. No code edits, no reformatting. Remove the blank line a deleted comment leaves only when it would leave two blank lines in a row.
5. ADRs go in `docs/adr`, in that directory's existing format and numbering. Group related decisions from one subsystem into one ADR. Each ADR names the files and symbols it covers and keeps the original reasoning, including any numbers, dates and failure stories.
6. Excuse issues are drafted in `docs/comment-cleanup/excuse-issues.md`, one section each: title, file and symbol, what the shortcut is, why it matters, suggested fix. File them on GitHub only when the user says to.
7. Verify: syntax-check every changed file, run `npm run lint:comments` and the tests of the touched package (for example `cd packages/core && npx jest <path>`), and confirm `git diff` adds no lines to source files.
8. Run `node scripts/comment-ratchet.mjs --update` and commit the lowered baseline with the change.
9. Report: comment lines removed by category, ADRs written, issues drafted, lines remaining.
