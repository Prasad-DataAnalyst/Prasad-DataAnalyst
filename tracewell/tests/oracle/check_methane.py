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
SHA-256 must name its folder and be the file ID the manifest gives the dataset's source. Where a
dataset gives a run signal, the hours are worked out again from the rows files alone: how long each
reading holds, and how long each site ran, was stopped and is not known to have done either, by
cutting the period at every reading of the site's equipment and asking of each piece what ran."""

import bisect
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
        "hours": [
            [s["Site"], s["Operating hours [h]"], s["Hours not known [h]"], s["Operating share"]] for s in table("Sites")
        ],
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


DAY = 86_400_000
HOUR = 3_600_000


def instant(text):
    """A date's or a date-time's milliseconds since 1970, and whether it is a date."""
    dated = len(text) == 10
    at = datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
    if dated:
        at = at.replace(tzinfo=datetime.timezone.utc)
    since = at - datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc)
    return since // datetime.timedelta(milliseconds=1), dated


def says(condition, text):
    """What a reading says of its equipment, by the condition the manifest gives."""
    text = text.strip()
    if condition["test"] == "states":
        return next((k for k in ("running", "stopped") if text in condition[k]), "unknown")
    if text == "":
        return "unknown"
    v, limit = float(text), condition["value"]
    runs = {"above": v > limit, "at-least": v >= limit, "below": v < limit, "at-most": v <= limit}
    return "running" if runs[condition["test"]] else "stopped"


def signal_readings(files, manifest, problems):
    """Every reading of the run signals that has a site, a time and, when it is named, its
    equipment, in the order of the datasets and their rows, and the hours the rows files give it."""
    readings = []
    for k, d in enumerate(manifest["datasets"]):
        signal = d.get("runSignal")
        if signal is None or d["use"] == "unused":
            continue
        path = next(f["path"] for f in manifest["files"]
                    if f["role"] == "rows" and f["path"].startswith(f"rows/{d['id']}-"))
        table = csv.DictReader(io.StringIO(files[path].decode("utf-8"), newline=""))

        def header(name):
            found = [h for h in table.fieldnames[9:] if h == name or h.startswith(f"{name} [")]
            if len(found) != 1:
                problems.append(f"{d['name']} has {len(found)} columns named {name}")
            return found[0]

        value, time = header(signal["column"]), header(signal["time"])
        equipment = None if signal["equipment"] is None else header(signal["equipment"])
        unit = signal["condition"].get("unit")
        if unit is not None and not value.endswith(f"[{unit}]"):
            problems.append(f"{d['name']}'s threshold is in {unit}, and its readings are in another unit")
        for row in table:
            machine = None if equipment is None else row[equipment].strip()
            if row["For site"] == "" or row[time] == "" or machine == "":
                continue
            at, dated = instant(row[time])
            readings.append({
                "dataset": k, "row": f"row {row['Row ID']} of {d['name']}", "site": row["For site"],
                "equipment": machine, "at": at, "dated": dated, "state": says(signal["condition"], row[value]),
                "outcome": row["Outcome"], "as": row["Counted as"], "hours": row["Hours read [h]"],
            })
    return readings


def signal_series(readings):
    """The series: a site's equipment by its name, whatever dataset names it; readings of the site
    itself are one series when each dataset's end by the time the next one's start."""
    series = {}
    whole = {}
    for r in readings:
        if r["equipment"] is None:
            whole.setdefault(r["site"], {}).setdefault(r["dataset"], []).append(r)
        else:
            series.setdefault((r["site"], r["equipment"]), []).append(r)
    for site, datasets in whole.items():
        spans = sorted((min(r["at"] for r in rs), max(r["at"] for r in rs), k) for k, rs in datasets.items())
        if all(a[1] <= b[0] for a, b in zip(spans, spans[1:])):
            series[(site, None)] = [r for k in sorted(datasets) for r in datasets[k]]
        else:
            for k, rs in datasets.items():
                series[(site, k)] = rs
    return series


