# Tandem Code · Benutzerhandbuch

[English](manual.en.md) | [中文](manual.zh.md) | [Русский](manual.ru.md) | [Français](manual.fr.md) | **Deutsch** | [日本語](manual.ja.md)

> Version 0.0.1 · 2026-12-13

---

## 0. Was das ist

**In einem Satz: es ist ein Copilot, kein Autopilot.**

Es fügt keinen Code ein, während du tippst, läuft nicht los und ändert zehn Dateien, und entscheidet nicht über deine Architektur.

Es tut drei Dinge:

1. **Macht sichtbar** — nach einer Änderung meldet es „3 neue Fehler, 5 weg"
2. **Lokalisiert das Problem** — 12 Fehler sind meist eine Grundursache, die 12-mal nachhallt
3. **Bietet Optionen** — vor einer Codeänderung gibt es 3 Ansätze mit ihren Kosten, und du wählst

Es tut drei Dinge nicht:

- ❌ Dateien von selbst ändern (außer der einen Änderung, die du ausdrücklich anwendest)
- ❌ Entscheiden „soll das geändert werden"
- ❌ Erscheinen, wenn du nicht gefragt hast

**Kernprinzip**: Jede Operation, die Code berührt, zeigt eine Vorschau und wartet auf deine Bestätigung. `Ctrl+Z` funktioniert immer.

---

## 1. Installation

### Variante A: VSIX installieren (für den Alltag)

**Voraussetzung**: VS Code 1.146 oder neuer.

**Schritt 1 — Paket besorgen.** Zwei Wege:

*Selbst bauen* (empfohlen, immer der neueste Code):

```bash
git clone https://github.com/14189634/tandem-code.git
cd tandem-code
node esbuild.mjs
npx @vscode/vsce package --no-dependencies -o tandem-code.vsix
```

Das erzeugt `tandem-code.vsix` (~57 KB) im aktuellen Verzeichnis.

