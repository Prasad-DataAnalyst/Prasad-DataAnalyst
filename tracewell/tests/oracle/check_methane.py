"""Methane export oracle: python3 -I check_methane.py <package.zip>. Verifies CHECKSUMS.sha256
against every entry and the manifest's file list, and follows audit.jsonl from entry to entry by
their hashes to the manifest's audit head. A report, reconciliation.pdf, is read with pypdf and
with poppler's pdftotext and pdfinfo, independently of the product's readers: the page count, the
document title and author, the PDF version and page size, and whether both readers find the
reconciliation's SHA-256, the technologies', the built-in library's, each rule pack's and each
source file's in the text. A workbook, ogmp-reconciliation.xlsx, is read with openpyxl: its sheets,
each one's frozen header, filter and merged cells, whether every number is stored as a number and
every day as a date, its document properties, the summary's items, the sites and the visits, and
whether its cells give the same checksums. A verifier package's evidence is read too: the
reconciliation's and the technologies' JSON, whose SHA-256 must be the manifest's; each dataset's
rows file, read with the csv module, every record as wide as its header; and each source file, whose
SHA-256 must name its folder and be the file ID the manifest gives the dataset's source."""

import csv
import datetime
import hashlib
import io
import json
import os
import re
import sys

import openpyxl
from pypdf import PdfReader

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from check_pdf import poppler  # noqa: E402
from common import emit, open_package  # noqa: E402

HEX64 = re.compile(r"\b[0-9a-f]{64}\b")
# The workbook's columns of numbers, besides those whose header gives a unit in brackets.
NUMBER_COLUMNS = {"Value", "Low", "High", "Ratio", "Ratio low", "Ratio high", "Sources", "Visits", "Measurements",
                  "Non-detects", "Operating share", "Screening detections", "Rows", "Counted", "Left out",
                  "Findings", "No."}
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


def named_checksums(manifest):
    """The checksums every output must name: the reconciliation's, the technologies', the
    library's, each rule pack's and each source file's."""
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
    return named


def report_facts(data, manifest):
    reader = PdfReader(io.BytesIO(data), strict=True)
    pypdf_text = "\n".join(page.extract_text() for page in reader.pages)
    poppler_text, info = poppler(data)
    both = set(HEX64.findall(pypdf_text)) & set(HEX64.findall(poppler_text))
    return {
        "pages": len(reader.pages),
        "poppler_pages": int(info.get("Pages", "0")),
        "version": info.get("PDF version"),
        "page_size": info.get("Page size"),
        "title": reader.metadata.title,
        "poppler_title": info.get("Title"),
        "author": reader.metadata.author,
        "names_project": f"Methane reconciliation: {manifest['project']['name']}" in poppler_text,
        "missing": sorted(k for k, v in named_checksums(manifest).items() if v not in both),
    }


def plain(v):
    """A cell's value as JSON carries it: a day as its ISO date, a time to the second."""
    if isinstance(v, datetime.datetime):
        return v.date().isoformat() if v.time() == datetime.time() else v.isoformat()
    if isinstance(v, datetime.date):
        return v.isoformat()
    return v


def workbook_facts(data, manifest):
    book = openpyxl.load_workbook(io.BytesIO(data))
    problems = []
    for ws in book.worksheets:
        header = [c.value for c in ws[1]]
        if ws.freeze_panes != "A2":
            problems.append(f"the {ws.title} sheet's header is frozen at {ws.freeze_panes}, not A2")
        last = openpyxl.utils.get_column_letter(len(header))
        if ws.auto_filter.ref != f"A1:{last}{ws.max_row}":
            problems.append(f"the {ws.title} sheet's filter is {ws.auto_filter.ref}")
        if ws.merged_cells.ranges:
            problems.append(f"the {ws.title} sheet has merged cells")
        for row in ws.iter_rows(min_row=2):
            for cell in row:
                name = header[cell.column - 1] or ""
                numeric = "[" in name or name in NUMBER_COLUMNS
                if cell.value is None:
                    continue
                if numeric and (isinstance(cell.value, bool) or not isinstance(cell.value, (int, float))):
                    problems.append(f"{ws.title}!{cell.coordinate} holds {cell.value!r}, not a number")
                if name in ("Day", "Time") and not cell.is_date:
                    problems.append(f"{ws.title}!{cell.coordinate} is not a date")

    def table(name):
        rows = [[plain(c.value) for c in r] for r in book[name].iter_rows()]
        header = rows[0]
        return [dict(zip(header, r)) for r in rows[1:]]

    summary = {r["Item"]: r["Text"] if r["Text"] is not None else r["Value"] for r in table("Summary")}
    text = {str(c.value) for ws in book.worksheets for r in ws.iter_rows() for c in r if isinstance(c.value, str)}
    return {
        "problems": problems,
        "sheets": book.sheetnames,
        "title": book.properties.title,
        "creator": book.properties.creator,
        "summary": summary,
        "sites": [[s["Site"], s["Status"], s["Agreement"], s["To investigate"]] for s in table("Sites")],
        "visits": [
            [v["Site"], v["Dataset"], v["Technology"], v["Day"], v["Rate [kg/h]"], v["Measurements"], v["Non-detects"]]
            for v in table("Visits")
        ],
        "missing": sorted(k for k, v in named_checksums(manifest).items() if v not in text),
    }


