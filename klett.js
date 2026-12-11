#!/usr/bin/env node
/**
 * Extract books from Klett Lernen offline data.
 *
 * Reads the Klett Lernen app container, copies the embedded ePaper PDF,
 * extracts page text from search.xml, and exports supplementary materials
 * (Kopiervorlagen, Lösungen, Tafelbilder).
 *
 * Usage: node klett.js [--output <dir>] [--book <book-id>]
 *                       [--no-materials] [--force]
 */

import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, copyFileSync, statSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";

// -- Path to Klett Lernen app data --
function findKlettBase() {
  const candidates = process.platform === "darwin"
    ? [
        join(homedir(), "Library", "Containers", "de.klett.dua.schueler",
          "Data", "Library", "Application Support", "Klett", "klett_lernen"),
      ]
    : process.platform === "win32"
      ? [
          // Desktop-Installer
          join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
            "Klett", "klett_lernen"),
          // Alternative: direkt im AppData
          join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"),
            "Klett", "klett_lernen"),
        ]
      : []; // Linux: unbekannt

  // Existing Windows Store candidates.
  if (process.platform === "win32") {
    const packagesDir = join(
      process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Packages");
    let entries = [];
    try {
      if (existsSync(packagesDir) && statSync(packagesDir).isDirectory()) {
        entries = readdirSync(packagesDir, { withFileTypes: true });
      }
    } catch (error) {
      console.error(`Speicherort nicht lesbar: ${packagesDir}: ${error.message}`);
    }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.toLowerCase().includes("klett")) {
        const localState = join(packagesDir, entry.name, "LocalState", "Klett", "klett_lernen");
        if (existsSync(localState)) candidates.unshift(localState);
        const localCache = join(packagesDir, entry.name, "LocalCache", "Klett", "klett_lernen");
        if (existsSync(localCache)) candidates.unshift(localCache);
      }
    }
  }

  const recognized = [];
  const populated = [];
  for (const p of candidates) {
    try {
      const books = findDuas(p);
      if (books.some((book) => hasBookFiles(book.path))) return p;
      if (books.length) recognized.push(p);
      const duasDir = join(p, "duas");
      if (existsSync(duasDir) && statSync(duasDir).isDirectory() &&
          readdirSync(duasDir, { withFileTypes: true }).some((entry) => entry.isDirectory())) {
        populated.push(p);
      }
    } catch (error) {
      console.error(`Speicherort nicht lesbar: ${p}: ${error.message}`);
    }
  }
  console.error("Geprüfte Speicherorte:\n" + candidates.map((p) => `  ${join(p, "duas")}`).join("\n"));
  if (recognized.length || populated.length) return (recognized[0] || populated[0]);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return candidates[0]; // Return first candidate for error message
}

// -- Decode hex-encoded JSON files (.dat) --
function readHexJson(filePath) {
  const hex = readFileSync(filePath, "ascii").trim();
  const buf = Buffer.from(hex, "hex");
  return JSON.parse(buf.toString("utf8"));
}

// -- Find all user UUIDs (subdirectories with .dat files) --
function findUserDirs(base) {
  const dirs = [];
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch { return dirs; }
  for (const entry of entries) {
    if (entry.name === "duas" || !entry.isDirectory()) continue;
    const full = join(base, entry.name);
    try {
      const hasUserDat = readdirSync(full).some((f) => f.startsWith("userOfflineDua"));
      if (hasUserDat) dirs.push(full);
    } catch { /* Optional catalog directory is unreadable. */ }
  }
  return dirs;
}

// -- Load product catalog from userOfflineDua_new.dat --
function loadProducts(userDir) {
  for (const name of ["userOfflineDua_new.dat", "userOfflineDua.dat"]) {
    const p = join(userDir, name);
    if (existsSync(p)) {
      try {
        const products = readHexJson(p);
        if (Array.isArray(products)) {
          return products.filter((product) => product && typeof product === "object" && !Array.isArray(product));
        }
      } catch { /* try next */ }
    }
  }
  return [];
}

