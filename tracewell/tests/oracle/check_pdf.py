"""PDF report oracle: python3 -I check_pdf.py <package.zip>. Reads report.pdf with pypdf and with
poppler's pdftotext and pdfinfo, independently of the product's reader, and reports what they
find: the page count, the document title and author, the PDF version, and the columns whose
SHA-256 digest both readers find in the text, in the manifest's order."""

import io
import os
import re
import subprocess
import sys
import tempfile

from pypdf import PdfReader

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import emit, open_package  # noqa: E402

HEX64 = re.compile(r"\b[0-9a-f]{64}\b")


def poppler(pdf_bytes):
    """pdftotext's text and pdfinfo's fields of the file."""
    with tempfile.TemporaryDirectory() as folder:
        path = os.path.join(folder, "report.pdf")
        with open(path, "wb") as f:
            f.write(pdf_bytes)
        text = subprocess.run(
            ["pdftotext", "-raw", "-enc", "UTF-8", path, "-"], capture_output=True, check=True
        ).stdout.decode("utf-8")
        info = subprocess.run(["pdfinfo", "-enc", "UTF-8", path], capture_output=True, check=True)
        fields = {}
        for line in info.stdout.decode("utf-8").splitlines():
            key, _, value = line.partition(":")
            fields[key.strip()] = value.strip()
    return text, fields


def main(path):
    files, manifest = open_package(path)
    data = files["report.pdf"]
    reader = PdfReader(io.BytesIO(data), strict=True)
    pypdf_text = "\n".join(page.extract_text() for page in reader.pages)
    poppler_text, info = poppler(data)
    found_pypdf = set(HEX64.findall(pypdf_text))
    found_poppler = set(HEX64.findall(poppler_text))
    columns = [
        {"header": c["header"], "sha256": c["sha256"]}
        for c in manifest["dataset"]["columns"]
        if c["sha256"] in found_pypdf and c["sha256"] in found_poppler
    ]
    name = manifest["dataset"]["name"]
    emit(
        {
            "pages": len(reader.pages),
            "poppler_pages": int(info.get("Pages", "0")),
            "version": info.get("PDF version"),
            "page_size": info.get("Page size"),
            "title": reader.metadata.title,
            "poppler_title": info.get("Title"),
            "author": reader.metadata.author,
            "names_dataset": f"Data report: {name}" in poppler_text,
            "data_digest": manifest["dataset"]["viewDigest"] in found_poppler,
            "columns": columns,
        }
    )


if __name__ == "__main__":
    main(sys.argv[1])