*Oder* `tandem-code.vsix` von der [Releases](https://github.com/14189634/tandem-code/releases)-Seite herunterladen.

**Schritt 2 — installieren:**

1. `Ctrl+Shift+X` öffnet die Erweiterungsansicht
2. Oben rechts auf `...` (Weitere Aktionen) klicken
3. **Aus VSIX installieren...** wählen
4. Die `.vsix`-Datei auswählen, ein paar Sekunden warten
5. Bei „Abgeschlossen" auf **Neu laden** klicken

**Prüfen**: `Ctrl+Shift+P` → `Tandem` tippen → eine Liste von `Tandem: …`-Befehlen erscheint. Der Fehlerzähler (etwa `⊗ 12`) erscheint rechts in der Statusleiste.

> Warnt VS Code über einen nicht verifizierten Herausgeber, wähle **Trotzdem installieren**. Das Paket ist nicht signiert — du hast es lokal gebaut.

### Variante B: Entwicklungsmodus (um die Erweiterung selbst zu ändern)

1. Den Ordner `编程助手` in VS Code öffnen (**diesen Ordner selbst**, nicht den übergeordneten)
2. `F5` drücken
3. Ein zweites VS Code-Fenster erscheint, betitelt `[Extension Development Host]`
4. Dieses Fenster führt den neuesten Code aus. Nach Änderungen:
   - `Ctrl+R` im Host-Fenster zum Neuladen
   - `Ctrl+Shift+B` zum Neubauen

> **Stolperfalle**: nicht über `code --extensionDevelopmentPath=... <Ordner>` aus einem Terminal starten. VS Code 1.150 ignoriert das zweite Argument und du bekommst ein leeres Fenster. Nutze `F5` oder öffne den Ordner über die Oberfläche.

### Deinstallieren

`Ctrl+Shift+X` → `Tandem` suchen → Deinstallieren. Einstellungen und API-Schlüssel werden mit entfernt.

---

## 2. Erste Einrichtung

### 2.1 API-Schlüssel setzen (erforderlich)

Die Erweiterung bringt kein Modell mit; sie spricht jeden OpenAI-kompatiblen Endpunkt an.

1. `Ctrl+Shift+P` → `Tandem: 设置 API Key` *(API-Schlüssel setzen)* → Enter
2. Schlüssel einfügen
3. Enter

**Wo der Schlüssel liegt**: im VS Code SecretStorage (Betriebssystem-Verschlüsselung). Er landet nie in `settings.json` und nie in git.

**Standard-Endpunkt**: `https://opencode.ai/zen/go/v1`, Standardmodell `deepseek-v4.1-flash`. Für einen anderen `tandem.provider.baseUrl` ändern.

### 2.2 Diagnose laufen lassen, um die Verbindung zu prüfen

1. `Ctrl+Shift+P` → `Tandem: 诊断（环境与延迟）` *(Diagnose)*
2. Das Panel **Ausgabe** ansehen (`Ctrl+Shift+U`, dann `Tandem Code` wählen)

Du solltest etwa sehen:

```
=== 环境 ===
VS Code 1.150.0 · Node 24.22.3
=== 设置 ===
baseUrl: https://opencode.ai/zen/go/v1
fastModel: deepseek-v4.1-flash
...
=== 一次真实请求 ===
HTTP 200 · 首正文 2175 ms · 返回「就绪」
=== 推理参数探测 ===
reasoning_effort=high   → HTTP 200 · 推理 0 字    ← Falle, nicht verwenden
thinking_budget=2048    → HTTP 200 · 推理 73 字   ← das hier verwenden
enable_thinking=true    → HTTP 200 · 推理 80 字
```

**Solange die Zeile „eine echte Anfrage" HTTP 200 zeigt, steht die Verbindung.**

### 2.3 Selbsttest laufen lassen (dringend empfohlen)

`Ctrl+Alt+T` (oder Befehlspalette: `Tandem: 自检写通道`).

Er simuliert vollständig im Speicher „anwenden → rückgängig → diverse Ablehnungen". Deine Dateien auf der Platte werden nie berührt.

Erwartet wird:

```
══════ 11/11 通过 ══════
```

**Wenn etwas FAILt**, nutze die Umschreib-Funktionen noch nicht — schicke den Inhalt des Ausgabe-Panels an den Maintainer.

---

## 3. Vier Arbeitsszenarien

### Szenario 1: „Ich habe gerade etwas geändert — habe ich es kaputtgemacht?"

**Schau auf die Statusleiste.** Der Zähler `⊗ 12` rechts.

- Zahl **steigt** → du hast neue Fehler eingeführt
- Zahl **sinkt** → du kommst voran
- Zahl **unverändert** → deine Änderung hatte keinen Einfluss

Für Details: Befehlspalette → `Tandem: 查看报错变化` *(Diagnoseänderungen)*:

```
新增 3 条：
  user-usage.ts:12  TS2362  ...
消失 5 条：
  ...
```

**Wie es funktioniert**: Es verfolgt *welche* Fehler, nicht *wie viele*. Der Schlüssel ist `(Datei, Fehlercode, normalisierte Meldung)` — **bewusst ohne Zeilennummern**, damit das Einfügen einer Leerzeile nicht „alles hat sich geändert" meldet.

**Manueller Bezugspunkt**: vor einem großen Refactoring `Tandem: 把当前报错记为基线` ausführen; alle späteren Änderungen werden gegen diesen Punkt gemessen.

---

### Szenario 2: „Viele Fehler, keine Ahnung wo anfangen"

**`Ctrl+Alt+A` drücken** (Cursor irgendwo im Editor).

Nach ~0,1 s zeigt das Ausgabe-Panel:

```
[归因] 读到诊断：3 个文件 / 15 条（scope=workspace）
[归因] 分段：采集 12ms · 符号+定义 45ms · 扇入引用 40ms

根因 1（9 条报错，2 个文件）
  User.id   定义在 user-model.ts:12
  └─ 这 9 条报错都指向这一个字段的类型
```

**Die zentrale Erkenntnis**: 12 Fehler sind selten 12 Probleme. Meist ist es **eine Grundursache, die 12-mal nachhallt**.

Geclustert wird nach *dem Symbol, auf das der Fehler zeigt*, nicht nach Meldungstext. Neun verschiedene Meldungen zu `u.id` fallen also zu einem `User.id` zusammen.

**Sortiert nach Wirkungsradius**: Grundursachen mit mehr Fehlern kommen zuerst. Repariere sie, und ein ganzer Schwung verschwindet.

**Hinweis**: Die Ausgabe zeigt „Diagnosen gelesen: N Dateien / M Einträge". Ist diese Zahl deutlich kleiner als im Probleme-Panel von VS Code, siehe Einschränkung ① unten.

---

### Szenario 3: „Ich verstehe diesen Code nicht"

Drei Einstiegspunkte:

| Ich will wissen | Wie | Dauer |
|---|---|---|
| Wozu diese Datei dient | Palette: `Tandem: 这个文件是干什么的` | ~5 s |
| Was die Auswahl bedeutet | `Ctrl+Alt+E` (**Auswahl nötig**) | ~5 s |
| Das Skelett des Projekts | `Ctrl+Alt+M` | ~10 s |

`Ctrl+Alt+M` öffnet ein **Strukturkarten-Panel** im Editorbereich: die wichtigsten Exporte jeder Datei, Aufrufbeziehungen zwischen Funktionen und Klassen, und was Einstiegspunkt versus Hilfsfunktion ist.

**Diese Schicht ändert nie Code.** Frei nutzbar.

---

### Szenario 4: „Ich muss Code ändern, ohne dass die KI durchgeht"

Das ist der Weg, der Sorgfalt braucht. Vier Schritte, jeder sichtbar.

#### Schritt 1 — Optionen anfragen (ändert nichts)

**Code markieren** → `Ctrl+Alt+K`

~28 Sekunden warten (das Modell denkt nach, es hängt nicht). Das Ausgabe-Panel zeigt 3 Optionen:

```
[suggest] 3 个方案：
  1. 逐处 Number() 强转，就地消错 · 19 行
  2. 抽一个带校验的 toNumericId 助手（推荐）· 29 行
  3. 模型侧加 idNum，消费方只读数字 · 20 行
[suggest] 模型 deepseek-v4.1-flash · 推理预算 2048 · 实际推理 8548 字 · 首正文 28239 ms
```

**Kein einziges Byte wird geändert.** Du siehst nur Optionen.

Jede Option nennt die betroffenen Dateien, ungefähr wie viele Zeilen, die Risiken und wie viele Aufrufstellen betroffen sind.

#### Schritt 2 — Umschreiben (ebenfalls nur Vorschau)

**Code markieren** → `Ctrl+Alt+R`

Ein Eingabefeld fragt, wie geändert werden soll. Normale Sprache:

```
id validieren: nicht-positive Ganzzahlen ablehnen, undefined zurückgeben
```

Nach ~14 s öffnet sich eine **Diff-Vorschau**:

```
Tandem 预览 · 改写：给 findUser 加上参数校验
```

Alter Code links, vorgeschlagener Code rechts, Hinzufügungen und Löschungen farbig.

**Deine Datei ist noch unberührt. Auf der Platte hat sich nichts geändert.**

#### Schritt 3 — Anwenden

Wenn der Diff passt, **`Ctrl+Alt+Enter`** drücken.

> **Warum ein Tastenkürzel statt eines Buttons**: Es erscheint eine Benachrichtigung „Anwenden / Verwerfen", die sich aber nach etwa fünfzehn Sekunden selbst schließt. Das Kürzel ist immer verfügbar.

Nach dem Anwenden: Der Dateiinhalt ändert sich, im Titel erscheint ein Punkt (geändert), **aber es ist noch nicht auf der Platte gespeichert**.

#### Schritt 4 — Prüfen, dann speichern oder rückgängig

- Sieht richtig aus → `Ctrl+S`
- Sieht falsch aus → **`Ctrl+Z`**, ein Druck führt zum Original zurück
- Alles verwerfen → `Tandem: 从快照恢复` *(aus dem Schnappschuss wiederherstellen)*

**Warum kein automatisches Speichern**: Das ist dein Projekt. Die Erweiterung ändert den Puffer; wann es auf die Platte geht, entscheidest du. Bis dahin kannst du es dir anders überlegen.

---

### Bonus: mit Kommentaren steuern (`@tandem`)

Schreibe einen Kommentar, lass die Implementierung ausfüllen.

1. Den Kommentar im Code schreiben:

   ```ts
   // @tandem config.json lesen, das geparste Objekt zurückgeben, bei Fehler null
   export function loadConfig(): Config | null {
     // Cursor hierhin
   }
   ```

2. Über der Funktion erscheint ein CodeLens: `Tandem: 生成实现`

3. Anklicken oder **`Ctrl+Alt+J`** drücken

4. Auf den Diff warten, dann `Ctrl+Alt+Enter`

**Die wichtigste Garantie**: **Es wird den von dir geschriebenen Kommentar niemals ändern.**

Das wird nicht durch freundliches Bitten im Prompt erreicht. Es ist eine harte Prüfung im Code: Vor dem Anwenden werden die ursprünglichen Kommentarzeilen extrahiert und byte-genau mit dem erzeugten Text verglichen. Fehlen sie, wird das Schreiben abgelehnt mit „der erzeugte Code würde deinen @tandem-Kommentar berühren, Schreiben abgelehnt".

**Warum das wichtig ist**: Dein Kommentar ist die Anforderung; die KI-Ausgabe ist die Implementierung. Wenn die Implementierung die Anforderung umschreiben kann, bricht die ganze Zusammenarbeit zusammen.

#### Hinweis zu 0.0.9: `@use` und die Timeout-Untergrenze

Version 0.0.9 bringt eine explizite `@use`-Syntax, mit der sich zusätzlicher Kontext unterhalb eines `@tandem`-Kommentars angeben lässt; außerdem ändert sie die Timeout-Untergrenze und führt einen automatischen zweiten Versuch für die Erklärmodus-Befehle ein. Dieser Abschnitt ist noch nicht ins Deutsche übertragen — die Einzelheiten stehen in den entsprechenden Abschnitten des chinesischen Handbuchs `docs/manual.zh.md` (`@use` in Abschnitt 3, Timeout-Verhalten in Einschränkung ⑦ und Abschnitt 7). Version 0.1.0 fügt den Befehl `检索自检` (Abruf-Selbsttest) `Tandem: 检索自检（v0.2）` hinzu, erreichbar über die Befehlspalette; diese Erläuterung ist noch nicht ins Deutsche übertragen — siehe das chinesische Handbuch `docs/manual.zh.md`.

---

## 4. Befehle und Tastenkürzel

### Mit Kürzel (8)

| Tasten | Aktion | Voraussetzung | Dauer |
|---|---|---|---|
| `Ctrl+Alt+A` | Fehler auf Grundursachen zurückführen | Cursor im Editor | 0,1 s |
| `Ctrl+Alt+K` | Optionen vorschlagen | **Auswahl** | ~28 s |
| `Ctrl+Alt+R` | Auswahl umschreiben | **Auswahl** | ~14 s |
| `Ctrl+Alt+E` | Auswahl erklären | **Auswahl** | ~5 s |
| `Ctrl+Alt+M` | Strukturkarte | Cursor im Editor | ~10 s |
| `Ctrl+Alt+J` | Aus `@tandem` generieren | Cursor im Editor | ~15 s |
| `Ctrl+Alt+Enter` | Ausstehende Änderung anwenden | Cursor im Editor | sofort |
| `Ctrl+Alt+T` | Schreibpfad selbst testen | Cursor im Editor | ~15 s |

**Beachte „Auswahl"**: `K` / `R` / `E` erfordern tatsächlich markierten Text. Der Cursor in einer Funktion reicht nicht — das ist Absicht, um versehentliches Auslösen zu verhindern.

### Nur über die Befehlspalette (`Ctrl+Shift+P`, `Tandem` tippen)

| Befehl | Zweck |
|---|---|
| `Tandem: 诊断（环境与延迟）` | Konfiguration prüfen, Verbindung testen |
| `Tandem: 设置 API Key` / `清除 API Key` | Zugangsdaten verwalten |
| `Tandem: 查看报错变化` | Neue/verschwundene Diagnosen gegen die Basislinie |
| `Tandem: 把当前报错记为基线` | Basislinie manuell setzen |
| `Tandem: 清除报错基线` | Basislinie löschen |
| `Tandem: 这个文件是干什么的` | Ganze Datei erklären |
| `Tandem: 解释这个报错` | Diagnose unter dem Cursor erklären |
| `Tandem: 批量修复根因（P3）` | **Standardmäßig versteckt**, siehe unten |
| `Tandem: 从快照恢复` | Eine P3-Änderung zurückrollen |

### Stapelkorrektur (P3): standardmäßig aus

Dies ist die einzige Funktion, bei der die KI direkt in deine Dateien schreibt, deshalb erscheint sie erst nach dem Aktivieren.

**Aktivieren**: Einstellungen → `tandem.p3.enabled` suchen → ankreuzen.

**Was sie tut**: nicht „11 Stellen ändern", sondern „1 Definition ändern, damit 11 Fehler verschwinden".

**Vier Schutzmaßnahmen**:

1. Zeigt zuerst eine **Wirkungsliste** (welches Symbol, welche Dateien, wie viele Referenzen)
2. Zeigt eine **modale Bestätigung** (ohne Klick auf Weiter passiert nichts)
3. Macht einen **Schnappschuss** vor der Änderung (`.tandem/snapshots/`)
4. Führt danach eine **Differentialprüfung** durch (neue Fehlerzahl sollte auf 0 fallen, sonst Warnung)

**Empfehlung**: Zuerst nur lesend nutzen — starten, Wirkungsliste lesen, abbrechen. Erst wirklich ändern lassen, wenn du ihrem Rechnen vertraust.

---

## 5. Einstellungen

`Ctrl+,` → `tandem` suchen.

### Modell

| Einstellung | Standard | Hinweis |
|---|---|---|
| `tandem.provider.baseUrl` | `https://opencode.ai/zen/go/v1` | API-Präfix; `/chat/completions` wird angehängt |
| `tandem.provider.fastModel` | `deepseek-v4.1-flash` | Häufige kurze Aufgaben |
| `tandem.provider.strongModel` | `deepseek-v4.1-flash` | Derzeit ungenutzt. Die gesamte Generierung läuft über fastModel + Denkbudget |
| `tandem.provider.timeoutMs` | `30000` | Timeout pro Anfrage. **Der Code erzwingt 180 s Untergrenze** |
| `tandem.provider.temperature` | `0.2` | Für Code 0,1–0,3 empfohlen |
| `tandem.provider.thinkingBudget` | `2048` | **Denkbudget**. Siehe unten |

**Zu `thinkingBudget`** — der wichtigste Einstellwert hier.

Er kauft *längeres Nachdenken*, kein langsameres Modell. Gemessen:

- `v4-pro` (langsames Modell): 2 Optionen, ~120 s
- `v4-flash` + `thinkingBudget=2048`: **3 Optionen, 28 s**, mit 8548 Zeichen Denktext

**`reasoning_effort` nicht verwenden**: Dieser Endpunkt liefert HTTP 200, quetscht das Nachdenken aber auf **0 Zeichen** — ein stiller Fehlschlag, die schlimmste Art zum Debuggen.

Wert 0 lässt den Parameter weg und nutzt den Serverstandard.

### Diagnose

| Einstellung | Standard | Hinweis |
|---|---|---|
| `tandem.diagnostics.enabled` | `true` | Zähler in der Statusleiste. Aus = keine Erfassung |
| `tandem.diagnostics.scope` | `workspace` | `workspace` = nur Projektdateien; `all` = inkl. Abhängigkeiten |
| `tandem.diagnostics.debounceMs` | `800` | Diagnosen flackern beim Tippen |
| `tandem.diagnostics.autoBaseline` | `true` | Basislinie bei Aktivierung aufzeichnen |
| `tandem.diagnostics.minSeverity` | `error` | Attribution sieht nur diese Stufe und höher |

**Zu `minSeverity`**: Der Standard `error` ist Absicht. Echte Projekte erzeugen Hunderte markdownlint-/eslint-Warnungen; „Leerzeile um eine Liste erforderlich" und ein Typfehler sind im Reparaturwert nicht vergleichbar. Mischt man sie nach Anzahl, versinken 9 echte Fehler unter 161 Formatierungswarnungen.

Auf `warning` oder `all` setzen, um sie einzubeziehen.

---

## 6. Bekannte Einschränkungen

### ① Die Attribution sieht nur geöffnete Dateien

**Das ist die wichtigste.**

Der TypeScript-Server analysiert nur **geöffnete** Dateien. Ein Fehler in einer Datei, die du nie geöffnet hast, ist für `Ctrl+Alt+A` unsichtbar.

Messung: Ein Verzeichnis mit 15 `tsc`-Fehlern lieferte der Erweiterung nur 1 Diagnose, weil nur 1 Datei offen war.

**Umgehung**: Öffne zuerst die relevanten Dateien (`Ctrl+P` zum Schnellöffnen; lesen musst du sie nicht, öffnen genügt). Oder vergleiche mit der Zahl im Probleme-Panel von VS Code — eine große Lücke weist auf diese Ursache hin.

Der Wert `workspace` in `tandem.diagnostics.scope` bedeutet „geöffnete Dateien im Arbeitsbereich", nicht „das ganze Projekt".

### ② Drei Kürzel erfordern eine Auswahl

`Ctrl+Alt+K` / `R` / `E` erfordern `editorHasSelection`.

Mit dem Cursor in einer Funktion gedrückt tun sie **nichts, ohne Rückmeldung**. Das verhindert Unfälle, ist aber für Neulinge unfreundlich.

### ③ Die Anwenden-Benachrichtigung läuft ab

Nach der Generierung erscheint eine Benachrichtigung „Anwenden / Verwerfen". Sie **schließt sich nach etwa fünfzehn Sekunden selbst**; danach ist sie nicht mehr klickbar.

Deshalb hat **Anwenden das Kürzel `Ctrl+Alt+Enter`**.

### ④ Anwenden speichert nicht

Nach `Ctrl+Alt+Enter` ist die Datei **geändert, aber nicht gespeichert** (Punkt im Titel). Selbst `Ctrl+S` drücken.

Absicht: Dein Projekt, du entscheidest, wann es auf die Platte geht. Bis dahin macht `Ctrl+Z` es rückgängig.

### ⑤ Die Befehlspalette zeigt manchmal nur 13 von 18

Messung: Alle 18 Befehle sind registriert und in `package.json` deklariert, dennoch listet die Palette manchmal nur 13.

`批量修复根因（P3）` ist durch `enablement: config.tandem.p3.enabled` (Standard false) versteckt — das ist erwartet. Die Ursache für die übrigen ist noch nicht identifiziert.

**Abhilfe**: Jede kritische Aktion hat ein Tastenkürzel, die Palette ist nicht nötig.

### ⑥ Keine Echtzeit-Vervollständigung

Dieser Rechner (AMD-Integrationsgrafik, 0,5 GB nutzbarer VRAM) kann kein lokales 7B-Modell beherbergen. Echtzeit-Ghost-Text braucht mindestens 4–5 GB VRAM.

Die Vervollständigung wird daher **manuell ausgelöst**: `Ctrl+Alt+R` zeigt einen Diff, statt dass Text beim Tippen aufpoppt.

### ⑦ Große Dateien können in den Timeout laufen

Anfragen sind auf 180 Sekunden begrenzt. Eine Funktion mit mehreren hundert Zeilen schafft es womöglich nicht rechtzeitig.

**Umgehung**: Auswahl verkleinern.

---

## 7. Fehlersuche

### Nichts passiert

1. Das Panel **Ausgabe** prüfen (`Ctrl+Shift+U` → `Tandem Code`). Jede Operation protokolliert dort
2. Überhaupt kein Protokoll → der Befehl wurde nicht ausgelöst. Hast du Text markiert? (Einschränkung ②)
3. Protokoll vorhanden, aber Fehler → siehe unten

### `Tandem: 请求失败：The operation was aborted due to timeout`

- Modell zu langsam oder Netz zu schlecht
- `tandem.provider.timeoutMs` prüfen (der Code erzwingt 180 s Untergrenze)
- Diagnose laufen lassen, um die echte Latenz einer Anfrage zu sehen

### `HTTP 401` / `403`

Falscher API-Schlüssel. `Tandem: 设置 API Key` erneut ausführen.

### `HTTP 400 MissingSessionID`

Dieser Endpunkt verlangt einen `x-opencode-session`-Header. Die Erweiterung erzeugt ihn automatisch. Schlägt es weiterhin fehl, per Diagnose prüfen, ob eine Sitzungs-ID erzeugt wurde.

### Attribution meldet „本次未读到诊断" (keine Diagnosen gelesen)

Das Ausgabe-Panel zeigt eine Selbstprüfung in drei Schritten:

1. Ist ein Arbeitsbereich geöffnet?
2. Sind Dateien geöffnet?
3. Hat `minSeverity` alles herausgefiltert?

Der Reihe nach durchgehen. Häufigste Ursache: **kein Arbeitsbereich geöffnet** (du hast eine Datei geöffnet, keinen Ordner).

### Schreiben abgelehnt mit „会动到你的 @tandem 注释"

Der Schutz hat gegriffen. Kein Bug.

Ursache: Der erzeugte Code hat eine Kommentarzeile verändert (schon die Einrückung genügt).

**Umgehung**: Umformulieren und erneut versuchen, oder den Kommentar aus dem generierten Bereich herausziehen.

### Der Selbsttest hat FAILs

Schicke den vollständigen Abschnitt `══════ Tandem 写通道自检 ══════` aus dem Ausgabe-Panel an den Maintainer.

---

## 8. Wo was liegt

| Element | Ort |
|---|---|
| Quellcode | `src/` |
| Build-Ausgabe | `out/extension.js` |
| Entwurfsdokument (chinesisch) | `具体实施.md` |
| Fehlerbasislinie | VS Code `workspaceState` (pro Arbeitsbereich) |
| Erklärungs-Cache | `<Projekt>/.tandem/cache/summaries.json` |
| P3-Schnappschüsse | `<Projekt>/.tandem/snapshots/<Zeitstempel>/` |
| Latenzprotokoll | `<Projekt>/.tandem/logs/latency.log` |
| API-Schlüssel | Verschlüsselter OS-Speicher (in keiner Datei) |

**Füge `.tandem/` deiner `.gitignore` hinzu** — es ist der Cache der Erweiterung, nicht dein Code.

---

## In einer Zeile

**Erst nur lesend**: `Ctrl+Alt+A` für Grundursachen, `Ctrl+Alt+M` für Struktur, `Ctrl+Alt+E` zum Verstehen von Code.

**Dann Code anfassen**: `Ctrl+Alt+R` für einen Diff, `Ctrl+Alt+Enter` zum Anwenden, `Ctrl+Z` zum Rückgängigmachen.

**Mit Stapeländerungen warten**: `tandem.p3.enabled` aus lassen, oder einschalten, aber nur lesend nutzen.