// -- Find book content directories --
function findDuas(base, reportSkipped = false) {
  const duasDir = join(base, "duas");
  if (!existsSync(duasDir) || !statSync(duasDir).isDirectory()) return [];

  const results = [];
  for (const entry of readdirSync(duasDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const duaPath = join(duasDir, entry.name);
    const produktXml = join(duaPath, "produkt.xml");
    const pagesDir = join(duaPath, "content", "pages");
    try {
      if (!(existsSync(produktXml) && statSync(produktXml).isFile()) && !findEpaperDir(duaPath) &&
          !(existsSync(pagesDir) && statSync(pagesDir).isDirectory())) {
        if (reportSkipped) console.error(`Nicht erkannt (keine unterstützten Dateien): ${duaPath}`);
        continue;
      }
    } catch (error) {
      if (reportSkipped) console.error(`Nicht lesbar: ${duaPath}: ${error.message}`);
      continue;
    }
    results.push({ id: entry.name, path: duaPath, produktXml });
  }
  return results;
}

// -- Parse produkt.xml for metadata --
function parseProduktXml(xmlPath) {
  let text;
  try {
    if (!existsSync(xmlPath) || !statSync(xmlPath).isFile()) return {};
    text = readFileSync(xmlPath, "utf8");
  } catch { return {}; }
  const get = (tag) => {
    const m = text.match(new RegExp(`<${tag}>([^<]*)</${tag}>`));
    return m ? m[1].trim() : "";
  };
  return {
    title: get("title"),
    subtitle: get("subtitle"),
    productNumber: get("productnumber"),
    publisher: get("publisher"),
    projectId: get("project_id"),
  };
}

function bookTitle(dua, productMap) {
  const title = productMap[dua.id]?.titel;
  if (typeof title === "string" && title.trim()) return title;
  const meta = parseProduktXml(dua.produktXml);
  return meta.subtitle || meta.title || dua.id;
}

// -- Find the ePaper directory inside a DUA (contains epaper.pdf + search.xml) --
function findEpaperDir(duaPath) {
  const mediaDir = join(duaPath, "content", "media");
  if (!existsSync(mediaDir) || !statSync(mediaDir).isDirectory()) return null;

  for (const entry of readdirSync(mediaDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(mediaDir, entry.name);
    const pdfPath = join(candidate, "epaper.pdf");
    if (existsSync(pdfPath) && statSync(pdfPath).isFile()) return candidate;
  }
  return null;
}

function hasBookFiles(bookPath) {
  try {
    if (findEpaperDir(bookPath)) return true;
    const pagesDir = join(bookPath, "content", "pages");
    return existsSync(pagesDir) && statSync(pagesDir).isDirectory() &&
      readdirSync(pagesDir, { withFileTypes: true }).some((page) => {
        const imagePath = join(pagesDir, page.name, "Scale2.png");
        return page.isDirectory() && /^page_\d+$/i.test(page.name) &&
          existsSync(imagePath) && statSync(imagePath).isFile();
      });
  } catch { return false; }
}

function findPageImages(bookPath) {
  const pagesDir = join(bookPath, "content", "pages");
  if (!existsSync(pagesDir)) return [];
  const pages = [];
  for (const entry of readdirSync(pagesDir, { withFileTypes: true })) {
    const match = /^page_(\d+)$/i.exec(entry.name);
    if (!match || !entry.isDirectory()) continue;
    const imagePath = join(pagesDir, entry.name, "Scale2.png");
    if (!existsSync(imagePath) || !statSync(imagePath).isFile()) {
      throw new Error(`Seitenbild fehlt: ${imagePath}`);
    }
    pages.push({ number: Number(match[1]), path: imagePath });
  }
  return pages.sort((a, b) => a.number - b.number).map((page) => page.path);
}

async function exportPageImages(images, outputPath) {
  const { PDFDocument } = await import("pdf-lib");
  const pdf = await PDFDocument.create();
  for (const imagePath of images) {
    const image = await pdf.embedPng(readFileSync(imagePath));
    const width = image.width * 72 / 100;
    const height = image.height * 72 / 100;
    const page = pdf.addPage([width, height]);
    page.drawImage(image, { x: 0, y: 0, width, height });
  }
  writeFileSync(outputPath, await pdf.save());
}

// -- Extract page texts from search.xml --
function extractSearchText(searchXmlPath) {
  const raw = readFileSync(searchXmlPath, "utf8");
  const pages = [];
  const re = /<page id="(\d+)">\s*<!\[CDATA\[\s*([\s\S]*?)\s*\]\]>\s*<\/page>/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    pages.push({ id: parseInt(m[1]), text: m[2].trim() });
  }
  pages.sort((a, b) => a.id - b.id);
  return pages;
}

// -- List supplementary materials (skip the epaper directory) --
function listMaterials(duaPath, epaperDirName) {
  const mediaDir = join(duaPath, "content", "media");
  if (!existsSync(mediaDir)) return [];

  const materials = [];
  const skipDirs = new Set(["material_thumbs", epaperDirName]);

  function walk(dir, category) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), category);
      } else {
        materials.push({
          path: join(dir, entry.name),
          name: entry.name,
          category,
        });
      }
    }
  }

  for (const sub of readdirSync(mediaDir, { withFileTypes: true })) {
    if (!sub.isDirectory() || skipDirs.has(sub.name)) continue;
    walk(join(mediaDir, sub.name), sub.name);
  }

  return materials;
}

