# Regeln für RedemptionCardData

- **Strikt generisch:** Implementiere niemals kartenspezifische Ausnahmen, ID-Checks oder Hardcodes für Kartennamen im Produktivcode (Pipeline-Stufen, Mappings, Rules, Prompts).
- **Grammatik & Struktur:** Alle Fixes müssen auf allgemeinen sprachlichen Mustern, AST-Strukturen oder offiziellen REG/Judge-Regeln basieren, damit zukünftige unbekannte Kartentexte automatisch korrekt geparst werden.
- **Karten nur in Tests:** Konkrete Kartennamen und IDs (z. B. High Priest's Plot, Oppressed LS) dürfen ausschließlich als Regression-Testfälle unter `tests/` verwendet werden.
- **Quotaschonung:** Lies niemals große JSON/TXT-Dateien (`data/**`) komplett ein. Nutze für Datenanalysen immer kurze Python-Filter-Skripte.
- **Git- & Workspace-Isolation (Strikt):** Stage, committe, schreibe oder kopiere niemals Dateien außerhalb von `Tools/RedemptionCardData/` (insbesondere niemals Dateien nach `../../Redemption Coliseum/` kopieren oder dort verändern). Exporte verbleiben ausschließlich unter `data/dist/` innerhalb dieses Repositories; einziges erlaubtes externes Schreiben ist das Entfernen erledigter Einträge in `../../ast_bug_inbox.md` über den Inbox-Skill.
- **Knappe Zwischenmeldungen:** Halte Zwischenberichte während der Ausführung auf maximal einen kurzen Satz (kein lautes Mitdenken in mehreren Absätzen zwischen Tool-Aufrufen); ausführliche Erklärungen gehören erst in die Abschlusszusammenfassung.

# Projekt-Umgebung

- **Python & Tests:** Nutze `.venv` (falls vorhanden) und `unittest` unter `tests/`.
- **Architektur-Überblick:** Mehrstufige, nummerierte ETL-/Parsing-Pipeline mit Hilfsmodulen (Prompts, Decompiler, Verifier, Mappings, Utils). Prüfe bei Bedarf einmalig per `find_by_name` auf `*.py`, welche Skripte aktuell existieren.

# Test- & Pipeline-Disziplin (Quotaschonung)

- **Regelwerk-Nachschlagen (REG, ORDIR, Rulebook):** Konsultiere bei offiziellen Regel-, Timing- oder Taxonomie-Fragen die `.txt`-Regelwerke unter `data/` (`data/REG_PDF_11.1.0.txt`, `data/ORDIR_PDF_7.1.0.txt`, `data/5th_Edition_Rulebook.txt`). Lies diese Dateien niemals komplett ein, sondern extrahiere ausschließlich relevante Abschnitte per gezielter Suche (`Select-String` oder kurzem Python-Slice).
- **Keine Regressionen an bestehenden Sanitizer-Mustern:** Neue oder geänderte Regeln in `rules/` müssen bestehende sprachliche Abgrenzungen bewahren (insbesondere unqualifiziertes `"in territory"` / `"in Land of Bondage"` -> `controller` vs. `"in a/any territory"` / `"all Lands of Bondage"` -> `both`, `choice_group`, `creates_context_scope` und `automatic_next`/`automatic_last` bei Top/Bottom-Deck-Bewegungen). Prüfe Änderungen vor dem Export gegen unbeabsichtigte Massen-Diffs über den Gesamtdatensatz (`baseline_check.py`).
- **Strikte Einzeltests:** Führe ausschließlich die betroffene Testdatei oder Testklasse aus (z. B. `python -m unittest tests/test_xyz.py`). Starte NIEMALS `unittest discover` über alle 260+ Tests, außer der User verlangt es explizit.
- **Gezielte Pipeline-Slices:** Starte keine kompletten Neuläufe über alle 5.844 Karten in Schleifen. Prüfe Änderungen zuerst per kurzem Python-Slice auf den betroffenen Karten-IDs; einen Gesamtlauf (`08`/`10`/`baseline_check.py`) nur einmalig am Ende, wenn sich an `data/dist/` wirklich etwas ändern muss.
- **Bestehende Tests aktuell halten:** Lasse niemals fehlschlagende Tests als „vorbestehend“ liegen. Aktualisiere betroffene Test-Erwartungen direkt im selben Schritt mit.
- **Upstream AST Bug Inbox (`../../ast_bug_inbox.md`):** Wenn der User dich bittet, offene Einträge aus `../../ast_bug_inbox.md` abzuarbeiten, behebe alle offenen (`- [ ]`) Muster gebündelt und strikt generisch in einem Durchgang, lösche die erledigten Einträge vollständig aus der Datei und führe erst ganz am Ende einmalig Pipeline (`08`/`10`) und `baseline_check.py snapshot` aus.

# Skills

- **AST-Inbox abarbeiten:** Wenn der User bittet, `../../ast_bug_inbox.md` abzuarbeiten, nutze den Skill `.agents/skills/process-ast-inbox/SKILL.md`.
