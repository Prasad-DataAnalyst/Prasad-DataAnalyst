"""Report oracle: python3 -I check_report.py <package.zip> <field workbook.xlsx>. Opens the workbook
of a daily or monthly report with openpyxl and checks what its reader relies on: the sheets in
order, each with one header row that stays in view with its dates and names, a filter over its rows,
no merged cell and no formula, one kind of value to a column, and pages set up for printing. It then
works the whole report out again from the field's own workbook, which has a sheet for each day and a
row for each well, and compares every header and figure of every sheet of the report. It shares no
code with either engine. A row that stands on a field's sheet twice counts once: the analyst left the
second one out."""

import datetime
import io
import math
import os
import sys

import openpyxl
from openpyxl.utils import get_column_letter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import emit, open_package  # noqa: E402

SHEETS = {
    "day": {"Summary": "A2", "Day": "C2", "Month to date": "B2", "Notes": "A2", "Report": "A2", "Log": "A2"},
    "month": {"Summary": "A2", "Month": "D2", "Days": "B2", "Daily values": "C2", "Notes": "A2", "Report": "A2",
              "Log": "A2"},
}
DAY = datetime.timedelta(days=1)


def plain(v):
    """A cell's value, a day as a date."""
    return v.date() if isinstance(v, datetime.datetime) and v.time() == datetime.time() else v


def kind(v):
    if isinstance(v, bool):
        return "boolean"
    if isinstance(v, (int, float)):
        return "number"
    return "date" if isinstance(v, (datetime.date, datetime.datetime)) else "text"


def layout_problems(book, period):
    """What a reader of the workbook relies on, sheet by sheet."""
    expected = SHEETS[period]
    if book.sheetnames != list(expected):
        return [f"the sheets are {book.sheetnames}"]
    problems = []
    for ws in book.worksheets:
        last = f"{get_column_letter(ws.max_column)}{ws.max_row}"
        if ws.freeze_panes != expected[ws.title]:
            problems.append(f"{ws.title} is frozen at {ws.freeze_panes}")
        if ws.auto_filter.ref != (None if ws.title == "Report" else f"A1:{last}"):
            problems.append(f"{ws.title} is filtered over {ws.auto_filter.ref}")
        if ws.merged_cells.ranges:
            problems.append(f"{ws.title} has merged cells")
        if ws.title != "Log" and (ws.print_title_rows != "$1:$1" or ws.page_setup.orientation != "landscape"
                                  or not ws.sheet_properties.pageSetUpPr.fitToPage):
            problems.append(f"{ws.title} is not set up for printing")
        for column in ws.iter_cols():
            if column[0].value in (None, ""):
                problems.append(f"{ws.title}!{column[0].coordinate} heads no column")
            if any(c.data_type == "f" for c in column):
                problems.append(f"{ws.title}: {column[0].value} holds a formula")
            kinds = {kind(c.value) for c in column[1:] if c.value is not None}
            if len(kinds) > 1:
                problems.append(f"{ws.title}: {column[0].value} holds {sorted(kinds)}")
    return problems


def field_rows(path):
    """The row of each well on each dated sheet of the field's workbook, by the names of its columns."""
    rows = {}
    for ws in openpyxl.load_workbook(path).worksheets:
        day = plain(ws["C2"].value)
        if not isinstance(day, datetime.date):
            continue
        top = next(r[0].row for r in ws.iter_rows(max_col=1) if r[0].value == "Well")
        names = [c.value for c in ws[top]]
        # The units stand in the row below the names, and a row of totals ends the table.
        for cells in ws.iter_rows(min_row=top + 2, values_only=True):
            if cells[0] in (None, "Total"):
                break
            row = dict(zip(names, cells))
            if rows.setdefault((day, row["Well"]), row) != row:
                raise ValueError(f"two rows of {row['Well']} on {day} differ")
    return rows


def total(values):
    some = [v for v in values if v is not None]
    return math.fsum(some) if some else None


def mean(values):
    some = [v for v in values if v is not None]
    return math.fsum(some) / len(some) if some else None


def less(a, b):
    return None if a is None or b is None else a - b