// -- Convert docx to text (macOS: textutil, Windows: PowerShell) --
function docxToText(docxPath) {
  try {
    if (process.platform === "darwin") {
      return execFileSync("textutil", ["-convert", "txt", "-encoding", "UTF-8", "-stdout", docxPath], {
        encoding: "utf8",
        timeout: 10000,
      });
    }
    if (process.platform === "win32") {
      // Use PowerShell + Word COM object
      const ps = `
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
      `.trim();
      return execFileSync("powershell", ["-NoProfile", "-Command", ps], {
        encoding: "utf8",
        timeout: 30000,
        env: { ...process.env, KLETT_DOCX_PATH: docxPath },
      }).replace(/\r\n?/g, "\n");
    }
  } catch { /* conversion failed */ }
  return null;
}

// -- Extract text from TBI XML --
function parseTbiXml(xmlPath) {
  const text = readFileSync(xmlPath, "utf8");
  const cdataBlocks = [];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    cdataBlocks.push(m[1]);
  }
  if (cdataBlocks.length === 0) return null;

  return cdataBlocks
    .map((html) =>
      html
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/p>/gi, "\n\n")
        .replace(/<[^>]+>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/\n{3,}/g, "\n\n")
        .trim()
    )
    .filter(Boolean)
    .join("\n\n---\n\n");
}

