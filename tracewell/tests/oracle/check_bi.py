"""Power BI and Tableau oracle: python3 -I check_bi.py <package.zip>. Reads the profile's data.csv,
fields.csv and data.pq (SAD section 10.1) with Python's csv and re modules alone, and reports the
encoding facts, the header, the geographic roles of the field list, the column types of the Power
Query script, every way the three files disagree with the manifest or with each other, and the
SAD 9.4 digest of every column, its values read only in the forms the profile writes."""

import csv
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from canonical import column_digest  # noqa: E402
from common import emit, open_package, text_stream  # noqa: E402

BOM = b"\xef\xbb\xbf"

# Each logical type's type in Power BI, in Tableau and in Power Query.
TYPES = {
    "string": ("Text", "String", "type text"),
    "integer": ("Whole number", "Number (whole)", "Int64.Type"),
    "number": ("Decimal number", "Number (decimal)", "type number"),
    "boolean": ("True/false", "Boolean", "type logical"),
    "date": ("Date", "Date", "type date"),
    "datetime": ("Date/time", "Date & Time", "type datetime"),
    "geometry": ("Text", "String", "type text"),
}

FIELDS_HEADER = ["Column", "Name", "Unit", "Type", "Power BI type", "Tableau type", "Geographic role"]

# A decimal number always has a point and never an exponent; a whole number has neither.
DECIMAL = re.compile(r"-?(?:0|[1-9][0-9]*)\.[0-9]+")
WHOLE = re.compile(r"-?(?:0|[1-9][0-9]*)")
DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
# A date-time in UTC without an offset, with milliseconds only when they are not zero.
DATETIME = re.compile(r"([0-9]{4}-[0-9]{2}-[0-9]{2}) ([0-9]{2}:[0-9]{2}:[0-9]{2})(\.[0-9]{3})?")

# The script's CSV source, the type of each column, and the culture its values are read in.
SOURCE = re.compile(
    r'Csv\.Document\(File\.Contents\(Folder & "data\.csv"\), \[Delimiter = ",", '
    r"Columns = ([0-9]+), Encoding = 65001, QuoteStyle = QuoteStyle\.Csv\]\)"
)
TYPED = re.compile(r'\{"((?:[^"]|"")*)", (type text|type number|type logical|type date|type datetime|Int64\.Type)\}')
CULTURE = re.compile(r'\},\s*"([^"]*)"\s*\)\s*in\s+Typed\s*$')
ESCAPE = re.compile(r"#\(([^)]*)\)")
NAMED = {"cr": "\r", "lf": "\n", "tab": "\t", "#": "#"}


def decode(raw, name, problems):
    """A file's text without its byte-order mark, and whether it had one."""
    bom = raw.startswith(BOM)
    if not bom:
        problems.append(f"{name} has no byte-order mark")
    return raw[3:].decode("utf-8") if bom else raw.decode("utf-8"), bom


def value(text, kind, where, problems):
    """A data.csv field read with its column's type, in the form the profile writes it."""
    if text == "":
        return None
    if kind == "string":
        return text
    if kind == "geometry":
        return {"geometry": json.loads(text)}
    if kind == "number":
        if not DECIMAL.fullmatch(text):
            problems.append(f"{where}: {text!r} is not a decimal number with a point and no exponent")
        return float(text)
    if kind == "integer":
        if not WHOLE.fullmatch(text):
            problems.append(f"{where}: {text!r} is not a whole number")
        return float(text)
    if kind == "boolean":
        if text not in ("true", "false"):
            problems.append(f"{where}: {text!r} is not true or false")
        return text == "true"
    if kind == "date":
        if not DATE.fullmatch(text):
            problems.append(f"{where}: {text!r} is not a date")
        return {"date": text}
    if kind == "datetime":
        m = DATETIME.fullmatch(text)
        if m is None:
            problems.append(f"{where}: {text!r} is not a date-time in UTC without an offset")
            return {"datetime": text}
        if m.group(3) == ".000":
            problems.append(f"{where}: {text!r} shows milliseconds that are zero")
        return {"datetime": f"{m.group(1)}T{m.group(2)}{m.group(3) or '.000'}Z"}
    raise ValueError(f"unknown type {kind}")