class Field:
    """The report's figures, worked out from the field's rows alone."""

    def __init__(self, rows, manifest):
        report = manifest["report"]
        columns = {c["id"]: c for c in manifest["dataset"]["columns"]}
        self.rows = rows
        self.values = [(columns[v["column"]]["name"], columns[v["column"]]["unit"], v["as"])
                       for v in report["settings"]["values"]]
        if any(basis == "last" or (unit or "").endswith("/d") for _, unit, basis in self.values):
            raise ValueError("this check knows neither rates nor last values")
        self.first, self.last = (datetime.date.fromisoformat(report[k]) for k in ("from", "to"))
        self.days = [self.first + DAY * k for k in range((self.last - self.first).days + 1)]
        self.wells = list(dict.fromkeys(well for day, well in rows if day <= self.last))

    def at(self, day, well, name):
        return self.rows.get((day, well), {}).get(name)

    def over(self, day, name, basis):
        return (total if basis == "total" else mean)([self.at(day, w, name) for w in self.wells])

    def has(self, day, well):
        """How many of the report's values a well has on a day."""
        return sum(self.at(day, well, name) is not None for name, _, _ in self.values)

    def missing(self, well):
        found = [self.has(d, well) for d in self.days]
        return [found.count(0), sum(len(self.values) - n for n in found if n)]

    def each_day(self):
        header = ["Date", *(f"{name} [{unit}]" for name, unit, _ in self.values)]
        rows = [[*header, "Reporting", "Not reporting", "Values missing"]]
        for d in self.days:
            found = [self.has(d, w) for w in self.wells]
            rows.append([d, *(self.over(d, name, basis) for name, _, basis in self.values),
                         len(found) - found.count(0), found.count(0),
                         sum(len(self.values) - n for n in found if n)])
        return rows

    def reporting(self, days, name):
        count = sum(any(self.at(d, w, name) is not None for d in days) for w in self.wells)
        return [count, len(self.wells) - count]

    def daily(self):
        before = self.last - DAY
        summary = [["Date", "Value", "Unit", "How it adds up", "Day", "Day before", "Change", "Month to date",
                    "Reporting", "Not reporting"]]
        each = [["Date", "Well"]]
        for name, unit, basis in self.values:
            on, was = self.over(self.last, name, basis), self.over(before, name, basis)
            every = [self.at(d, w, name) for d in self.days for w in self.wells]
            summary.append([self.last, name, unit, None, on, was, less(on, was),
                            (total if basis == "total" else mean)(every), *self.reporting([self.last], name)])
            each[0] += [f"{name} [{unit}]", f"{name}, change from the day before [{unit}]",
                        f"{name}, {'month to date' if basis == 'total' else 'mean of the month to date'} [{unit}]"]
        each[0] += ["Days missing, month to date", "Values missing, month to date", "Note"]
        for w in self.wells:
            row = [self.last, w]
            for name, _, basis in self.values:
                on = self.at(self.last, w, name)
                row += [on, less(on, self.at(before, w, name)),
                        (total if basis == "total" else mean)([self.at(d, w, name) for d in self.days])]
            each.append([*row, *self.missing(w), None])
        return {"Summary": summary, "Day": each, "Month to date": self.each_day()}

    def monthly(self):
        summary = [["From", "To", "Value", "Unit", "How it adds up", "Total", "Mean per day", "Last day", "Reporting",
                    "Not reporting"]]
        month = [["From", "To", "Well"]]
        daily = [["Date", "Well", *(f"{name} [{unit}]" for name, unit, _ in self.values), "Note"]]
        period = [self.first, self.last]
        for name, unit, basis in self.values:
            every = [self.at(d, w, name) for d in self.days for w in self.wells]
            # A total's mean per day is over the days that have any of it.
            some = sum(self.over(d, name, basis) is not None for d in self.days)
            figures = [total(every), total(every) / some] if basis == "total" else [None, mean(every)]
            summary.append([*period, name, unit, None, *figures, self.over(self.last, name, basis),
                            *self.reporting(self.days, name)])
            month[0] += [f"{name}, {what} [{unit}]" for what in ("total", "mean per day")[basis == "mean":]]
        month[0] += ["Days missing", "Values missing", "Days in part", "Days changed by hand"]
        for w in self.wells:
            row = [*period, w]
            for name, _, basis in self.values:
                own = [self.at(d, w, name) for d in self.days]
                row += [total(own), mean(own)] if basis == "total" else [mean(own)]
            month.append([*row, *self.missing(w), 0, 0])
            daily += [[d, w, *(self.at(d, w, name) for name, _, _ in self.values), None] for d in self.days]
        return {"Summary": summary, "Month": month, "Days": self.each_day(), "Daily values": daily}


def differences(ws, expected):
    """The cells of a sheet that differ from the rows worked out, and how many figures agree. How a
    value adds up and the notes are words, which the test reads."""
    rows = [[plain(v) for v in row] for row in ws.iter_rows(values_only=True)]
    if len(rows) != len(expected) or rows[0] != expected[0]:
        return [f"{ws.title} has {len(rows)} rows under {rows[0]}, not {len(expected)} under {expected[0]}"], 0
    words = {k for k, name in enumerate(rows[0]) if name in ("How it adds up", "Note")}
    problems, agree = [], 0
    for r, (got, want) in enumerate(zip(rows[1:], expected[1:]), start=2):
        for k, (a, b) in enumerate(zip(got, want)):
            if k in words:
                continue
            number = isinstance(a, (int, float)) and isinstance(b, (int, float))
            if math.isclose(a, b, rel_tol=1e-12, abs_tol=1e-9) if number else a == b:
                agree += b is not None
            else:
                problems.append(f"{ws.title}!{get_column_letter(k + 1)}{r} is {a!r}, not {b!r}")
    return problems, agree


def main(path, source):
    files, manifest = open_package(path)
    period = manifest["report"]["settings"]["period"]
    name = next(n for n in files if n.endswith(".xlsx"))
    book = openpyxl.load_workbook(io.BytesIO(files[name]))
    problems = layout_problems(book, period)
    figures = 0
    if not problems:
        field = Field(field_rows(source), manifest)
        for title, rows in (field.daily() if period == "day" else field.monthly()).items():
            wrong, agree = differences(book[title], rows)
            problems += wrong
            figures += agree
    emit(
        {
            "problems": problems,
            "figures": figures,
            "workbook": name,
            "title": book.properties.title,
            "creator": book.properties.creator,
            "notes": [["" if v is None else str(plain(v)) for v in row]
                      for row in book["Notes"].iter_rows(min_row=2, values_only=True)],
            "report": {str(k): str(v) for k, v in book["Report"].iter_rows(max_row=3, max_col=2, values_only=True)},
        }
    )


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
