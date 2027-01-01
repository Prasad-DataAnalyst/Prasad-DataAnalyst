"""Emissions statement oracle: python3 -I check_statement.py <package.zip> <register.csv>
[<corrections as JSON>]. Works out again what each cargo of an LNG plant's register caused until it
was delivered, from the register's own file alone and in exact fractions: by the emission factors
and methane slips of Regulation (EU) 2015/757 and the warming potentials of the IPCC's fifth
assessment report, which stand here too, and with the figures for the energy that left the upstream
and the pipeline carried to that energy. It compares every figure of the package's manifest. Then it
reads each document with pypdf and with poppler's pdftotext, apart from the product's reader, and
checks that both find who states the emissions, what cargo it is and every figure as the document
rounds it. The corrections say which cells the analyst put right, by cargo and header. At last it
compares each cargo with what the plant itself states. It shares no code with either engine."""

import csv
import io
import json
import os
import re
import sys
from fractions import Fraction

from pypdf import PdfReader

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from check_pdf import poppler  # noqa: E402
from common import emit, open_package  # noqa: E402

# t of CO2, CH4 and N2O for each t that burned, and the share that leaves unburned, %: Regulation (EU)
# 2015/757, Annex I, part A, as amended in 2023.
FUELS = {
    "LNG in slow-speed Otto engines": ("2.750", "0", "0.00011", "1.7"),
    "LNG in medium-speed Otto engines": ("2.750", "0", "0.00011", "3.1"),
    "Marine diesel or gas oil": ("3.206", "0.00005", "0.00018", "0"),
}
# t of CO2 that a t counts as, over 100 years: IPCC fifth assessment report, table 8.A.1.
CH4, N2O = 28, 265
# The register's columns of what was burned on the ship, in its order.
BURNED = [
    ("Ballast voyage", "Main engine gas ballast (t)", "LNG in slow-speed Otto engines"),
    ("Ballast voyage", "Generator gas ballast (t)", "LNG in medium-speed Otto engines"),
    ("Ballast voyage", "MGO ballast (t)", "Marine diesel or gas oil"),
    ("Laden voyage", "Main engine gas laden (t)", "LNG in slow-speed Otto engines"),
    ("Laden voyage", "Generator gas laden (t)", "LNG in medium-speed Otto engines"),
    ("Laden voyage", "MGO laden (t)", "Marine diesel or gas oil"),
]
DETAILS = {"Vessel": "Vessel", "IMO number": "IMO no.", "Load port": "Load port", "Loaded on": "Loaded on",
           "Discharge port": "Discharge port", "Delivered on": "Delivered on"}
ZERO = Fraction(0)


def register_rows(path, corrections):
    """The register's row of each cargo, with the cells put right; a cargo that was sent twice counts once."""
    with open(path, encoding="utf-8-sig", newline="") as f:
        lines = list(csv.reader(f))
    top = next(i for i, line in enumerate(lines) if line and line[0] == "Cargo")
    rows = {}
    for line in lines[top + 1:]:
        row = dict(zip(lines[top], line))
        if rows.setdefault(row["Cargo"], row) != row:
            raise ValueError(f"two rows of cargo {row['Cargo']} differ")
    for cargo, cells in corrections.items():
        for header, value in cells.items():
            if header not in rows[cargo]:
                raise ValueError(f"the register has no column {header}")
            rows[cargo] = {**rows[cargo], header: value}
    return rows


def source(amount, co2, ch4, n2o, co2e, energy=None, blank=False):
    return {"amount": amount, "energy": energy, "co2": co2, "ch4": ch4, "n2o": n2o, "co2e": co2e, "blank": blank}


def stage(name, sources, delivered, secondary):
    """A stage's sum; its methane is known only when every source states it or holds none besides."""
    co2e = sum((s["co2e"] for s in sources if s["co2e"] is not None), ZERO)
    known = all(s["ch4"] is not None for s in sources) or any(s["co2e"] is None for s in sources)
    ch4 = sum((s["ch4"] for s in sources if s["ch4"] is not None), ZERO) if known else None
    return {"stage": name, "co2e": co2e, "intensity": co2e * 1000 / delivered, "ch4": ch4,
            "secondary": Fraction(100 if secondary else 0)}