def m_text(body, problems):
    """The text of a Power Query text literal's body."""

    def one(m):
        code = m.group(1)
        if code in NAMED:
            return NAMED[code]
        if re.fullmatch(r"[0-9A-F]{4}|[0-9A-F]{8}", code):
            return chr(int(code, 16))
        problems.append(f"the script has the escape #({code})")
        return m.group(0)

    return ESCAPE.sub(one, body.replace('""', '"'))


def main(path):
    files, manifest = open_package(path)
    columns = manifest["dataset"]["columns"]
    problems = []
    for name in ("data.csv", "fields.csv", "data.pq"):
        if name not in files:
            problems.append(f"the package has no {name}")
    if problems:
        emit({"problems": problems, "columns": []})
        return

    text, data_bom = decode(files["data.csv"], "data.csv", problems)
    rows = list(csv.reader(text_stream(text)))
    header, body = rows[0], rows[1:]
    if len(header) != len(columns):
        problems.append(f"data.csv has {len(header)} columns; the manifest has {len(columns)}")
    digests = []
    for i, col in enumerate(columns):
        values = [
            value(r[i] if i < len(r) else "", col["type"], f"row {n + 1}, column {i + 1}", problems)
            for n, r in enumerate(body)
        ]
        digests.append({"header": header[i] if i < len(header) else None, "sha256": column_digest(values)})

    text, fields_bom = decode(files["fields.csv"], "fields.csv", problems)
    fields = list(csv.reader(text_stream(text))) or [[]]
    if fields[0] != FIELDS_HEADER:
        problems.append(f"fields.csv is headed {fields[0]}")
    roles = {}
    if len(fields) - 1 != len(columns):
        problems.append(f"fields.csv lists {len(fields) - 1} columns; the manifest has {len(columns)}")
    for i, (row, col) in enumerate(zip(fields[1:], columns)):
        kinds = TYPES[col["type"]]
        expected = [header[i], col["name"], col["unit"] or "", col["type"], kinds[0], kinds[1]]
        if row[:6] != expected:
            problems.append(f"fields.csv row {i + 1} reads {row[:6]}, not {expected}")
        role = row[6] if len(row) > 6 else None
        if role not in ("", "Latitude", "Longitude"):
            problems.append(f"fields.csv row {i + 1} gives the geographic role {role!r}")
        elif role != "":
            roles[header[i]] = role

    text, script_bom = decode(files["data.pq"], "data.pq", problems)
    # The script's comments are whole lines.
    code = "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("//"))
    source = SOURCE.search(code)
    if source is None:
        problems.append("the script does not read data.csv as UTF-8 CSV with commas")
    elif int(source.group(1)) != len(header):
        problems.append(f"the script reads {source.group(1)} columns; data.csv has {len(header)}")
    typed = [(m_text(m.group(1), problems), m.group(2)) for m in TYPED.finditer(code)]
    if [n for n, _ in typed] != header:
        problems.append(f"the script types the columns {[n for n, _ in typed]}, not {header}")
    for (name, kind), col in zip(typed, columns):
        if kind != TYPES[col["type"]][2]:
            problems.append(f"the script gives {name!r} {kind}, not {TYPES[col['type']][2]}")
    culture = CULTURE.search(code)
    if culture is None or culture.group(1) != "en-US":
        problems.append("the script does not read values as en-US writes them")

    emit(
        {
            "bom": {"data": data_bom, "fields": fields_bom, "script": script_bom},
            "crlf": "\r\n" in files["data.csv"].decode("utf-8", "replace"),
            "rows": len(body),
            "header": header,
            "roles": roles,
            "scriptTypes": [kind for _, kind in typed],
            "problems": problems,
            "columns": digests,
        }
    )


if __name__ == "__main__":
    main(sys.argv[1])