// -- Main --
async function main() {
  const args = process.argv.slice(2);
  for (const option of ["--book", "--output"]) {
    if (args.includes(option)) {
      const value = args[args.indexOf(option) + 1];
      if (!value || value.startsWith("--")) {
        console.error(`Option ${option} benötigt einen Wert.`);
        process.exitCode = 1;
        return;
      }
    }
  }
  const KLETT_BASE = findKlettBase();
  const force = args.includes("--force");
  const markdown = args.includes("--markdown");
  const noMaterials = args.includes("--no-materials");
  const bookFilter = args.includes("--book")
    ? args[args.indexOf("--book") + 1]
    : null;
  const outputDir = args.includes("--output")
    ? resolve(args[args.indexOf("--output") + 1])
    : join(process.cwd(), "books");

  if (!existsSync(KLETT_BASE)) {
    console.error("Klett Lernen Daten nicht gefunden unter:", KLETT_BASE);
    console.error("Ist die Klett Lernen App installiert und ein Buch heruntergeladen?");
    process.exit(1);
  }

  mkdirSync(outputDir, { recursive: true });

  // Load product catalog for book titles
  const userDirs = findUserDirs(KLETT_BASE);
  let productCatalog = [];
  for (const dir of userDirs) {
    productCatalog.push(...loadProducts(dir));
  }

  const productMap = Object.create(null);
  for (const p of productCatalog) {
    const productId = p.id || p.dienst_id;
    if (typeof productId === "string") productMap[productId] = p;
  }

  // Find all books
  let duas = findDuas(KLETT_BASE, true);
  if (duas.length === 0) {
    console.error("Keine unterstützten Buchdateien gefunden unter:", join(KLETT_BASE, "duas"));
    console.error("Erwartet unter duas/<ID>/: content/media/*/epaper.pdf oder content/pages/page_*/Scale2.png. produkt.xml enthält nur Metadaten.");
    process.exit(1);
  }
  if (bookFilter) {
    duas = duas.filter((dua) => dua.id === bookFilter);
    if (!duas.length) {
      console.error(`Buch ${bookFilter} nicht erkannt unter: ${join(KLETT_BASE, "duas")}`);
      process.exit(1);
    }
  }

  console.log(`Klett-Daten: ${KLETT_BASE}`);
  console.log("Gefundene Bücher:");
  for (const dua of duas) {
    const title = bookTitle(dua, productMap);
    console.log(`  ${title} (${dua.id})`);
  }

  let hadErrors = false;
  for (const dua of duas) {
    try {
      const title = bookTitle(dua, productMap);

      console.log(`\n${title}:`);

      // Output directory for this book
      const baseName = title.replace(/[\/\\:*?"<>|]/g, "-");
      const dirName = `${baseName} (${dua.id})`;
      const bookDir = join(outputDir, dirName);

      const epaperDir = findEpaperDir(dua.path);
      const pageImages = epaperDir ? [] : findPageImages(dua.path);
      const completedPath = join(bookDir, `${baseName}.${pageImages.length ? "pdf" : markdown ? "md" : "txt"}`);
      if (!force && existsSync(completedPath)) {
        console.log("  Bereits vorhanden, überspringe. (--force zum Überschreiben)");
        continue;
      }

      mkdirSync(bookDir, { recursive: true });

      // Copy ePaper PDF
      if (epaperDir) {
        const srcPdf = join(epaperDir, "epaper.pdf");
        const destPdf = join(bookDir, `${baseName}.pdf`);
        copyFileSync(srcPdf, destPdf);
        const sizeMB = (readFileSync(srcPdf).length / 1024 / 1024).toFixed(1);
        console.log(`  PDF kopiert: ${sizeMB} MB -> ${destPdf}`);

        // Extract text from search.xml
        const searchXml = join(epaperDir, "content", "search.xml");
        if (existsSync(searchXml)) {
          const pages = extractSearchText(searchXml);
          const nonEmpty = pages.filter((p) => p.text);
          console.log(`  Text extrahiert: ${nonEmpty.length}/${pages.length} Seiten`);

          const ext = markdown ? "md" : "txt";
          const outPath = join(bookDir, `${baseName}.${ext}`);
          let content = "";

          if (markdown) {
            content = `# ${title}\n\n`;
            for (const p of pages) {
              if (!p.text) continue;
              content += `## Seite ${p.id}\n\n${p.text}\n\n`;
            }
          } else {
            for (const p of pages) {
              content += `--- Seite ${p.id} ---\n${p.text}\n\n`;
            }
          }

          writeFileSync(outPath, content, "utf8");
          console.log(`  -> ${outPath}`);
        } else {
          console.log("  Kein search.xml gefunden — kein Volltext verfügbar.");
        }
      } else if (pageImages.length) {
        const destPdf = join(bookDir, `${baseName}.pdf`);
        await exportPageImages(pageImages, destPdf);
        console.log(`  PDF aus ${pageImages.length} Seitenbildern erstellt: ${destPdf}`);
        console.log("  Kein Volltext verfügbar; das Bilder-PDF enthält keine Textebene.");
      } else {
        hadErrors = true;
        console.error(`  Weder ePaper-PDF noch Seitenbilder gefunden unter: ${dua.path}`);
      }

      // Export materials
      if (!noMaterials) {
        const epaperDirName = epaperDir ? basename(epaperDir) : "";
        const materials = listMaterials(dua.path, epaperDirName);

        // Filter out thumbnails, videos, and other non-text assets
        const textMaterials = materials.filter((m) =>
          m.name.endsWith(".docx") || m.name.endsWith(".xml") || m.name.endsWith(".pdf")
        );

        if (textMaterials.length > 0) {
          console.log(`  Materialien exportieren (${textMaterials.length} Dateien)...`);
          const matDir = join(bookDir, "Zusatzmaterial");
          mkdirSync(matDir, { recursive: true });

          let copied = 0;
          let converted = 0;

          const byCategory = {};
          for (const m of textMaterials) {
            (byCategory[m.category] ??= []).push(m);
          }

          for (const [cat, items] of Object.entries(byCategory)) {
            const catDir = join(matDir, cat);
            mkdirSync(catDir, { recursive: true });

            for (const m of items) {
              const dest = join(catDir, m.name);
              copyFileSync(m.path, dest);
              copied++;

              if (m.name.endsWith(".docx")) {
                const text = docxToText(m.path);
                if (text) {
                  writeFileSync(join(catDir, m.name.replace(/\.docx$/, ".md")), text, "utf8");
                  converted++;
                } else if (text === null) {
                  console.error(`  DOCX-Konvertierung fehlgeschlagen: ${m.name}. Originaldatei wurde kopiert.`);
                }
              }

              if (m.name.endsWith(".xml")) {
                const text = parseTbiXml(m.path);
                if (text) {
                  writeFileSync(join(catDir, m.name.replace(/\.xml$/, ".md")), text, "utf8");
                  converted++;
                }
              }
            }
          }

          console.log(`  -> ${copied} Dateien kopiert, ${converted} nach Markdown konvertiert`);

          // Material index
          let md = `# Zusatzmaterial — ${title}\n\n`;
          md += `Insgesamt ${textMaterials.length} Dateien.\n\n`;
          for (const [cat, items] of Object.entries(byCategory).sort()) {
            md += `## ${cat} (${items.length})\n\n`;
            for (const m of items) md += `- ${m.name}\n`;
            md += "\n";
          }
          writeFileSync(join(bookDir, "Zusatzmaterial.md"), md, "utf8");
        } else {
          console.log("  Kein Zusatzmaterial gefunden.");
        }
      }
    } catch (error) {
      hadErrors = true;
      console.error(`Fehler: ${dua.id}: ${error.message}`);
    }
  }

  console.log(hadErrors ? "\nMit Fehlern abgeschlossen." : "\nFertig.");
  if (hadErrors) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`Fehler: ${error.message}`);
  process.exitCode = 1;
});
