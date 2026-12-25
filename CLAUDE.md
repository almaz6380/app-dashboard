@AGENTS.md

# App-Dashboard

Privates Ein-Personen-Dashboard: pro App **exakte Downloads** (iOS + Android, wie in den
Store-Consoles), dazu als klar getrennten Zusatz aktuelle Installationen und
**Mitglieder** — nur aggregierte Zahlen, keine personenbezogenen Daten. Zugriff nur per
Passwort (nur der Besitzer). (Umbau auf Downloads: 20.12.2026, auf Josefs Wunsch —
vorher standen die geschätzten „aktuell installiert“-Werte als Hauptzahlen da und
wichen darum von App Store Connect / Play Console ab.)

**Läuft seit 30.09.2026 als Cloudflare Worker** (`worker/`), nicht mehr auf Vercel —
Vercel hatte den ganzen Account pausiert. Adresse: `https://app-dashboard.almaz6380.workers.dev`.
Aufbau, CPU-Grenze (10 ms je Aufruf), Secrets: **`docs/CLOUDFLARE.md` zuerst lesen.**
Die Next.js-Dateien (`app/`, `proxy.ts`, `lib/metrics.ts`) bleiben nur als Rückweg
liegen und laufen nirgends; `lib/` wird vom Worker mitbenutzt.

## Struktur
- `worker/index.ts` — Login, Übersicht, `/api/stand` (Seite lädt sich selbst neu), Cron alle 10 min.
- `worker/sammeln.ts` — holt je Lauf nur wenige Berichte, speichert Zustand + fertige Übersicht in Workers KV (`DATEN`). Seitenaufrufe lesen nur KV.
- `worker/seiten.ts` — HTML ohne Framework.
- `lib/apps.ts` — zentrale App-Liste (Name, `appleAppId`, `androidPackage`, `membersEnv`). Neue App = hier eintragen; Apps, die nur in einer Quelle auftauchen, erscheinen als „neu“.
- `lib/appstore.ts` — Apple Sales-Berichte (JWT ES256 via `jose`): Erst-Downloads je Apple-ID.
- `lib/appleanalytics.ts` — Apple Analytics Reports API (Anforderung → Bericht → Instanz → Segment) für die Löschungen.
- `lib/googleplay.ts` — Google Play: `stats/installs/…_overview.csv` (UTF-16) aus dem Report-Bucket; Android = „Active Device Installs“.
- `lib/auth.ts` — Passwort-Login (HMAC-Cookie `dash_auth`).

