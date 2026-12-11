#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["img2pdf>=0.6.3,<0.7"]
# ///
"""
Extract books from Klett Lernen offline data.

Reads the Klett Lernen app container, copies the embedded ePaper PDF,
extracts page text from search.xml, and exports supplementary materials
(Kopiervorlagen, Lösungen, Tafelbilder).

Usage: klett [--output <dir>] [--book <book-id>]
             [--no-materials] [--markdown] [--force]
"""

import sys
import os
import re
import shutil
import subprocess
from pathlib import Path


# -- Path to Klett Lernen app data --
def find_klett_base() -> Path:
    home = Path.home()

    if sys.platform == "darwin":
        candidates = [
            home / "Library" / "Containers" / "de.klett.dua.schueler"
            / "Data" / "Library" / "Application Support" / "Klett" / "klett_lernen",
        ]
    elif sys.platform == "win32":
        local = Path(os.environ.get("LOCALAPPDATA", home / "AppData" / "Local"))
        appdata = Path(os.environ.get("APPDATA", home / "AppData" / "Roaming"))
        candidates = [
            local / "Klett" / "klett_lernen",
            appdata / "Klett" / "klett_lernen",
        ]
        # Existing Windows Store candidates.
        packages = local / "Packages"
        try:
            entries = list(packages.iterdir()) if packages.is_dir() else []
        except OSError as error:
            print(f"Speicherort nicht lesbar: {packages}: {error}", file=sys.stderr)
            entries = []
        for entry in entries:
            try:
                if not entry.is_dir() or "klett" not in entry.name.lower():
                    continue
            except OSError as error:
                print(f"Speicherort nicht lesbar: {entry}: {error}", file=sys.stderr)
                continue
            for sub in ("LocalState", "LocalCache"):
                p = entry / sub / "Klett" / "klett_lernen"
                try:
                    if p.exists():
                        candidates.insert(0, p)
                except OSError as error:
                    print(f"Speicherort nicht lesbar: {p}: {error}", file=sys.stderr)
    else:
        candidates = []

    recognized = []
    populated = []
    for p in candidates:
        try:
            books = find_duas(p)
            if any(has_book_files(book["path"]) for book in books):
                return p
            if books:
                recognized.append(p)
            if (p / "duas").is_dir() and any(d.is_dir() for d in (p / "duas").iterdir()):
                populated.append(p)
        except OSError as error:
            print(f"Speicherort nicht lesbar: {p}: {error}", file=sys.stderr)
    print("Geprüfte Speicherorte:\n" + "\n".join(f"  {p / 'duas'}" for p in candidates), file=sys.stderr)
    if recognized or populated:
        return (recognized or populated)[0]
    for p in candidates:
        try:
            if p.is_dir():
                return p
        except OSError as error:
            print(f"Speicherort nicht lesbar: {p}: {error}", file=sys.stderr)
    return candidates[0] if candidates else Path("klett_lernen")


# -- Decode hex-encoded JSON files (.dat) --
def read_hex_json(path: Path):
    import json
    hex_str = path.read_text("ascii").strip()
    raw = bytes.fromhex(hex_str)
    return json.loads(raw.decode("utf-8"))


# -- Find all user UUIDs --
def find_user_dirs(base: Path) -> list[Path]:
    dirs = []
    try:
        entries = list(base.iterdir())
    except OSError:
        return dirs
    for entry in entries:
        try:
            if entry.name == "duas" or not entry.is_dir():
                continue
            if any(f.name.startswith("userOfflineDua") for f in entry.iterdir()):
                dirs.append(entry)
        except OSError:
            continue
    return dirs


# -- Load product catalog --
def load_products(user_dir: Path) -> list:
    for name in ("userOfflineDua_new.dat", "userOfflineDua.dat"):
        p = user_dir / name
        try:
            if p.is_file():
                products = read_hex_json(p)
                if isinstance(products, list):
                    return [product for product in products if isinstance(product, dict)]
        except Exception:
            continue
    return []


# -- Find book content directories --
def find_duas(base: Path, report_skipped: bool = False) -> list[dict]:
    duas_dir = base / "duas"
    if not duas_dir.is_dir():
        return []

    results = []
    for entry in sorted(duas_dir.iterdir()):
        produkt_xml = entry / "produkt.xml"
        try:
            if not entry.is_dir():
                continue
            if not produkt_xml.is_file() and not find_epaper_dir(entry) and not (entry / "content" / "pages").is_dir():
                if report_skipped:
                    print(f"Nicht erkannt (keine unterstützten Dateien): {entry}", file=sys.stderr)
                continue
        except OSError as error:
            if report_skipped:
                print(f"Nicht lesbar: {entry}: {error}", file=sys.stderr)
            continue
        results.append({"id": entry.name, "path": entry, "produkt_xml": produkt_xml})
    return results


