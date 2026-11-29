#!/usr/bin/env python3
"""Render a DOCX with LibreOffice headless and report its vertical rhythm.

Used to settle how an engine combines paragraph spacing: `w:after` of one
paragraph with `w:before` of the next (sum vs max). The companion fixture
`e2e/fixtures/spacing-probe.docx` mirrors the client contract template's spacing
(body `line=300 auto` + `after=120`, heading `before=240` / `after=120` /
`line=360 auto`) so the gaps can be compared against the editor's own numbers:

    body -> body    19.5 pt line + 6 pt after            = 25.5 pt
    body -> heading 19.5 + 6 (after) + 12 (before)       = 37.5 pt  (sum)
                    19.5 + max(6, 12)                    = 31.5 pt  (max)
    heading -> body 23.4 pt line + 6 pt after            = 29.4 pt

Usage (CI installs `soffice`):
    python3 scripts/spacing-probe.py e2e/fixtures/spacing-probe.docx
"""

import re
import subprocess
import sys
import tempfile
from pathlib import Path

import pymupdf

PT_PER_INCH = 72.0


def convert(docx: Path, outdir: Path) -> Path:
    subprocess.run(
        ["soffice", "--headless", "--norestore", "--convert-to", "pdf", "--outdir", str(outdir), str(docx)],
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    pdf = outdir / (docx.stem + ".pdf")
    if not pdf.exists():
        raise SystemExit(f"conversion produced no PDF next to {docx}")
    return pdf


def rows(pdf: Path):
    """Unique baseline y (pt, from the page top) + text, per page."""
    doc = pymupdf.open(pdf)
    pages = []
    for page in doc:
        buckets = {}
        for block in page.get_text("dict")["blocks"]:
            if block["type"] != 0:
                continue
            for line in block["lines"]:
                for span in line["spans"]:
                    if not span["text"].strip():
                        continue
                    buckets.setdefault(round(span["origin"][1], 2), []).append(span)
        pages.append([(y, "".join(s["text"] for s in sorted(buckets[y], key=lambda s: s["origin"][0]))) for y in sorted(buckets)])
    return pages


def main() -> int:
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    docx = Path(sys.argv[1]).resolve()
    outdir = Path(sys.argv[3]).resolve() if len(sys.argv) > 3 and sys.argv[2] == "--outdir" else None
    if outdir is not None:
        outdir.mkdir(parents=True, exist_ok=True)
        pdf = convert(docx, outdir)
        pages = rows(pdf)
    else:
        with tempfile.TemporaryDirectory() as tmp:
            pdf = convert(docx, Path(tmp))
            pages = rows(pdf)
    print(f"=== {docx.name}: {len(pages)} page(s)")
    for index, page in enumerate(pages, 1):
        print(f"--- page {index}: {len(page)} text rows")
        previous = None
        for y, text in page:
            gap = "" if previous is None else f"+{y - previous:6.2f}"
            previous = y
            print(f"  y={y:8.2f} {gap:>7}  {text[:32]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())