## Wie die Zahlen entstehen
- **Hauptzahlen (seit 20.12.2026): exakte Downloads.** iOS = Erst-Downloads (App Units) aus den Sales-Berichten (`iosDownloadsGesamt` in `worker/sammeln.ts`), Android = Summe der „Daily User Installs“ über alle Play-Monatsberichte (`playJePaket(...).installs`). Das sind 1:1 die Zahlen aus App Store Connect (Verkäufe) bzw. Play Console — hier wird nichts geschätzt oder hochgerechnet. Kacheln oben = Downloads gesamt / iOS / Android.
- **Jahreswechsel (25.12.2026)**: Solange Apples Jahresbericht fürs Vorjahr fehlt (404), zählt `appleAuftraege` dessen Monate (und nötigenfalls die Dezembertage) weiter. Um Mitternacht UTC zu Neujahr steht bei iOS kurz „lädt …“, bis der Cron nachgesehen hat.
- **Android aktuell** = Geräte, auf denen die App jetzt liegt (Google „Active Device Installs“; die Berichtsdatei hängt 3–8 Tage nach), nur noch Zusatzspalte in der Android-Download-Tabelle. Google legt den jüngsten Tag oft unfertig mit 0 aktiven Geräten ab — `aktivTage` überspringt eine 0 am letzten Tag, wenn am Tag davor Geräte da waren (20.11.2026: sonst stand überall 0).
- **iOS aktuell** = Erst-Downloads (Sales) × (1 − Löschquote), angezeigt als „ca.“ in einer eigenen, klar als Schätzung beschrifteten Tabelle. Die Löschquote = Löschungen ÷ Installationen aus dem Analytics-Bericht „App Store Installation and Deletion Standard“, bevorzugt aus ganzen Monaten (`loeschQuote`). Grund (06.11.2026): Apple zählt dort nur Nutzer mit Analyse-Freigabe (~⅓ der Downloads) — rohe Löschungen von allen Downloads abzuziehen, zog viel zu wenig ab (Mahjong 130 statt ~99). Eine exakte „aktuell installiert“-Zahl für iOS liefert Apple nicht; daneben steht „mind. N“ = Apples Installationen − Löschungen ohne Hochrechnung (`iosMindestens`), die gemessene Untergrenze. Solange Apple keine Löschungen liefert, zeigt die ca.-Tabelle „–“ statt der Download-Zahl (die steht jetzt in der Download-Tabelle).
- Kleine Apps bekommen von Apple oft **nur Wochen- und Monatsberichte**, keine Tage (Datenschutzschwelle). Der Worker liest alle Granularitäten; `loeschungenSumme` verhindert Doppelzählung (Monat vor Woche vor Tag).
- **Vergleich Vortag / 7 Tage**: Android aus den Tageszeilen der Play-CSVs (`PlayDatei.tage`), iOS-„Neu“ aus den Apple-Tagesberichten der letzten 7 Tage, iOS-„ca.“ und Mitglieder aus dem täglichen Schnappschuss `Zustand.verlauf` (40 Tage, seit 30.10.2026).
- **Login** hält 400 Tage und verlängert sich bei jedem Aufruf von `/` (vorher 30 Tage fest → am 30.10. ausgeloggt).
- Die Analytics-Anforderungen (`ONGOING` + `ONE_TIME_SNAPSHOT`) stellt der Worker selbst, sobald ein Schlüssel mit Admin-Rolle da ist. Kein Knopf nötig.

## Deploy und Diagnose (GitHub Actions, nur von Hand)
- **„Cloudflare veroeffentlichen“** (`deploy.yml`): testet, veröffentlicht, überträgt die GitHub-Secrets zu Cloudflare. Nur nach ausdrücklichem „ja“ (siehe unten). Nach dem Deploy erscheinen neue Zahlen erst mit dem nächsten Cron-Lauf (≤ 10 min).
- **„Diagnose“** (`diagnose.yml`): **nur lesen**, ändert nichts, braucht kein „ja“. Zeigt den Worker-Zustand aus KV, die Play-Berichte und je App, was Apple im Installationsbericht hat (`scripts/apple-instanzen.mjs`), am Ende alle Apps im App-Store-Connect-Konto mit Markierung, welche in `lib/apps.ts` fehlen. Erste Anlaufstelle, wenn Zahlen fehlen.
- Lokal: `npm run test:worker` (Rechenlogik ohne Netz), `npx wrangler deploy --dry-run` (baut).

## Secrets
Alle als **GitHub-Secrets** (Settings → Secrets and variables → Actions); der Deploy
überträgt sie zu Cloudflare, leere überschreiben nichts. Vollständige Liste mit Herkunft:
`docs/CLOUDFLARE.md`. Kurz: `CLOUDFLARE_API_TOKEN`/`_ACCOUNT_ID`, `DASHBOARD_PASSWORD`,
`APPSTORE_*` (+ optional `APPSTORE_ADMIN_*`), `GOOGLE_SERVICE_ACCOUNT_JSON`,
`GOOGLE_PLAY_BUCKET`, `WELLBOOKED_SUPABASE_*`, `MYPEAK_SUPABASE_*`.

