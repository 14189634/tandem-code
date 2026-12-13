# Tandem Code · 共驾

[English](README.en.md) | [中文](README.md) | [Русский](README.ru.md) | [Français](README.fr.md) | **Deutsch** | [日本語](README.ja.md)

> Lesen · Nicht kaputt machen · Durchdenken — ein zweites Paar Augen in deinem Editor.

Hilft dir, **zu sehen, wo der Fehler liegt, was dieser Code tut und wie du die Änderung angehst**. Den Code schreibst du.

**Es ist ein Copilot, kein Autopilot**: es ändert keine Dateien von selbst, entscheidet nicht für dich und erscheint nicht unaufgefordert.

---

## Schnellstart

1. **Installieren** — `Ctrl+Shift+X` → `...` in der Erweiterungsansicht → *Aus VSIX installieren* → `tandem-code.vsix` wählen
2. **Konfigurieren** — `Ctrl+Shift+P` → `Tandem: 设置 API Key` *(API-Schlüssel setzen)*
3. **Prüfen** — `Ctrl+Shift+P` → `Tandem: 诊断（环境与延迟）` *(Diagnose)* — eine Zeile `HTTP 200` bedeutet, dass die Verbindung steht
4. **Selbsttest** — `Ctrl+Alt+T` — erwartet wird `11/11 通过` *(11 von 11 bestanden)*

**Vollständige Anleitung: [docs/manual.de.md](docs/manual.de.md)** — Installationsdetails, vier Arbeitsszenarien, bekannte Einschränkungen, Fehlersuche.

> **Zu den Befehlsnamen.** Die Befehlstitel sind auf Chinesisch; ihre deutsche Bedeutung steht in Klammern. Die Befehls-IDs sind stabile englische Zeichenketten (`tandem.rewriteSelection` usw.), falls du eigene Tastenkürzel vergeben möchtest.

---

## Die acht Tastenkürzel

| Tasten | Aktion | Voraussetzung | Dauer |
|---|---|---|---|
| `Ctrl+Alt+A` | Fehler auf Grundursachen zurückführen | Cursor im Editor | 0,1 s |
| `Ctrl+Alt+K` | Ein paar Optionen vorschlagen | **Text markiert** | ~28 s |
| `Ctrl+Alt+R` | Die Auswahl umschreiben | **Text markiert** | ~14 s |
| `Ctrl+Alt+E` | Die Auswahl erklären | **Text markiert** | ~5 s |
| `Ctrl+Alt+M` | Strukturkarte des Projekts | Cursor im Editor | ~10 s |
| `Ctrl+Alt+J` | Aus `@tandem`-Kommentar generieren | Cursor im Editor | ~15 s |
| `Ctrl+Alt+Enter` | Ausstehende Änderung anwenden | Cursor im Editor | sofort |
| `Ctrl+Alt+T` | Schreibpfad selbst testen | Cursor im Editor | ~15 s |

---

## Stand

| Meilenstein | Status |
|---|---|
| M1 Diagnose-Snapshot + Diff | ✅ Fertig |
| M2 Fehler-Attribution | ✅ Fertig (**0,1 s** im Warmbetrieb) |
| M3 Grundursachen-Panel | ✅ Fertig |
| M4 Optionsvorschläge | ✅ Fertig (**28 s / 3 Optionen**) |
| M5 Umschreib-Pfad | ✅ Fertig (Selbsttest **11/11**) |
| M6 Stapelkorrektur | ⚠️ Code fertig, standardmäßig aus |
| M7 Lokale Vervollständigung | ⬜ Nicht begonnen (Hardware-Grenze, siehe ⑥) |

Test-Assertions: **333** (7 Suiten + 11 für den Schreibpfad).

---

## Entwurfsprinzipien

- **Die ersten drei Schichten (Diagnose / Verstehen / Optionen) ändern keine einzige Zeile deines Codes** — bedenkenlos nutzbar
- **Der Schreibpfad hat genau eine Form**: Vorschau → deine Bestätigung → Anwenden, und `Ctrl+Z` funktioniert immer
- **Fragen und Ändern sind strikt getrennt**: Optionen vorschlagen berührt nichts; Umschreiben schlägt keine Optionen vor
- **Deine `@tandem`-Kommentare werden nie verändert** — geprüft durch byte-genauen Code-Vergleich, nicht durch Prompt-Formulierung
- **Anwenden speichert nicht automatisch** — dein Projekt, du entscheidest, wann es auf die Platte geht

---

## Bekannte Einschränkungen (Kurzfassung)

Vollständige Liste in [docs/manual.de.md](docs/manual.de.md) §6.

1. **Die Attribution sieht nur geöffnete Dateien** — der TypeScript-Server analysiert nicht geöffnete Dateien nicht
2. `Ctrl+Alt+K` / `R` / `E` erfordern **eine echte Auswahl**; der Cursor in einer Funktion reicht nicht
3. Die Anwenden-Benachrichtigung läuft ab — dafür gibt es `Ctrl+Alt+Enter`
4. Nach dem Anwenden ist die Datei **geändert, aber nicht gespeichert** — selbst `Ctrl+S` drücken
5. Die Befehlspalette zeigt manchmal nur 13 von 18 Befehlen — jede kritische Aktion hat ein Tastenkürzel
6. **Keine Echtzeit-Vervollständigung** — dieser Rechner hat 0,5 GB nutzbaren VRAM; ein lokales 7B-Modell passt nicht hinein

---

## Technische Hinweise

- Keine Laufzeitabhängigkeiten; eine einzige gebündelte Datei `out/extension.js` (~158 KB)
- Reine Logik von der VS-Code-API getrennt, daher mit schlichtem `node --no-warnings` testbar
- Handgeschriebener Streaming-LLM-Client (Node `fetch` + manuelles SSE-Parsing), kein SDK

Entwurfsdokument (chinesisch): [具体实施.md](具体实施.md).

---

## Mitmachen

Issues und Pull Requests sind willkommen — besonders:

- Reproduzierbare Fälle, in denen die Attribution Fehler übersieht
- Projekte, in denen die Befehlspalette Befehle verbirgt (Einschränkung ⑤)
- Rückmeldungen von Nicht-Chinesischsprachigen: die Befehlstitel sind derzeit nur auf Chinesisch

## Lizenz

[MIT](LICENSE)