def signal_facts(files, manifest):
    """Each site's hours running, stopped and not known, worked out from the rows files, and where
    the package gives others."""
    problems = []
    result = json.loads(files["reconciliation.json"].decode("utf-8"))
    start = instant(result["settings"]["from"])[0]
    end = instant(result["settings"]["to"])[0] + DAY
    readings = signal_readings(files, manifest, problems)
    # The series of each site that say something of the period: the times and the readings of each.
    sites = {}
    for (site, _), rs in signal_series(readings).items():
        # Of the readings at one time the last holds; a date's reading holds for its day at most,
        # and the last reading, unless it is a date's, for no time.
        at_once = {r["at"]: r for r in rs}
        kept = [at_once[t] for t in sorted(at_once)]
        for r, after in zip(kept, kept[1:] + [None]):
            stop = r["at"] + DAY if r["dated"] else None
            if after is not None:
                stop = after["at"] if stop is None else min(stop, after["at"])
            r["until"] = r["at"] if stop is None else stop
            r["held"] = max(0, min(r["until"], end) - max(r["at"], start))
            r["counts"] = r["held"] > 0 or start <= r["at"] < end
        if any(r["counts"] for r in kept):
            sites.setdefault(site, []).append(([r["at"] for r in kept], kept))
    for r in readings:
        counts = r.get("counts", False)
        if (r["outcome"] == "counted") != counts:
            problems.append(f"{r['row']} is {r['outcome']}")
        elif counts:
            word = {"running": "running", "stopped": "not running", "unknown": "state not known"}[r["state"]]
            if r["as"] != word or float(r["hours"]) != r["held"] / HOUR:
                problems.append(f"{r['row']} holds {r['held'] / HOUR} h {word}, not {r['hours']} h {r['as']}")
    hours = {}
    for site, series in sites.items():
        cuts = {start, end}
        for _, kept in series:
            cuts.update(t for r in kept for t in (r["at"], r["until"]) if start < t < end)
        cuts = sorted(cuts)
        total = {"running": 0, "stopped": 0, "unknown": 0}
        for a, b in zip(cuts, cuts[1:]):
            states = []
            for times, kept in series:
                i = bisect.bisect_right(times, a) - 1
                states.append(kept[i]["state"] if i >= 0 and a < kept[i]["until"] else "unknown")
            total["running" if "running" in states else "stopped" if set(states) == {"stopped"} else "unknown"] += b - a
        hours[site] = [total[k] / HOUR for k in ("running", "stopped", "unknown")]
    stated = {}
    for d in manifest["datasets"]:
        if d["kind"] == "operations" and d.get("runSignal") is None and d["use"] != "unused":
            path = next(f["path"] for f in manifest["files"]
                        if f["role"] == "rows" and f["path"].startswith(f"rows/{d['id']}-"))
            for row in csv.DictReader(io.StringIO(files[path].decode("utf-8"), newline="")):
                if row["Outcome"] == "counted":
                    stated[row["For site"]] = stated.get(row["For site"], 0) + float(row["Hours read [h]"])
    for s in result["sites"]:
        ran = hours.get(s["site"])
        known = None if ran is None or ran[0] + ran[1] == 0 else ran[0]
        given = [x for x in (known, stated.get(s["site"])) if x is not None]
        want = None if given == [] else sum(given)
        got = s["operatingHours"]
        if (want is None) != (got is None) or (want is not None and abs(want - got) > 1e-9):
            problems.append(f"{s['site']} operated for {want} h, not {got}")
        if s["unknownHours"] != (None if ran is None else ran[2]):
            problems.append(f"{s['site']} is not known for {ran and ran[2]} h, not {s['unknownHours']}")
    return {"problems": problems, "readings": len(readings), "hours": hours}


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
        facts["signals"] = signal_facts(files, manifest)
    emit(facts)


if __name__ == "__main__":
    main(sys.argv[1])