def evidence_facts(files, manifest):
    problems = []
    for name, sha in (("reconciliation.json", manifest["reconciliation"]["sha256"]),
                      ("technologies.json", manifest["technologies"]["sha256"])):
        data = files.get(name)
        if data is None:
            problems.append(f"{name} is missing")
            continue
        if hashlib.sha256(data).hexdigest() != sha:
            problems.append(f"{name} does not have the SHA-256 the manifest gives")
        try:
            json.loads(data.decode("utf-8"))
        except ValueError as e:
            problems.append(f"{name} does not parse as JSON: {e}")
    rows = {}
    for d in manifest["datasets"]:
        path = next((f["path"] for f in manifest["files"]
                     if f["role"] == "rows" and f["path"].startswith(f"rows/{d['id']}-")), None)
        if path is None or path not in files:
            problems.append(f"the rows of {d['name']} are missing")
            continue
        text = files[path].decode("utf-8")
        if text.startswith("\ufeff"):
            problems.append(f"{path} starts with a byte-order mark")
        table = list(csv.reader(io.StringIO(text, newline="")))
        header, body = table[0], table[1:]
        if any(len(r) != len(header) for r in body):
            problems.append(f"{path} has records of another width than its header")
        if len(body) != d["rows"]:
            problems.append(f"{path} holds {len(body)} rows, not the {d['rows']} the manifest gives")
        rows[d["name"]] = {"header": header[:9], "rows": [r[:9] for r in body[:20]]}
    sources = sorted({d["source"]["fileId"] for d in manifest["datasets"] if d["source"] is not None})
    originals = []
    for name, data in files.items():
        if name.startswith("originals/"):
            folder = name.split("/")[1]
            if hashlib.sha256(data).hexdigest() != folder:
                problems.append(f"{name} is not the file its folder names")
            originals.append(folder)
    if sorted(originals) != sources:
        problems.append("the package does not hold each source file once")
    return {"problems": problems, "rows": rows, "originals": len(originals)}


def main(path):
    files, manifest = open_package(path)
    problems = checksum_problems(files, manifest)
    audit, entries = audit_problems(files, manifest)
    problems.extend(audit)
    readme = files["README.txt"].decode("utf-8")
    facts = {
        "ok": not problems,
        "problems": problems,
        "entries": sorted(files),
        "owner": manifest.get("owner"),
        "output": manifest.get("output"),
        "auditEntries": len(entries),
        "lastAction": entries[-1]["action"] if entries else None,
        "readme_names_reconciliation": manifest["reconciliation"]["sha256"] in readme,
        "readme_lists_open_warnings": "OPEN WARNINGS" in readme,
    }
    if "reconciliation.pdf" in files:
        facts.update(report_facts(files["reconciliation.pdf"], manifest))
    if "ogmp-reconciliation.xlsx" in files:
        facts["workbook"] = workbook_facts(files["ogmp-reconciliation.xlsx"], manifest)
    if manifest.get("output") == "verifier-package":
        facts["evidence"] = evidence_facts(files, manifest)
    emit(facts)


if __name__ == "__main__":
    main(sys.argv[1])
