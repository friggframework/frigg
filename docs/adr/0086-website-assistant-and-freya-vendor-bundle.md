# ADR-0086: Website assistant and vendored Freya bundle

**Status**: Accepted (recorded from code comments)
**Date**: 2026-12-01

## Context

The website chat assistant and its vendored Freya runtime bundle carry decisions about failing open, grounding size, bundle composition and build resolution that were held in comments.

These comments were removed from the source during a comment cleanup and moved here unchanged in substance, so the reasoning is preserved outside the code. No rationale has been added beyond what the comments stated.

## Decision

The decisions below are in force as implemented in the files and symbols listed. Each entry gives the behaviour, then the original reasoning.

### Files covered

- `website/friggframework-api/assistant.mjs`
- `website/tools/freya-vendor/build.mjs`
- `website/tools/freya-vendor/entry.mjs`

### checkRateLimit

File: `website/friggframework-api/assistant.mjs`

What the code does: Per-IP rolling-window rate limiter backed by a Netlify Blobs store; the whole body is wrapped in try/catch and returns allowed when the store call fails.

Recorded rationale (verbatim from the removed comment):

```text
Best-effort: if Blobs is unavailable, fail open rather than block chat.
```

### KNOWLEDGE (module constant)

File: `website/friggframework-api/assistant.mjs`

What the code does: Template-literal grounding text injected into the assistant system prompt by buildSystemPrompt(); a condensed summary of Frigg facts rather than the full API catalog and ADR set.

Recorded rationale (verbatim from the removed comment):

```text
Condensed, curated grounding. Deliberately not the full 224-API catalog or
all 27 ADRs — the assistant points people at /roadmap/ for the searchable
directory rather than reciting it. Keeps the prompt tight and the answers
honest about where the authoritative lists live.
```

### module scope (esbuild resolution)

File: `website/tools/freya-vendor/build.mjs`

What the code does: Build script that bundles the vendored Freya runtime; resolves esbuild from the Freya checkout's node_modules, falling back to pnpm's nested store.

Recorded rationale (verbatim from the removed comment):

```text
Use the esbuild that ships in the Freya checkout so this needs no extra install.
pnpm keeps it in the nested store rather than hoisting it, so resolve it there
if a plain top-level require misses.
```

### module scope (scoped symlink tree)

File: `website/tools/freya-vendor/build.mjs`

What the code does: Creates a node_modules/@freyaframework symlink tree in the Freya checkout so bare @freyaframework/* imports resolve via esbuild nodePaths.

Recorded rationale (verbatim from the removed comment):

```text
pnpm doesn't link the workspace packages into the root node_modules (the root
doesn't depend on them), and the packages import each other by bare
@freyaframework/* specifier. Materialize a scoped symlink tree so both our
imports and the internal cross-package imports resolve via nodePaths.
```

### module header

File: `website/tools/freya-vendor/entry.mjs`

What the code does: Entry module for the vendored Freya bundle; imports specific adapter files from @freyaframework packages rather than the package barrels.

Recorded rationale (verbatim from the removed comment):

```text
Why deep imports instead of the package barrels: the @freyaframework/llm barrel
re-exports the transformers-js embedding adapter, and the memory barrel carries
the Postgres adapters. We need none of that here. Importing the specific adapter
files keeps those (and their heavy optional deps) out of the bundle graph. The
only optional dep that remains referenced is @huggingface/transformers, and only
via a lazy `await import()` inside an embedding path we never call — it is marked
external in build.mjs and never loads at runtime.
```

### activeData

File: `website/tools/freya-vendor/entry.mjs`

What the code does: Module-level holder for the current request's retrieval data (ADRs, APIs, categories) that the RoadmapTools executor reads during a turn.

Recorded rationale (verbatim from the removed comment):

```text
Retrieval data for the current request, set at the top of each runTurn call.
A warm Netlify instance handles one request at a time, so a module-level holder
is safe; the tool executor reads whatever the latest turn supplied.
```

## Consequences

- The reasoning above is the authoritative record for these symbols now that the inline comments are gone. Changes to the listed behaviour should update this ADR.
- The code no longer carries the explanation next to the line, so a reader must follow the file and symbol names here.