## Zu beachten
- **App doppelt oder mit „neu“?** Dann fehlt in `lib/apps.ts` die `appleAppId` bzw. das `androidPackage` — Diagnose zeigt die richtigen IDs. Neue App immer mit beiden IDs eintragen (Stand 25.12.2026: 22 Apps = alle im App-Store-Connect-Konto, laut Diagnose-Lauf Nr. 23, zuletzt Oddini und Billiard Puzzle; die 8 Ergänzungen Chess University, Worm Attack, Gate Glide, Batak, Vikings, Planet Fusion, Blockspire und WELLapps haben ihre Android-Pakete aus den App-Repos, für manche liegt noch kein Play-Monatsbericht vor).
- Nicht verbundene/klemmende Quellen zeigen „einrichten“ (kein „Fehler“); ist Play verbunden, hat aber für eine App noch keinen Monatsbericht, steht dort „noch keine“; Apps ohne Konten zeigen bei Mitglieder „–“.
- Vor dem Bauen nachsehen, ob es schon einen offenen Branch/PR dazu gibt — am 04.10. wurde Apple doppelt gebaut, weil die Live-Version von einem ungemergten Branch kam. Live-Stand = letzter erfolgreicher Lauf von „Cloudflare veroeffentlichen“ (Branch steht im Lauf).

---

## Handy-Betrieb: Builds, Deploys und fal.ai auf Zuruf

Josef arbeitet meist vom Handy. Für **alle** Sitzungen dieses Repos gilt darum eine
Dauer-Freigabe. Sie sagt nur, *dass* Claude das darf — sie ersetzt nie das „ja" zum
einzelnen Lauf.

**Grundsätzlich erlaubt:**
- Deploys auslösen
- fal.ai für Bildmaterial nutzen (Grafiken, Icons, Illustrationen)

**Bedingung, ausnahmslos:** Jeder einzelne Lauf braucht vorher ein ausdrückliches
„ja" von Josef im Chat. Davor in drei Zeilen zusammenfassen: *was* passiert, *welche
Versionsnummer*, *wohin* es geht (Store / Produktion / nur Artefakt zum Ansehen) —
bei fal.ai zusätzlich Modell, Anzahl Bilder und ungefähre Kosten. Geht etwas schief:
melden und stehen bleiben, nicht auf eigene Faust nachbessern und noch einmal
hochladen. Ergebnisse (Bilder, Build-Artefakte, Logs) mit `SendUserFile` direkt im
Chat zeigen — auf dem Handy gibt es keinen Dateimanager.

**Schlüssel gehören weder ins Repo noch in den Chat:**

| Zweck | Ort |
|---|---|
| Signierung + Store-Upload | GitHub → Repo → Settings → Secrets and variables → Actions |
| `FAL_KEY` | Umgebungsvariable der Claude-Umgebung (claude.ai/code → Environment) |
| Store-, Google-, Supabase-Schlüssel des Dashboards | GitHub-Secrets (siehe oben); lokal `.dev.vars` (gitignored) |

Ein Schlüssel, der im Chat steht, steht dauerhaft im Sitzungsprotokoll → gilt als
verbrannt und muss ersetzt werden. Fehlt einer: sagen **welcher** und **wo er
hingehört**, statt zu raten oder einen Umweg zu bauen.

**fal.ai läuft in der Sitzung** (Josef braucht dafür kein Terminal):
`curl -s https://fal.run/<modell> -H "Authorization: Key $FAL_KEY" -H 'Content-Type: application/json' -d '{"prompt":"…"}'`
→ Bild herunterladen, ins Repo legen, committen, im Chat zeigen. Ohne gesetzten
`FAL_KEY` ist der Weg zu: dann sagen, dass die Variable in der Umgebung fehlt.

**Auslösen in diesem Repo:** Keine App-Builds. Deploy nur über den Workflow
„Cloudflare veroeffentlichen“ (kein Git-Trigger, kein `vercel --prod` mehr) und nur nach
Freigabe. Der Workflow „Diagnose“ liest nur und braucht keine Freigabe. Schlüssel
liegen als GitHub-Secrets — niemals ins Repo, niemals in den Chat.