# -- Parse produkt.xml --
def parse_produkt_xml(xml_path: Path) -> dict:
    try:
        if not xml_path.is_file():
            return {}
        text = xml_path.read_text("utf-8", errors="replace")
    except OSError:
        return {}
    meta = {}
    for tag in ("title", "subtitle", "productnumber", "publisher", "project_id"):
        m = re.search(rf"<{tag}>([^<]*)</{tag}>", text)
        meta[tag] = m.group(1).strip() if m else ""
    return meta


def book_title(dua: dict, product_map: dict) -> str:
    title = product_map.get(dua["id"], {}).get("titel")
    if isinstance(title, str) and title.strip():
        return title
    meta = parse_produkt_xml(dua["produkt_xml"])
    return meta.get("subtitle") or meta.get("title") or dua["id"]


# -- Find ePaper directory --
def find_epaper_dir(dua_path: Path) -> Path | None:
    media_dir = dua_path / "content" / "media"
    if not media_dir.is_dir():
        return None
    for entry in media_dir.iterdir():
        if entry.is_dir() and (entry / "epaper.pdf").is_file():
            return entry
    return None


def has_book_files(book_path: Path) -> bool:
    try:
        if find_epaper_dir(book_path):
            return True
        pages_dir = book_path / "content" / "pages"
        return pages_dir.is_dir() and any(
            re.fullmatch(r"page_\d+", page.name, re.I) and (page / "Scale2.png").is_file()
            for page in pages_dir.iterdir()
        )
    except OSError:
        return False


def find_page_images(book_path: Path) -> list[Path]:
    pages_dir = book_path / "content" / "pages"
    if not pages_dir.is_dir():
        return []
    pages = []
    for entry in pages_dir.iterdir():
        match = re.fullmatch(r"page_(\d+)", entry.name, re.I)
        if match and entry.is_dir():
            image = entry / "Scale2.png"
            if not image.is_file():
                raise FileNotFoundError(f"Seitenbild fehlt: {image}")
            pages.append((int(match.group(1)), image))
    return [image for _, image in sorted(pages)]


def export_page_images(images: list[Path], output_path: Path):
    import img2pdf

    pdf = img2pdf.convert(
        *[str(image) for image in images],
        layout_fun=img2pdf.get_fixed_dpi_layout_fun((100, 100)),
    )
    output_path.write_bytes(pdf)


# -- Extract page texts from search.xml --
def extract_search_text(search_xml: Path) -> list[dict]:
    raw = search_xml.read_text("utf-8")
    pages = []
    for m in re.finditer(r'<page id="(\d+)">\s*<!\[CDATA\[\s*([\s\S]*?)\s*\]\]>\s*</page>', raw):
        pages.append({"id": int(m.group(1)), "text": m.group(2).strip()})
    pages.sort(key=lambda p: p["id"])
    return pages


# -- List supplementary materials --
def list_materials(dua_path: Path, epaper_dir_name: str) -> list[dict]:
    media_dir = dua_path / "content" / "media"
    if not media_dir.exists():
        return []

    skip = {"material_thumbs", epaper_dir_name}
    materials = []

    def walk(d: Path, category: str):
        if not d.exists():
            return
        for entry in sorted(d.iterdir()):
            if entry.is_dir():
                walk(entry, category)
            else:
                materials.append({"path": entry, "name": entry.name, "category": category})

    for sub in sorted(media_dir.iterdir()):
        if not sub.is_dir() or sub.name in skip:
            continue
        walk(sub, sub.name)

    return materials