def figures(row):
    """Everything a statement says of a cargo, in exact fractions."""
    number = {k: Fraction(v) for k, v in row.items() if re.fullmatch(r"-?[0-9]+(\.[0-9]+)?", v)}
    loaded, delivered = number["Energy loaded (MMBtu)"], number["Energy delivered (MMBtu)"]
    pipeline, plant = number["Pipeline shrinkage"], number["Plant shrinkage"]
    # What left the pipeline went into the plant, and what left the upstream went into the pipeline.
    into_plant = loaded * plant
    into_pipeline = into_plant * pipeline
    up, pipe = number["Upstream (kgCO2e/MMBtu)"], number["Pipeline (kgCO2e/MMBtu)"]
    upstream = [source(up, None, None, None, up * into_pipeline / 1000, into_pipeline)]
    transmission = [source(pipe, None, None, None, pipe * into_plant / 1000, into_plant)]
    emitted, methane = number["Plant emissions (tCO2e)"], number["Plant methane (kg)"] / 1000
    # The methane is part of the plant's CO2 equivalent, so it adds nothing to it.
    liquefaction = [source(emitted, None, None, None, emitted), source(methane, None, methane, None, None)]
    ship = []
    for _, header, fuel in BURNED:
        co2, ch4, n2o, slip = (Fraction(x) for x in FUELS[fuel])
        t = number.get(header, ZERO)
        unburned = t * slip / 100
        burned = t - unburned
        gases = (burned * co2, unburned + burned * ch4, burned * n2o)
        ship.append(source(t, *gases, gases[0] + CH4 * gases[1] + N2O * gases[2], blank=row[header] == ""))
    vented = number.get("Mast venting laden (kg)", ZERO) / 1000
    ship.append(source(vented, None, vented, None, CH4 * vented, blank=row["Mast venting laden (kg)"] == ""))
    stages = [stage("production", upstream, delivered, True), stage("transmission", transmission, delivered, True),
              stage("liquefaction", liquefaction, delivered, False), stage("shipping", ship, delivered, False)]
    co2e = sum(s["co2e"] for s in stages)
    return {
        "energy": delivered, "mass": number["LNG delivered (t)"], "loaded": loaded, "gained": delivered > loaded,
        "shrinkage": {"transmission": pipeline, "liquefaction": plant},
        "co2e": co2e, "intensity": co2e * 1000 / delivered, "ch4": None, "ch4Intensity": None, "ch4Share": None,
        "secondary": (stages[0]["co2e"] + stages[1]["co2e"]) * 100 / co2e,
        "stages": stages, "sources": [*upstream, *transmission, *liquefaction, *ship],
    }


def differences(stated, expected, where):
    """Where the manifest's figures are others, and how many agree to twelve digits."""
    if isinstance(expected, dict) or isinstance(expected, list):
        keys = expected if isinstance(expected, dict) else range(len(expected))
        if type(stated) is not type(expected) or set(stated if isinstance(stated, dict) else range(len(stated))) != set(keys):
            return [f"{where} is {stated!r}"], 0
        found = [differences(stated[k], expected[k], f"{where}.{k}") for k in keys]
        return [p for problems, _ in found for p in problems], sum(n for _, n in found)
    if isinstance(expected, Fraction):
        same = not isinstance(stated, bool) and isinstance(stated, (int, float)) and (
            abs(Fraction(stated) - expected) <= abs(expected) * Fraction(1, 10**12))
    else:
        same = type(stated) is type(expected) and stated == expected
    return ([], 1) if same else ([f"{where} is {stated!r}, not {expected if expected is None else str(float(expected))}"], 0)


def shown(x, decimals):
    return f"{float(x):.{decimals}f}"


def expected_lines(cargo, row, f, reporter, changed):
    """The lines that the document must have, each as its cells stand beside one another."""
    lines = [f"Emissions statement: LNG cargo {cargo}", f"Stated by {reporter}", f"Cargo {cargo}"]
    lines += [f"{label} {row[header]}" for label, header in DETAILS.items()]
    lines += [
        f"Energy delivered {shown(f['energy'], 0)} MMBtu by gross calorific value",
        f"LNG delivered {shown(f['mass'], 1)} t",
        f"Gross calorific value {shown(f['energy'] / f['mass'], 3)} MMBtu/t",
        f"Energy loaded {shown(f['loaded'], 0)} MMBtu by gross calorific value",
        f"Total {shown(f['co2e'], 1)} t CO2e",
        f"Intensity {shown(f['intensity'], 3)} kg CO2e for each MMBtu delivered",
        f"Secondary data {shown(f['secondary'], 1)} % of the total",
    ]
    names = {"production": "Production and gathering", "transmission": "Transmission",
             "liquefaction": "Liquefaction, storage and loading", "shipping": "Shipping"}
    for s in f["stages"]:
        factor = f["shrinkage"].get(s["stage"])
        lines.append(" ".join([
            names[s["stage"]], shown(s["co2e"], 1), shown(s["intensity"], 3),
            "not given" if s["ch4"] is None else shown(s["ch4"], 3),
            *([] if factor is None else [shown(factor, 4)]), f"{shown(s['secondary'], 1)} %"]))
    lines.append(f"Total {shown(f['co2e'], 1)} {shown(f['intensity'], 3)} not given {shown(f['secondary'], 1)} %")
    lines += [" ".join([fuel, *(f"{float(Fraction(x)):.10f}".rstrip("0").rstrip(".") for x in factors)])
              for fuel, factors in FUELS.items()]
    if not changed:
        lines.append("No value behind this statement was changed by hand.")
    return lines


