"""Methane export oracle: python3 -I check_methane.py <package.zip>. Verifies CHECKSUMS.sha256
against every entry and the manifest's file list, follows audit.jsonl from entry to entry by
their hashes to the manifest's audit head, and reads reconciliation.pdf with pypdf and with
poppler's pdftotext and pdfinfo, independently of the product's readers: the page count, the
document title and author, the PDF version and page size, and whether both readers find the
reconciliation's SHA-256, the technologies', the built-in library's, each rule pack's and each
source file's in the text."""

import hashlib
import io
import json
import os
import re
import sys

from pypdf import PdfReader

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from check_pdf import poppler  # noqa: E402
from common import emit, open_package  # noqa: E402

HEX64 = re.compile(r"\b[0-9a-f]{64}\b")
REQUIRED = ["format", "formatVersion", "exportId", "createdAt", "appVersion", "owner", "output", "project",
            "reconciliation", "datasets", "technologies", "rulePacks", "openWarnings", "files", "validation",
            "auditHead"]


def checksum_problems(files, manifest):
    problems = []
    sums = {}
    for line in files.get("CHECKSUMS.sha256", b"").decode("utf-8").splitlines():
        digest, _, name = line.partition("  ")
        sums[name] = digest
    if not sums:
        problems.append("CHECKSUMS.sha256 is missing or empty")
    for name, data in files.items():
        if name != "CHECKSUMS.sha256" and sums.get(name) != hashlib.sha256(data).hexdigest():
            problems.append(f"{name} does not match CHECKSUMS.sha256")
    for name in sums:
        if name not in files:
            problems.append(f"{name} is listed in CHECKSUMS.sha256 but missing")
    for key in REQUIRED:
        if key not in manifest:
            problems.append(f"manifest.json has no {key}")
    if manifest.get("format") != "tracewell-methane-export":
        problems.append(f"manifest format is {manifest.get('format')!r}")
    for f in manifest.get("files", []):
        data = files.get(f["path"])
        if data is None:
            problems.append(f"manifest lists {f['path']}, which is missing")
        elif hashlib.sha256(data).hexdigest() != f["sha256"] or len(data) != f["size"]:
            problems.append(f"{f['path']} does not match the manifest")
    if not manifest.get("validation", {}).get("ok"):
        problems.append("the manifest records a failed validation")
    return problems


def audit_problems(files, manifest):
    """Each entry names the one before it by its hash, and the last is the manifest's audit head."""
    problems = []
    entries = [json.loads(line) for line in files["audit.jsonl"].decode("utf-8").splitlines() if line]
    previous = None
    for k, e in enumerate(entries):
        if e.get("seq") != k + 1:
            problems.append(f"entry {k + 1} has the number {e.get('seq')}")
        if previous is not None and e.get("prev") != previous.get("hash"):
            problems.append(f"entry {e.get('seq')} does not name the hash of the one before it")
        previous = e
    head = manifest.get("auditHead", {})
    if previous is None or previous.get("seq") != head.get("seq") or previous.get("hash") != head.get("hash"):
        problems.append("the last entry is not the manifest's audit head")
    return problems, entries


def main(path):
    files, manifest = open_package(path)
    problems = checksum_problems(files, manifest)
    audit, entries = audit_problems(files, manifest)
    problems.extend(audit)
    data = files["reconciliation.pdf"]
    reader = PdfReader(io.BytesIO(data), strict=True)
    pypdf_text = "\n".join(page.extract_text() for page in reader.pages)
    poppler_text, info = poppler(data)
    both = set(HEX64.findall(pypdf_text)) & set(HEX64.findall(poppler_text))
    named = {
        "reconciliation": manifest["reconciliation"]["sha256"],
        "technologies": manifest["technologies"]["sha256"],
        "library": manifest["technologies"]["library"]["sha256"],
    }
    for p in manifest["rulePacks"]:
        named[f"pack {p['id']}"] = p["sha256"]
    for d in manifest["datasets"]:
        if d["source"] is not None:
            named[f"source {d['source']['name']}"] = d["source"]["fileId"]
    readme = files["README.txt"].decode("utf-8")
    emit(
        {
            "ok": not problems,
            "problems": problems,
            "entries": sorted(files),
            "owner": manifest.get("owner"),
            "output": manifest.get("output"),
            "auditEntries": len(entries),
            "lastAction": entries[-1]["action"] if entries else None,
            "pages": len(reader.pages),
            "poppler_pages": int(info.get("Pages", "0")),
            "version": info.get("PDF version"),
            "page_size": info.get("Page size"),
            "title": reader.metadata.title,
            "poppler_title": info.get("Title"),
            "author": reader.metadata.author,
            "names_project": f"Methane reconciliation: {manifest['project']['name']}" in poppler_text,
            "missing": sorted(k for k, v in named.items() if v not in both),
            "readme_names_reconciliation": manifest["reconciliation"]["sha256"] in readme,
            "readme_lists_open_warnings": "OPEN WARNINGS" in readme,
        }
    )


if __name__ == "__main__":
    main(sys.argv[1])