# -- Convert docx to text --
def docx_to_text(docx_path: Path) -> str | None:
    try:
        if sys.platform == "darwin":
            result = subprocess.run(
                ["textutil", "-convert", "txt", "-encoding", "UTF-8", "-stdout", str(docx_path)],
                capture_output=True, timeout=10,
            )
        elif sys.platform == "win32":
            ps = """
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
$word = $null
$doc = $null
try {
    $word = New-Object -ComObject Word.Application
    $word.Visible = $false
    $doc = $word.Documents.Open($env:KLETT_DOCX_PATH)
    $doc.Content.Text
} finally {
    try {
        if ($null -ne $doc) { $doc.Close($false) }
    } finally {
        if ($null -ne $word) {
            $word.Quit()
            [System.Runtime.InteropServices.Marshal]::ReleaseComObject($word) | Out-Null
        }
    }
}
""".strip()
            result = subprocess.run(
                ["powershell", "-NoProfile", "-Command", ps],
                capture_output=True, timeout=30,
                env={**os.environ, "KLETT_DOCX_PATH": str(docx_path)},
            )
        else:
            return None
        if result.returncode == 0:
            return result.stdout.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")
    except Exception:
        pass
    return None


# -- Extract text from TBI XML --
def parse_tbi_xml(xml_path: Path) -> str | None:
    text = xml_path.read_text("utf-8")
    blocks = []
    for m in re.finditer(r"<!\[CDATA\[([\s\S]*?)\]\]>", text):
        html = m.group(1)
        plain = re.sub(r"<br\s*/?>", "\n", html, flags=re.I)
        plain = re.sub(r"</p>", "\n\n", plain, flags=re.I)
        plain = re.sub(r"<[^>]+>", "", plain)
        plain = plain.replace("&amp;", "&").replace("&lt;", "<")
        plain = plain.replace("&gt;", ">").replace("&quot;", '"')
        plain = re.sub(r"\n{3,}", "\n\n", plain).strip()
        if plain:
            blocks.append(plain)
    return "\n\n---\n\n".join(blocks) if blocks else None