def expected_sources(f):
    """What each numbered line of the sources must end with: its amount and its gases."""
    ends = []
    for s in f["sources"]:
        amount = "none: the cell is empty" if s["blank"] else (
            f"{shown(s['amount'], 3)} t" if s["energy"] is None else f"{shown(s['amount'], 4)} kg CO2e/MMBtu of")
        gases = [shown(s[gas], decimals) for gas, decimals in (("co2", 1), ("ch4", 3), ("n2o", 3)) if s[gas] is not None]
        ends.append(" ".join([amount, *gases, "already" if s["co2e"] is None else shown(s["co2e"], 1)]))
    return ends


def read(pdf):
    """The lines of a document as each of two readers finds them, and its title and author."""
    reader = PdfReader(io.BytesIO(pdf), strict=True)
    by_pypdf = "\n".join(page.extract_text() for page in reader.pages)
    by_poppler, info = poppler(pdf)
    texts = {name: [" ".join(line.split()) for line in text.splitlines()]
             for name, text in (("pypdf", by_pypdf), ("poppler", by_poppler))}
    return texts, (reader.metadata.title, reader.metadata.author), (info.get("Title"), info.get("Author")), len(reader.pages)


def document_problems(name, pdf, cargo, row, f, manifest, changed, others):
    """What one of the readers does not find in a cargo's document, and how many figures both find."""
    reporter = manifest["statement"]["settings"]["reporter"]
    texts, properties, seen, pages = read(pdf)
    problems, found = [], 0
    if properties != seen or properties != (f"Emissions statement: LNG cargo {cargo}", reporter):
        problems.append(f"{name}: its title and author are {properties} and {seen}")
    lines = expected_lines(cargo, row, f, reporter, changed)
    sums = [s["fileId"] for s in manifest["sources"]] + [manifest["dataset"]["viewDigest"]]
    for reader, text in texts.items():
        missing = [line for line in lines if line not in text]
        words = " ".join(text)
        missing += [x for x in sums if x not in words]
        for i, end in enumerate(expected_sources(f), start=1):
            if not any(line.startswith(f"{i} ") and line.endswith(f" {end}") for line in text):
                missing.append(f"source {i}: {end}")
        # A change by hand is listed with the column it was made in.
        missing += [f"a change of {c}" for c in changed if not any(re.match(rf"{re.escape(c)} [0-9]+ ", x) for x in text)]
        missing += [f"only its own cargo, but {x}" for x in others if x in words]
        problems += [f"{name}: {reader} does not find {x}" for x in missing]
        found += len(lines) + len(f["sources"]) + len(sums) + len(changed) - len(missing)
    return problems, found // 2, pages


def main(path, register, corrections="{}"):
    files, manifest = open_package(path)
    corrections = json.loads(corrections)
    rows = register_rows(register, corrections)
    stated = manifest["statement"]["cargoes"]
    problems, agree, printed, pages, differs, totals = [], 0, 0, set(), {}, {}
    if len({c["cargo"] for c in stated}) != len(stated) or any(c["cargo"] not in rows for c in stated):
        problems.append(f"the statements are of {[c['cargo'] for c in stated]}")
        stated = []
    if sorted(n for n in files if n.endswith(".pdf")) != sorted(c["file"] for c in stated):
        problems.append("the documents are not those that the manifest names")
    for c in stated:
        cargo, row = c["cargo"], rows[c["cargo"]]
        f = figures(row)
        wrong, n = differences(c["figures"], f, cargo)
        problems += wrong
        agree += n
        changed = [re.sub(r" \(.*\)$", "", header) for header in corrections.get(cargo, {})]
        wrong, n, count = document_problems(
            c["file"], files[c["file"]], cargo, row, f, manifest, changed, [x for x in rows if x != cargo])
        problems += wrong
        printed += n
        pages.add(count)
        totals[cargo] = f
        # The plant's own figure, and the one that comes of adding the stages without carrying them.
        own = Fraction(row["Stated (kgCO2e/MMBtu)"])
        if abs(own - f["intensity"]) > Fraction(1, 200):
            s = f["sources"]
            added = (s[0]["amount"] + s[1]["amount"] + s[2]["co2e"] * 1000 / f["loaded"] + f["stages"][3]["intensity"])
            differs[cargo] = {"stated": row["Stated (kgCO2e/MMBtu)"], "worked_out": shown(f["intensity"], 2),
                              "added_without_carrying": shown(added, 2)}
    co2e, energy = (sum((f[k] for f in totals.values()), ZERO) for k in ("co2e", "energy"))
    emit(
        {
            "problems": problems,
            "figures": agree,
            "printed": printed,
            "documents": [c["file"] for c in stated],
            "pages": sorted(pages),
            "intensities": {cargo: shown(f["intensity"], 3) for cargo, f in totals.items()},
            "all": None if energy == 0 else {"co2e": f"{float(co2e):,.1f}", "energy": f"{float(energy):,.0f}",
                                             "intensity": shown(co2e * 1000 / energy, 3)},
            "differs": differs,
        }
    )


if __name__ == "__main__":
    main(*sys.argv[1:])