# -- Main --
def main():
    args = sys.argv[1:]
    for option in ("--book", "--output"):
        if option in args:
            index = args.index(option) + 1
            if index >= len(args) or not args[index] or args[index].startswith("--"):
                print(f"Option {option} benötigt einen Wert.", file=sys.stderr)
                return 1
    force = "--force" in args
    markdown = "--markdown" in args
    no_materials = "--no-materials" in args
    book_filter = args[args.index("--book") + 1] if "--book" in args else None
    default_books = Path(__file__).resolve().parent / "books"
    output_dir = Path(args[args.index("--output") + 1]).resolve() if "--output" in args else default_books

    base = find_klett_base()

    if not base.exists():
        print(f"Klett Lernen Daten nicht gefunden unter: {base}", file=sys.stderr)
        print("Ist die Klett Lernen App installiert und ein Buch heruntergeladen?", file=sys.stderr)
        return 1

    output_dir.mkdir(parents=True, exist_ok=True)

    # Load product catalog
    user_dirs = find_user_dirs(base)
    product_map = {}
    for d in user_dirs:
        for p in load_products(d):
            product_id = p.get("id") or p.get("dienst_id")
            if isinstance(product_id, str):
                product_map[product_id] = p

    # Find all books
    duas = find_duas(base, report_skipped=True)
    if not duas:
        print(f"Keine unterstützten Buchdateien gefunden unter: {base / 'duas'}", file=sys.stderr)
        print("Erwartet unter duas/<ID>/: content/media/*/epaper.pdf oder content/pages/page_*/Scale2.png. produkt.xml enthält nur Metadaten.", file=sys.stderr)
        return 1
    if book_filter:
        duas = [dua for dua in duas if dua["id"] == book_filter]
        if not duas:
            print(f"Buch {book_filter} nicht erkannt unter: {base / 'duas'}", file=sys.stderr)
            return 1

    print(f"Klett-Daten: {base}")
    print("Gefundene Bücher:")
    for dua in duas:
        title = book_title(dua, product_map)
        print(f"  {title} ({dua['id']})")

    had_errors = False
    for dua in duas:
        try:
            title = book_title(dua, product_map)

            print(f"\n{title}:")

            base_name = re.sub(r'[/\\:*?"<>|]', "-", title)
            dir_name = f"{base_name} ({dua['id']})"
            book_dir = output_dir / dir_name

            ext = "md" if markdown else "txt"
            epaper_dir = find_epaper_dir(dua["path"])
            page_images = find_page_images(dua["path"]) if not epaper_dir else []
            completed_path = book_dir / f"{base_name}.{'pdf' if page_images else ext}"
            if not force and completed_path.exists():
                print("  Bereits vorhanden, überspringe. (--force zum Überschreiben)")
                continue

            book_dir.mkdir(parents=True, exist_ok=True)

            if epaper_dir:
                # Copy PDF
                src_pdf = epaper_dir / "epaper.pdf"
                dest_pdf = book_dir / f"{base_name}.pdf"
                shutil.copy2(src_pdf, dest_pdf)
                size_mb = src_pdf.stat().st_size / 1024 / 1024
                print(f"  PDF kopiert: {size_mb:.1f} MB -> {dest_pdf}")

                # Extract text from search.xml
                search_xml = epaper_dir / "content" / "search.xml"
                if search_xml.exists():
                    pages = extract_search_text(search_xml)
                    non_empty = [p for p in pages if p["text"]]
                    print(f"  Text extrahiert: {len(non_empty)}/{len(pages)} Seiten")

                    out_path = book_dir / f"{base_name}.{ext}"
                    if markdown:
                        content = f"# {title}\n\n"
                        for p in pages:
                            if not p["text"]:
                                continue
                            content += f"## Seite {p['id']}\n\n{p['text']}\n\n"
                    else:
                        content = ""
                        for p in pages:
                            content += f"--- Seite {p['id']} ---\n{p['text']}\n\n"

                    out_path.write_text(content, encoding="utf-8")
                    print(f"  -> {out_path}")
                else:
                    print("  Kein search.xml gefunden — kein Volltext verfügbar.")
            elif page_images:
                dest_pdf = book_dir / f"{base_name}.pdf"
                export_page_images(page_images, dest_pdf)
                print(f"  PDF aus {len(page_images)} Seitenbildern erstellt: {dest_pdf}")
                print("  Kein Volltext verfügbar; das Bilder-PDF enthält keine Textebene.")
            else:
                had_errors = True
                print(f"  Weder ePaper-PDF noch Seitenbilder gefunden unter: {dua['path']}", file=sys.stderr)

            # Export materials
            if not no_materials:
                epaper_name = epaper_dir.name if epaper_dir else ""
                materials = list_materials(dua["path"], epaper_name)

                text_materials = [m for m in materials
                                 if m["name"].endswith((".docx", ".xml", ".pdf"))]

                if text_materials:
                    print(f"  Materialien exportieren ({len(text_materials)} Dateien)...")
                    mat_dir = book_dir / "Zusatzmaterial"
                    mat_dir.mkdir(parents=True, exist_ok=True)

                    copied = 0
                    converted = 0

                    by_category: dict[str, list] = {}
                    for m in text_materials:
                        by_category.setdefault(m["category"], []).append(m)

                    for cat, items in sorted(by_category.items()):
                        cat_dir = mat_dir / cat
                        cat_dir.mkdir(parents=True, exist_ok=True)

                        for m in items:
                            dest = cat_dir / m["name"]
                            shutil.copy2(m["path"], dest)
                            copied += 1

                            if m["name"].endswith(".docx"):
                                text = docx_to_text(m["path"])
                                if text:
                                    (cat_dir / m["name"].replace(".docx", ".md")).write_text(text, encoding="utf-8")
                                    converted += 1
                                elif text is None:
                                    print(f"  DOCX-Konvertierung fehlgeschlagen: {m['name']}. Originaldatei wurde kopiert.", file=sys.stderr)

                            if m["name"].endswith(".xml"):
                                text = parse_tbi_xml(m["path"])
                                if text:
                                    (cat_dir / m["name"].replace(".xml", ".md")).write_text(text, encoding="utf-8")
                                    converted += 1

                    print(f"  -> {copied} Dateien kopiert, {converted} nach Markdown konvertiert")

                    # Material index
                    md = f"# Zusatzmaterial — {title}\n\n"
                    md += f"Insgesamt {len(text_materials)} Dateien.\n\n"
                    for cat, items in sorted(by_category.items()):
                        md += f"## {cat} ({len(items)})\n\n"
                        for m in items:
                            md += f"- {m['name']}\n"
                        md += "\n"
                    (book_dir / "Zusatzmaterial.md").write_text(md, encoding="utf-8")
                else:
                    print("  Kein Zusatzmaterial gefunden.")
        except Exception as error:
            had_errors = True
            print(f"Fehler: {dua['id']}: {error}", file=sys.stderr)

    print("\nMit Fehlern abgeschlossen." if had_errors else "\nFertig.")
    return 1 if had_errors else 0


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="backslashreplace")
    exit_code = 0
    try:
        exit_code = main()
    except Exception as e:
        print(f"\nFehler: {e}", file=sys.stderr, flush=True)
        exit_code = 1
    if getattr(sys, "frozen", False):
        input("\nDrücke Enter zum Beenden...")
    sys.exit(exit_code)
