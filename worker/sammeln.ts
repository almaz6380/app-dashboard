// Zeitgesteuerter Abruf fuer den Cloudflare Worker, in kleinen Schritten.
//
// Warum schrittweise: Cloudflare Workers Free erlaubt 10 ms CPU je Aufruf - auch
// fuer Cron-Laeufe. Die Next.js-Fassung hat bei jedem Seitenaufruf alle Berichte
// neu geholt und entpackt (gemessen 10-28 ms). Hier holt jeder Lauf nur ein paar
// Dateien, legt das Ergebnis je Datei in Workers KV ab und rechnet daraus die
// Uebersicht. Abgeschlossene Monate und Tage aendern sich nie mehr und werden nur
// einmal geholt. Warten auf das Netz zaehlt nicht zur CPU-Zeit, Entpacken schon.
import { importPKCS8, SignJWT } from "jose";
import { APPS, AppDef } from "../lib/apps";
import { readConfig as appleConfig, readAdminConfig, makeJwt, sumReport, AppleConfig } from "../lib/appstore";
import { leseAnfragen, fordereAn, leseBerichte, leseInstanzen, leseSegmente, ladeSegment } from "../lib/appleanalytics";
import { sumSpalte, letzterWert, werteJeTag, SPALTE_INSTALLS, SPALTE_DEINSTALLS, SPALTE_AKTIV } from "../lib/googleplay";

// Je Lauf hoechstens so viele Downloads. Eine Play-Monatsdatei hat rund 30 Zeilen,
// ein Apple-Bericht ist gezippt; beides kostet Bruchteile einer Millisekunde, aber
// der erste Lauf fuer einen neuen Store fuer sich allein bleibt so sicher unter 10 ms.
const MAX_PLAY = 8;
const MAX_APPLE = 2;
// Laufender und letzter Monat aendern sich noch (Google liefert 2-3 Tage verspaetet).
const PLAY_AKTUALISIEREN_MS = 3 * 60 * 60 * 1000;
// Ein fehlender Apple-Bericht (404) ist meist nur noch nicht erschienen.
const APPLE_NOCHMAL_MS = 6 * 60 * 60 * 1000;
// Apple Analytics: hoechstens so viele Anfragen je Lauf (Workers Free: 50 je Aufruf).
const MAX_ANALYTIK = 12;
const ANFRAGEN_NOCHMAL_MS = 24 * 60 * 60 * 1000;
const INSTANZEN_NOCHMAL_MS = 6 * 60 * 60 * 1000;
const FEHLER_NOCHMAL_MS = 30 * 60 * 1000;

// mind: nur iOS "ca." - gemessene Untergrenze (siehe iosMindestens).
export type Metric = { value: number | null; status: "ok" | "not-configured" | "error"; detail?: string; mind?: number };

// Veraenderung gegenueber gestern bzw. vor 7 Tagen; null = kein Vergleichswert.
export type Delta = { vortag: number | null; woche: number | null };

export type Zeile = {
  id: string;
  name: string;
  // Downloads gesamt, exakt: iOS = Erst-Downloads (App Units, Sales-Berichte),
  // Android = Summe der "Daily User Installs" (Play-Berichte). Das sind die
  // Zahlen aus App Store Connect bzw. Play Console - keine Schaetzung.
  ios: Metric;
  android: Metric;
  // Aktuell installiert, nur als Zusatz: Android exakt (aktive Geraete),
  // iOS nur als Schaetzung "ca." (siehe iosAktuell) - nie mit Downloads mischen.
  iosAktuell: Metric;
  androidAktuell: Metric;
  mitglieder: Metric;
  neu?: boolean;
  // Fertig gerechnet, damit der Seitenaufruf nichts rechnen muss (10 ms CPU).
  verlauf?: {
    ios?: Delta;
    iosDownloads?: { gestern: number | null; woche: number | null };
    android?: Delta & { datum: string | null }; // datum = Tag des Android-Werts (Google hinkt nach)
    androidNeu?: Delta; // Zuwachs der Android-Downloads (Schnappschuss-Vergleich)
    mitglieder?: Delta;
  };
};

export type Uebersicht = { zeilen: Zeile[]; stand: number | null; unvollstaendig: boolean; hinweise: string[] };

// tage: aktive Geraete je Tag (fehlt bei Dateien von vor dem 30.10.2026).
type PlayDatei = { installs: number | null; deinst: number | null; aktiv: number | null; geholt: number; tage?: Record<string, number> };
type AppleBericht = { units?: Record<string, number>; titel?: Record<string, string>; fehlt?: boolean; geholt: number };

// Apple Analytics, nur fuer die Loeschungen. Kette: Anforderung -> Bericht
// "App Store Installation and Deletion Standard" -> Instanzen (Tag/Woche/Monat) -> Segmente.
export type Analytik = {
  anfragen: Record<string, { ids: string[]; geholt: number; fehler?: string }>; // Apple-ID -> Anforderungen
  berichte: Record<string, { app: string; id: string | null; geholt: number }>; // Anforderung -> Bericht
  // Bericht -> Instanzen; gran: Instanz -> DAILY/WEEKLY/MONTHLY (fehlt bei alten Zustaenden)
  instanzen: Record<string, { app: string; ids: string[]; geholt: number; gran?: Record<string, string> }>;
  erledigt: Record<string, number>; // Instanz -> wann ausgewertet
  loeschungen: Record<string, Record<string, number>>; // Apple-ID -> "MONTHLY:2026-09-01" -> Loeschungen
  // Gleiche Form, Event "Install". Fehlt in Zustaenden von vor dem 06.11.2026 - dann
  // werden alle Instanzen einmal neu gelesen.
  installationen?: Record<string, Record<string, number>>;
};

export const leereAnalytik = (): Analytik => ({ anfragen: {}, berichte: {}, instanzen: {}, erledigt: {}, loeschungen: {}, installationen: {} });

export type Zustand = {
  play: Record<string, PlayDatei>; // Schluessel: Dateiname im Bucket
  playDateien: string[]; // zuletzt gesehene Liste, chronologisch je Paket
  apple: Record<string, AppleBericht>; // Schluessel: "DAILY:2026-09-28"
  analytik?: Analytik; // fehlt in Zustaenden von vor dem 02.10.2026
  mitglieder: Record<string, Metric>;
  // Tages-Schnappschuss je App (Wiener Datum), fuer Vergleiche ohne eigene Tagesreihe
  // (iOS "ca.", Mitglieder). Fehlt in Zustaenden von vor dem 30.10.2026.
  verlauf?: Record<string, Record<string, Schnappschuss>>;
  fehler: Record<string, string>;
  lauf: number;
};

// i = iOS-Wert, ia = dessen Art ("ca." oder "Downloads"), a = Android, m = Mitglieder.
// ad: Art des Android-Werts. Seit dem Umbau auf exakte Downloads steht in a die
// Download-Summe und ad ist "DL"; alte Schnappschuesse ohne ad enthalten aktive
// Geraete und duerfen nicht als Vergleich fuer Downloads herhalten.
type Schnappschuss = { i?: number; ia?: string; a?: number; ad?: string; m?: number };

export const leererZustand = (): Zustand => ({ play: {}, playDateien: [], apple: {}, analytik: leereAnalytik(), mitglieder: {}, fehler: {}, lauf: 0 });

const DATEINAME = /^stats\/installs\/installs_(.+)_(\d{6})_overview\.csv$/;
const NICHT_EINGERICHTET: Metric = { value: null, status: "not-configured" };
const NICHT_IM_STORE: Metric = { value: null, status: "not-configured", detail: "nicht im Store" };
// Google Play ist verbunden, hat fuer dieses Paket aber noch keinen Monatsbericht abgelegt.
const NOCH_KEIN_BERICHT: Metric = { value: null, status: "not-configured", detail: "noch kein Bericht" };
const KEINE_KONTEN: Metric = { value: null, status: "not-configured", detail: "keine Konten" };

const fehlerText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

// ---- Google Play ------------------------------------------------------------

function playConfig(): { email: string; key: string; bucket: string } | null {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  const bucket = process.env.GOOGLE_PLAY_BUCKET;
  if (!raw || !bucket) return null;
  try {
    const sa = JSON.parse(raw) as { client_email?: string; private_key?: string };
    if (!sa.client_email || !sa.private_key) return null;
    return { email: sa.client_email, key: sa.private_key.replace(/\\n/g, "\n"), bucket: bucket.replace(/^gs:\/\//, "").replace(/\/.*$/, "").trim() };
  } catch {
    return null;
  }
}

async function googleToken(email: string, pem: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const key = await importPKCS8(pem, "RS256");
  const assertion = await new SignJWT({ scope: "https://www.googleapis.com/auth/devstorage.read_only" })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(email)
    .setAudience("https://oauth2.googleapis.com/token")
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(key);
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  if (!res.ok) throw new Error(`Google-Token: HTTP ${res.status}`);
  return ((await res.json()) as { access_token: string }).access_token;
}

async function playListe(bucket: string, token: string): Promise<string[]> {
  const namen: string[] = [];
  let seite: string | undefined;
  do {
    const url =
      `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o` +
      `?prefix=${encodeURIComponent("stats/installs/installs_")}&fields=items(name),nextPageToken` +
      (seite ? `&pageToken=${encodeURIComponent(seite)}` : "");
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`Play-Liste: HTTP ${res.status}`);
    const json = (await res.json()) as { items?: { name: string }[]; nextPageToken?: string };
    for (const it of json.items ?? []) if (DATEINAME.test(it.name)) namen.push(it.name);
    seite = json.nextPageToken;
  } while (seite);
  return namen.sort();
}

async function playDatei(bucket: string, name: string, token: string): Promise<PlayDatei> {
  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}?alt=media`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Play ${name}: HTTP ${res.status}`);
  // Google liefert UTF-16LE mit BOM; TextDecoder entfernt das BOM selbst.
  const text = new TextDecoder("utf-16le").decode(await res.arrayBuffer());
  return {
    installs: sumSpalte(text, SPALTE_INSTALLS),
    deinst: sumSpalte(text, SPALTE_DEINSTALLS),
    aktiv: letzterWert(text, SPALTE_AKTIV),
    tage: werteJeTag(text, SPALTE_AKTIV),
    geholt: Date.now(),
  };
}

const monatSchluessel = (d: Date) => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;

// Welche Dateien dieser Lauf holt: erst fehlende (neueste zuerst, sie tragen die
// aktuelle Zahl), dann die noch veraenderlichen der letzten zwei Monate.
export function playAuswahl(dateien: string[], play: Record<string, PlayDatei>, jetzt: number, max = MAX_PLAY): string[] {
  const d = new Date(jetzt);
  const dieser = monatSchluessel(d);
  const letzter = monatSchluessel(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)));
  const fehlend = dateien.filter((n) => !play[n]).reverse();
  const veraenderlich = dateien
    .filter((n) => play[n] && [dieser, letzter].includes(DATEINAME.exec(n)?.[2] ?? "") && jetzt - play[n].geholt > PLAY_AKTUALISIEREN_MS)
    .sort((a, b) => play[a].geholt - play[b].geholt);
  return [...fehlend, ...veraenderlich].slice(0, max);
}

// Alle Monatsdateien eines Pakets zu den drei Zahlen zusammenfuehren - wie
// fasseZusammen in lib/googleplay.ts, nur aus den gespeicherten Einzelwerten.
export function playJePaket(z: Zustand): Map<string, { installs: number | null; aktiv: number | null; vollstaendig: boolean }> {
  const out = new Map<string, { installs: number | null; aktiv: number | null; vollstaendig: boolean }>();
  for (const name of z.playDateien) {
    const paket = DATEINAME.exec(name)?.[1];
    if (!paket) continue;
    const e = out.get(paket) ?? { installs: null, aktiv: null, vollstaendig: true };
    const datei = z.play[name];
    if (!datei) e.vollstaendig = false;
    else {
      if (datei.installs !== null) e.installs = (e.installs ?? 0) + datei.installs;
      if (datei.aktiv !== null) e.aktiv = datei.aktiv; // chronologisch -> letzter = juengster
    }
    out.set(paket, e);
  }
  // Mit Tageszeilen: juengster fertiger Tag statt der letzten Zeile (siehe aktivTage).
  for (const [paket, e] of out) {
    const tage = aktivTage(z, paket);
    const datum = Object.keys(tage).sort().pop();
    if (datum) e.aktiv = tage[datum];
  }
  return out;
}

// Aktive Geraete je Tag ueber alle Monatsdateien eines Pakets. Google legt den
// juengsten Tag oft unfertig ab: Installationen stehen schon drin, "Active Device
// Installs" aber noch als 0 (20.11.2026: Mahjong 59 -> 0, im Dashboard stand 0).
// Eine 0 am letzten Tag nach einem Tag mit Geraeten gilt darum als "noch nicht da".
// Eine echte 0 steht am Folgetag zweimal hintereinander und wird dann gezeigt.
export function aktivTage(z: Zustand, paket: string): Record<string, number> {
  const tage: Record<string, number> = {};
  for (const name of z.playDateien) if (DATEINAME.exec(name)?.[1] === paket) Object.assign(tage, z.play[name]?.tage);
  const [vorletzter, letzter] = Object.keys(tage).sort().slice(-2);
  if (letzter && tage[letzter] === 0 && tage[vorletzter] > 0) delete tage[letzter];
  return tage;
}

// Aktive Geraete je Tag ueber alle Monatsdateien eines Pakets; daraus der Vergleich
// zum Vortag und zur Vorwoche - gemessen am juengsten Tag, den Google schon geliefert hat.
export function androidVerlauf(z: Zustand, paket: string): Delta & { datum: string | null } {
  const tage = aktivTage(z, paket);
  const datum = Object.keys(tage).sort().pop() ?? null;
  if (!datum) return { vortag: null, woche: null, datum };
  const diff = (n: number) => { const alt = tage[tagMinus(datum, n)]; return alt === undefined ? null : tage[datum] - alt; };
  return { vortag: diff(1), woche: diff(7), datum };
}

// ---- Apple Sales --------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, "0");
const tagMinus = (datum: string, n: number) => new Date(Date.parse(datum) - n * 86400000).toISOString().slice(0, 10);
const utcTag = (jetzt: number) => new Date(jetzt).toISOString().slice(0, 10);

// Tagesberichte der letzten 7 Tage, nur fuer "Downloads gestern / 7 Tage". Sie zaehlen
// NICHT in die Summe (die laeuft ueber appleAuftraege) - sonst zaehlten Tage am
// Monatsanfang doppelt, wenn der Vormonat schon als Monatsbericht da ist.
export function appleVerlaufAuftraege(jetzt: number): string[] {
  const heute = utcTag(jetzt);
  return [7, 6, 5, 4, 3, 2, 1].map((n) => `DAILY:${tagMinus(heute, n)}`);
}

// Erst-Downloads gestern und in den letzten 7 Tagen. null, solange ein Bericht fehlt.
export function iosDownloads(z: Zustand, app: string, jetzt: number): { gestern: number | null; woche: number | null } {
  const tage = appleVerlaufAuftraege(jetzt).map((k) => z.apple[k]);
  const wert = (b: AppleBericht | undefined) => (b && !b.fehlt ? b.units?.[app] ?? 0 : null);
  const gestern = wert(tage[6]);
  const woche = tage.every((b) => wert(b) !== null) ? tage.reduce((s, b) => s + wert(b)!, 0) : null;
  return { gestern, woche };
}

// Dieselbe Aufteilung wie computeAppleDownloads in lib/appstore.ts: Jahre bis
// letztes Jahr, Monate des laufenden Jahres bis letzten Monat, Tage des laufenden
// Monats bis gestern. Fehlt ein Monatsbericht noch (Anfang des Folgemonats), fuellen
// Tagesberichte die Luecke - sonst fielen diese Tage still aus der Summe.
export function appleAuftraege(startJahr: number, jetzt: number, apple: Record<string, AppleBericht>): string[] {
  const d = new Date(jetzt);
  const jahr = d.getUTCFullYear(), monat = d.getUTCMonth() + 1, tag = d.getUTCDate();
  const out: string[] = [];
  const tageVon = (j: number, m: number, bis: number) => {
    for (let t = 1; t <= bis; t++) out.push(`DAILY:${j}-${pad(m)}-${pad(t)}`);
  };
  const monateVon = (j: number, bis: number) => {
    for (let m = 1; m <= bis; m++) {
      const k = `MONTHLY:${j}-${pad(m)}`;
      out.push(k);
      if (m === bis && apple[k]?.fehlt) tageVon(j, m, new Date(Date.UTC(j, m, 0)).getUTCDate());
    }
  };
  for (let j = startJahr; j < jahr; j++) out.push(`YEARLY:${j}`);
  // Den Jahresbericht fuers Vorjahr legt Apple erst einige Zeit nach Neujahr ab. Bis
  // dahin zaehlen dessen Monate weiter - sonst fielen am 1. Jaenner alle Downloads des
  // Vorjahrs aus der Summe. Spaeter im Jahr nur noch, wenn Monate mit Daten bekannt
  // sind: sonst heisst 404 "ein Jahr ohne Verkaeufe", und Monate zu holen waere umsonst.
  const vorjahr = jahr - 1;
  const monateBekannt = () => Object.keys(apple).some((k) => k.startsWith(`MONTHLY:${vorjahr}-`) && !apple[k].fehlt);
  if (vorjahr >= startJahr && apple[`YEARLY:${vorjahr}`]?.fehlt && (monat <= 3 || monateBekannt())) monateVon(vorjahr, 12);
  monateVon(jahr, monat - 1);
  tageVon(jahr, monat, tag - 1);
  return out;
}

export function appleAuswahl(auftraege: string[], apple: Record<string, AppleBericht>, jetzt: number, max = MAX_APPLE): string[] {
  const neu = auftraege.filter((k) => !apple[k]).reverse();
  const nochmal = auftraege.filter((k) => apple[k]?.fehlt && jetzt - apple[k].geholt > APPLE_NOCHMAL_MS);
  return [...neu, ...nochmal].slice(0, max);
}

async function appleBericht(cfg: AppleConfig, jwt: string, schluessel: string): Promise<AppleBericht> {
  const [frequenz, datum] = schluessel.split(":");
  const url =
    `https://api.appstoreconnect.apple.com/v1/salesReports?filter[frequency]=${frequenz}` +
    `&filter[reportType]=SALES&filter[reportSubType]=SUMMARY` +
    `&filter[vendorNumber]=${encodeURIComponent(cfg.vendorNumber)}` +
    `&filter[reportDate]=${datum}&filter[version]=1_0`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${jwt}`, Accept: "application/a-gzip" } });
  if (res.status === 404) return { fehlt: true, geholt: Date.now() };
  if (!res.ok) throw new Error(`Apple ${schluessel}: HTTP ${res.status}`);
  const text = await new Response(res.body!.pipeThrough(new DecompressionStream("gzip"))).text();
  const units = new Map<string, number>(), titel = new Map<string, string>();
  sumReport(text, units, titel);
  return { units: Object.fromEntries(units), titel: Object.fromEntries(titel), geholt: Date.now() };
}

// ---- Apple Analytics: Loeschungen -------------------------------------------------
//
// Apple kennt keine Zahl "aktuell installierte Geraete". Annaeherung (Entscheidung
// vom 02.10.2026): Erst-Downloads aus den Sales-Berichten minus Loeschungen aus der
// Analytics Reports API. Loeschungen meldet Apple nur von Nutzern mit Analyse-
// Freigabe - die Zahl liegt darum eher etwas zu hoch und wird als "ca." gezeigt.

const BERICHT_LOESCHUNGEN = /installation and deletion standard/i;

// Loeschungen je Apple-ID und Zeitraum aus einer Segment-TSV. "Date" ist der Beginn
// des Zeitraums (Tag, Wochen-Montag oder Monatserster), darum mit Granularitaet.
export function loeschungenAus(tsv: string, app: string, gran = "DAILY"): Record<string, Record<string, number>> {
  return ereignisseAus(tsv, app, gran, "delete");
}

export function ereignisseAus(tsv: string, app: string, gran: string, ereignis: "delete" | "install"): Record<string, Record<string, number>> {
  const zeilen = tsv.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const out: Record<string, Record<string, number>> = {};
  if (zeilen.length < 2) return out;
  const kopf = zeilen[0].split("\t").map((h) => h.trim());
  const iEvent = kopf.indexOf("Event"), iAnzahl = kopf.indexOf("Counts");
  const iDatum = kopf.indexOf("Date"), iApp = kopf.indexOf("App Apple Identifier");
  if (iEvent < 0 || iAnzahl < 0 || iDatum < 0) throw new Error(`Apple-Loeschungen: Spalten unbekannt (${kopf.slice(0, 8).join(", ")})`);
  for (let r = 1; r < zeilen.length; r++) {
    const f = zeilen[r].split("\t");
    if ((f[iEvent] ?? "").trim().toLowerCase() !== ereignis) continue;
    const n = Number((f[iAnzahl] ?? "").trim().replace(/,/g, ""));
    if (!Number.isFinite(n)) continue;
    const id = (iApp >= 0 && f[iApp]?.trim()) || app;
    const datum = `${gran}:${(f[iDatum] ?? "").trim()}`;
    (out[id] ??= {})[datum] = (out[id][datum] ?? 0) + n;
  }
  return out;
}

// Laufende Anforderung und Snapshot koennen dieselben Tage liefern. Je Tag den
// groesseren Wert behalten statt zu addieren - sonst zaehlten sie doppelt.
export function loeschungenMerken(a: Analytik, neu: Record<string, Record<string, number>>, art: "loeschungen" | "installationen" = "loeschungen"): void {
  const speicher = (a[art] ??= {});
  for (const [id, tage] of Object.entries(neu)) {
    const ziel = (speicher[id] ??= {});
    for (const [datum, n] of Object.entries(tage)) ziel[datum] = Math.max(ziel[datum] ?? 0, n);
  }
}

// Summe ohne Doppelzaehlung: Monate zaehlen voll; Wochen nur, wenn ihr Monat keinen
// Monatsbericht hat; Tage nur, wenn weder ihr Monat noch eine gezaehlte Woche sie abdeckt.
// (Apple laesst in Wochen/Tagen Kleinstwerte weg - der Monat ist am vollstaendigsten.)
export function loeschungenSumme(tage: Record<string, number>): number {
  const eintraege = Object.entries(tage).map(([k, n]) => ({ g: k.split(":")[0], d: k.slice(k.indexOf(":") + 1), n }));
  const monate = new Set(eintraege.filter((e) => e.g === "MONTHLY").map((e) => e.d.slice(0, 7)));
  const wochen = eintraege.filter((e) => e.g === "WEEKLY" && !monate.has(e.d.slice(0, 7)));
  const inWoche = (d: string) => wochen.some((w) => { const t = (Date.parse(d) - Date.parse(w.d)) / 86400000; return t >= 0 && t < 7; });
  const tage2 = eintraege.filter((e) => e.g === "DAILY" && !monate.has(e.d.slice(0, 7)) && !inWoche(e.d));
  return [...eintraege.filter((e) => e.g === "MONTHLY"), ...wochen, ...tage2].reduce((s, e) => s + e.n, 0);
}

// Noch nicht ausgewertete Instanzen einer App.
export function offeneInstanzen(a: Analytik, app: string): string[] {
  return Object.values(a.instanzen).filter((i) => i.app === app).flatMap((i) => i.ids.filter((id) => !a.erledigt[id]));
}

async function analytikSchritt(z: Zustand, cfg: AppleConfig, jetzt: number): Promise<void> {
  const a = (z.analytik ??= leereAnalytik());
  // Zustand von vor den Installationszahlen: alles einmal neu auswerten (~30 Instanzen).
  if (!a.installationen) { a.installationen = {}; a.erledigt = {}; }
  let budget = MAX_ANALYTIK;
  let jwt: string | undefined;
  const token = async () => (jwt ??= await makeJwt(cfg));
  const apps = APPS.filter((x) => x.appleAppId).map((x) => x.appleAppId!);

  // 1. Anforderungen je App (taeglich nachsehen). Fehlt eine, mit dem Admin-
  //    Schluessel anfordern: laufend fuer neue Tage, Snapshot fuer die Historie.
  for (const app of apps) {
    if (budget <= 0) return;
    const alt = a.anfragen[app];
    // Nach einem Fehler (z. B. Vereinbarung fehlte) schon nach 30 Minuten wieder versuchen.
    if (alt && jetzt - alt.geholt < (alt.fehler ? FEHLER_NOCHMAL_MS : ANFRAGEN_NOCHMAL_MS)) continue;
    budget--;
    const liste = await leseAnfragen(await token(), app);
    // Fehler merken und erst morgen wieder versuchen - nicht jeden Lauf.
    if ("fehler" in liste) { a.anfragen[app] = { ids: alt?.ids ?? [], geholt: jetzt, fehler: liste.fehler }; continue; }
    const eintrag: Analytik["anfragen"][string] = { ids: liste.map((x) => x.id), geholt: jetzt };
    a.anfragen[app] = eintrag;
    const fehlend = (["ONGOING", "ONE_TIME_SNAPSHOT"] as const).filter((t) => !liste.some((x) => x.accessType === t));
    if (!fehlend.length) continue;
    // Anfordern braucht die Admin-Rolle. Ohne eigenen Admin-Schluessel den normalen
    // versuchen - hat er die Rolle, reicht ein einziger Schluessel; sonst 403 im Hinweis.
    const adminJwt = await makeJwt(readAdminConfig() ?? cfg);
    for (const typ of fehlend) {
      budget--;
      const r = await fordereAn(adminJwt, app, typ);
      if ("fehler" in r) eintrag.fehler = `Anfordern: ${r.fehler}`;
      else eintrag.geholt = 0; // naechster Lauf liest die neue Anforderung
    }
  }

  // 2. Je Anforderung den Bericht mit den Loeschungen suchen. Apple legt ihn erst
  //    nach 1-2 Tagen an - bis dahin alle 6 h nachsehen.
  for (const [app, { ids }] of Object.entries(a.anfragen)) {
    for (const anfrage of ids) {
      if (budget <= 0) return;
      const b = a.berichte[anfrage];
      if (b && (b.id || jetzt - b.geholt < INSTANZEN_NOCHMAL_MS)) continue;
      budget--;
      const berichte = await leseBerichte(await token(), anfrage);
      if ("fehler" in berichte) { z.fehler[`apple-bericht ${app}`] = berichte.fehler; continue; }
      a.berichte[anfrage] = { app, id: berichte.find((x) => BERICHT_LOESCHUNGEN.test(x.name))?.id ?? null, geholt: jetzt };
    }
  }

  // 3. Instanzen je Bericht, alle Granularitaeten (alle 6 h, die laufende Anforderung
  //    waechst). Eintraege ohne gran stammen vom alten Nur-Tages-Abruf: sofort neu holen.
  for (const { app, id } of Object.values(a.berichte)) {
    if (!id || budget <= 0) continue;
    const alt = a.instanzen[id];
    if (alt?.gran && jetzt - alt.geholt < INSTANZEN_NOCHMAL_MS) continue;
    budget--;
    const liste = await leseInstanzen(await token(), id, null);
    if ("fehler" in liste) { z.fehler[`apple-instanzen ${app}`] = liste.fehler; continue; }
    a.instanzen[id] = { app, ids: liste.map((x) => x.id), geholt: jetzt, gran: Object.fromEntries(liste.map((x) => [x.id, x.granularity])) };
  }

  // 4. Offene Instanzen auswerten. Fertige aendern sich nie mehr.
  for (const app of apps) {
    for (const instanz of offeneInstanzen(a, app)) {
      if (budget < 2) return;
      budget--;
      const segmente = await leseSegmente(await token(), instanz);
      if ("fehler" in segmente) { z.fehler[`apple-segmente ${app}`] = segmente.fehler; continue; }
      let ok = true;
      for (const s of segmente) {
        if (!s.url) continue;
        budget--;
        const daten = await ladeSegment(s.url);
        if ("fehler" in daten) { z.fehler[`apple-segment ${app}`] = daten.fehler; ok = false; break; }
        const gran = Object.values(a.instanzen).find((i) => i.gran?.[instanz])?.gran?.[instanz] ?? "DAILY";
        loeschungenMerken(a, loeschungenAus(daten.tsv, app, gran));
        loeschungenMerken(a, ereignisseAus(daten.tsv, app, gran, "install"), "installationen");
      }
      if (ok) a.erledigt[instanz] = jetzt;
    }
  }
}

// Anteil der Installationen, die wieder geloescht wurden - aus Apples Analytics.
// Loeschungen UND Installationen dort stammen nur von Nutzern mit Analyse-Freigabe
// (bei uns rund ein Drittel der Sales-Downloads). Die rohen Loeschungen von allen
// Downloads abzuziehen, zieht darum viel zu wenig ab; die Quote passt aber, weil
// beide Seiten aus derselben Teilmenge kommen. Bevorzugt aus ganzen Monaten:
// in Tages-/Wochenberichten laesst Apple kleine Werte weg, oft gerade die Loeschungen.
// null = Apple hat (noch) keine Installationen gemeldet.
export function loeschQuote(loesch: Record<string, number>, inst: Record<string, number>): number | null {
  const monate = Object.keys(inst).filter((k) => k.startsWith("MONTHLY:") && inst[k] > 0);
  let weg: number, rein: number;
  if (monate.length) {
    weg = monate.reduce((s, k) => s + (loesch[k] ?? 0), 0);
    rein = monate.reduce((s, k) => s + inst[k], 0);
  } else {
    weg = loeschungenSumme(loesch);
    rein = loeschungenSumme(inst);
  }
  return rein > 0 ? Math.min(1, weg / rein) : null;
}

// Gemessene Untergrenze: Apples Installationen minus Loeschungen, ohne Hochrechnung.
// Beide zaehlen nur Nutzer mit Analyse-Freigabe, darum "mindestens". Loeschungen aus
// der Zeit vor der ersten gemeldeten Installation bleiben weg - die Geraete dazu
// stecken nicht in der Installationssumme (Mahjong: August nur Loeschungen).
// null = Apple hat (noch) keine Installationen gemeldet.
export function iosMindestens(loesch: Record<string, number>, inst: Record<string, number>): number | null {
  const datum = (k: string) => k.slice(k.indexOf(":") + 1);
  const start = Object.keys(inst).filter((k) => inst[k] > 0).map(datum).sort()[0];
  if (!start) return null;
  const ab = Object.fromEntries(Object.entries(loesch).filter(([k]) => datum(k) >= start));
  return Math.max(0, loeschungenSumme(inst) - loeschungenSumme(ab));
}

// iOS-Downloads gesamt, exakt: Summe der Erst-Downloads (App Units) aus den
// Sales-Berichten - dieselbe Zahl wie in App Store Connect unter Verkaeufen.
// "laedt", solange ein Bericht fehlt, statt einer zu niedrigen Teilsumme.
export function iosDownloadsGesamt(z: Zustand, app: string, startJahr: number, jetzt: number): Metric {
  const auftraege = appleAuftraege(startJahr, jetzt, z.apple);
  if (auftraege.some((k) => !z.apple[k])) return { value: null, status: "not-configured", detail: "lädt" };
  const downloads = auftraege.reduce((s, k) => s + (z.apple[k]?.units?.[app] ?? 0), 0);
  return { value: downloads, status: "ok", detail: "Downloads" };
}

// iOS-Zelle "aktuell installiert": Erst-Downloads abzueglich der Loeschquote, sobald beides vollstaendig da ist.
export function iosAktuell(z: Zustand, app: string, startJahr: number, jetzt: number): Metric {
  const auftraege = appleAuftraege(startJahr, jetzt, z.apple);
  if (auftraege.some((k) => !z.apple[k])) return { value: null, status: "not-configured", detail: "lädt" };
  const a = z.analytik ?? leereAnalytik();
  const downloads = auftraege.reduce((s, k) => s + (z.apple[k]?.units?.[app] ?? 0), 0);
  // Bis Apple die Loeschungen liefert (Analytics-Berichte, kann Tage dauern), lieber
  // die Erst-Downloads zeigen - klar als "Downloads" beschriftet - als gar nichts.
  const hatBericht = Object.values(a.instanzen).some((i) => i.app === app && i.ids.length > 0);
  if (!hatBericht || offeneInstanzen(a, app).length) return { value: downloads, status: "ok", detail: "Downloads" };
  const quote = loeschQuote(a.loeschungen[app] ?? {}, a.installationen?.[app] ?? {});
  if (quote !== null) {
    // Mehr Geraete als Erst-Downloads kann es nicht geben (Apple zaehlt bei den
    // Installationen auch erneute Downloads), weniger als die Untergrenze auch nicht.
    const mind = Math.min(downloads, iosMindestens(a.loeschungen[app] ?? {}, a.installationen?.[app] ?? {}) ?? 0);
    return { value: Math.max(Math.round(downloads * (1 - quote)), mind), status: "ok", detail: "ca.", mind };
  }
  const weg = loeschungenSumme(a.loeschungen[app] ?? {});
  return { value: Math.max(0, downloads - weg), status: "ok", detail: "ca." };
}

// ---- Mitglieder (Supabase) ------------------------------------------------------

async function mitglieder(app: AppDef): Promise<Metric> {
  const cfg = app.membersEnv;
  const url = cfg && process.env[cfg.urlVar];
  const key = cfg && process.env[cfg.keyVar];
  if (!cfg || !url || !key) return NICHT_EINGERICHTET;
  try {
    const res = await fetch(`${url}/rest/v1/${cfg.table}?select=id`, {
      method: "HEAD",
      headers: { apikey: key, Authorization: `Bearer ${key}`, Prefer: "count=exact", Range: "0-0" },
    });
    if (!res.ok) return { value: null, status: "error", detail: `HTTP ${res.status}` };
    const n = Number(res.headers.get("content-range")?.split("/")[1]);
    return Number.isFinite(n) ? { value: n, status: "ok" } : { value: null, status: "error", detail: "keine Anzahl" };
  } catch (e) {
    return { value: null, status: "error", detail: fehlerText(e) };
  }
}

// ---- Ein Lauf --------------------------------------------------------------------

export async function einLauf(z: Zustand, jetzt = Date.now()): Promise<Zustand> {
  z.fehler = {};

  const play = playConfig();
  if (play) {
    try {
      const token = await googleToken(play.email, play.key);
      z.playDateien = await playListe(play.bucket, token);
      const bekannt = new Set(z.playDateien);
      for (const n of Object.keys(z.play)) if (!bekannt.has(n)) delete z.play[n];
      for (const name of playAuswahl(z.playDateien, z.play, jetzt)) {
        try { z.play[name] = await playDatei(play.bucket, name, token); }
        catch (e) { z.fehler[name] = fehlerText(e); }
      }
    } catch (e) {
      z.fehler.play = fehlerText(e);
    }
  } else {
    z.playDateien = [];
    z.play = {};
  }

  const apple = appleConfig();
  if (apple) {
    try {
      // Erst die Summe vollstaendig machen, dann die Tage fuer den Verlauf.
      const auftraege = appleAuftraege(apple.startYear, jetzt, z.apple);
      const auswahl = appleAuswahl(auftraege, z.apple, jetzt);
      if (auswahl.length < MAX_APPLE) {
        const extra = appleAuswahl(appleVerlaufAuftraege(jetzt).filter((k) => !auftraege.includes(k)), z.apple, jetzt, MAX_APPLE - auswahl.length);
        auswahl.push(...extra);
      }
      if (auswahl.length) {
        const jwt = await makeJwt(apple);
        for (const k of auswahl) {
          try { z.apple[k] = await appleBericht(apple, jwt, k); }
          catch (e) { z.fehler[k] = fehlerText(e); }
        }
      }
    } catch (e) {
      z.fehler.apple = fehlerText(e);
    }
    try { await analytikSchritt(z, apple, jetzt); }
    catch (e) { z.fehler["apple-analytics"] = fehlerText(e); }
  }

  for (const app of APPS) if (app.hasMembers) z.mitglieder[app.id] = await mitglieder(app);
  z.lauf = jetzt;
  return z;
}

// ---- Uebersicht fuer die Seite ---------------------------------------------------

// Kalendertag in Wien (JJJJ-MM-TT) - "gestern" soll sich nach der Uhr am Handy richten.
export const wienerTag = (jetzt: number) => new Date(jetzt).toLocaleDateString("sv-SE", { timeZone: "Europe/Vienna" });

const abstand = (m: Metric, alt: number | undefined): number | null =>
  m.status === "ok" && m.value !== null && alt !== undefined ? m.value - alt : null;

// Heutige Werte merken; jeder Lauf ueberschreibt, also gilt am Ende der letzte des Tages.
// Nur 40 Tage aufheben - der Zustand liegt als ein KV-Eintrag und soll klein bleiben.
export function merkeTag(z: Zustand, zeilen: Zeile[], heute: string): void {
  const tag: Record<string, Schnappschuss> = {};
  const ok = (m: Metric) => (m.status === "ok" && m.value !== null ? m.value : undefined);
  for (const r of zeilen) {
    if (r.neu) continue;
    const s: Schnappschuss = { i: ok(r.ios), ia: ok(r.ios) === undefined ? undefined : r.ios.detail, a: ok(r.android), ad: ok(r.android) === undefined ? undefined : "DL", m: ok(r.mitglieder) };
    if (s.i !== undefined || s.a !== undefined || s.m !== undefined) tag[r.id] = s;
  }
  const v = (z.verlauf ??= {});
  if (Object.keys(tag).length) v[heute] = tag;
  const grenze = tagMinus(heute, 40);
  for (const d of Object.keys(v)) if (d < grenze) delete v[d];
}

export function uebersicht(z: Zustand, jetzt = Date.now()): Uebersicht {
  const playKonfiguriert = !!playConfig();
  const appleKonf = appleConfig();
  const jePaket = playJePaket(z);
  const zahl = (n: number | null | undefined): Metric => (n == null ? NICHT_EINGERICHTET : { value: n, status: "ok" });

  // Ohne Dateiliste (Play nicht verbunden oder Abruf klemmt) bleibt es bei "einrichten".
  const androidZahl = (app: AppDef, n: number | null | undefined): Metric =>
    n == null && app.androidPackage && z.playDateien.length && !jePaket.has(app.androidPackage) ? NOCH_KEIN_BERICHT : zahl(n);

  const heute = wienerTag(jetzt);
  const gestern = z.verlauf?.[tagMinus(heute, 1)], vorWoche = z.verlauf?.[tagMinus(heute, 7)];
  const zeilen: Zeile[] = APPS.map((app) => {
    const p = app.androidPackage ? jePaket.get(app.androidPackage) : undefined;
    // Hauptzahlen: exakte Downloads. iosAktuell/androidAktuell nur als Zusatz.
    const ios = !app.stores.includes("ios") ? NICHT_IM_STORE
      : appleKonf && app.appleAppId ? iosDownloadsGesamt(z, app.appleAppId, appleKonf.startYear, jetzt) : NICHT_EINGERICHTET;
    const iosAkt = !app.stores.includes("ios") ? NICHT_IM_STORE
      : appleKonf && app.appleAppId ? iosAktuell(z, app.appleAppId, appleKonf.startYear, jetzt) : NICHT_EINGERICHTET;
    const android = !app.stores.includes("android") ? NICHT_IM_STORE : playKonfiguriert ? androidZahl(app, p?.installs) : NICHT_EINGERICHTET;
    const androidAkt = !app.stores.includes("android") ? NICHT_IM_STORE : playKonfiguriert ? androidZahl(app, p?.aktiv) : NICHT_EINGERICHTET;
    const mitglieder = app.hasMembers ? (z.mitglieder[app.id] ?? NICHT_EINGERICHTET) : KEINE_KONTEN;
    // iOS nur mit gleicher Art vergleichen - ein alter "ca."-Wert ist kein Download-Wert.
    const iosAlt = (s?: Record<string, Schnappschuss>) => (s?.[app.id]?.ia === ios.detail ? s?.[app.id]?.i : undefined);
    // Android-Downloads nur mit Schnappschuessen vergleichen, die schon Downloads waren (ad = "DL").
    const androidAlt = (s?: Record<string, Schnappschuss>) => (s?.[app.id]?.ad === "DL" ? s?.[app.id]?.a : undefined);
    return {
      id: app.id,
      name: app.name,
      ios,
      android,
      iosAktuell: iosAkt,
      androidAktuell: androidAkt,
      mitglieder,
      verlauf: {
        ios: { vortag: abstand(ios, iosAlt(gestern)), woche: abstand(ios, iosAlt(vorWoche)) },
        iosDownloads: appleKonf && app.appleAppId ? iosDownloads(z, app.appleAppId, jetzt) : undefined,
        android: app.androidPackage ? androidVerlauf(z, app.androidPackage) : undefined,
        androidNeu: { vortag: abstand(android, androidAlt(gestern)), woche: abstand(android, androidAlt(vorWoche)) },
        mitglieder: { vortag: abstand(mitglieder, gestern?.[app.id]?.m), woche: abstand(mitglieder, vorWoche?.[app.id]?.m) },
      },
    };
  });
  merkeTag(z, zeilen, heute);

  // Apps, die in einer Quelle auftauchen, aber in lib/apps.ts noch keinen Namen haben.
  const bekanntePakete = new Set(APPS.map((a) => a.androidPackage).filter(Boolean));
  for (const [paket, p] of jePaket) {
    if (bekanntePakete.has(paket)) continue;
    zeilen.push({ id: `play:${paket}`, name: paket, ios: NICHT_IM_STORE, android: zahl(p.installs), iosAktuell: NICHT_IM_STORE, androidAktuell: zahl(p.aktiv), mitglieder: KEINE_KONTEN, neu: true });
  }
  if (appleKonf) {
    const bekannteApple = new Set(APPS.map((a) => a.appleAppId).filter(Boolean));
    const titel = new Map<string, string>();
    for (const k of appleAuftraege(appleKonf.startYear, jetzt, z.apple)) {
      const b = z.apple[k];
      for (const [id, units] of Object.entries(b?.units ?? {})) {
        if (units > 0 && !bekannteApple.has(id) && !titel.has(id)) titel.set(id, b?.titel?.[id] ?? `Apple-ID ${id}`);
      }
    }
    for (const [id, name] of titel) {
      // Frueher stand hier trotz bekannter Apple-ID nur "einrichten" - die
      // Download-Zahl lag in den Berichten, wurde aber nicht angezeigt.
      zeilen.push({ id: `apple:${id}`, name, ios: iosDownloadsGesamt(z, id, appleKonf.startYear, jetzt), android: NICHT_EINGERICHTET, iosAktuell: iosAktuell(z, id, appleKonf.startYear, jetzt), androidAktuell: NICHT_EINGERICHTET, mitglieder: KEINE_KONTEN, neu: true });
    }
  }

  // Apple-Analytics-Probleme bleiben stehen, bis sie behoben sind (z.fehler gilt nur einen Lauf).
  const apfel = Object.entries(z.analytik?.anfragen ?? {}).filter(([, x]) => x.fehler).map(([id, x]) => `Apple-Löschungen ${id}: ${x.fehler}`);
  // Nur fehlende TAGESberichte zaehlen als Luecke: sie erscheinen bei Apple
  // erst 1-2 Tage spaeter, die Summe ist dann voruebergehend zu niedrig.
  // Ein 404 bei einem alten Monats-/Jahresbericht heisst dagegen: in diesem
  // Zeitraum gab es keine Verkaeufe (kein Bericht) - das ist vollstaendig.
  const appleFehlt = appleKonf ? appleAuftraege(appleKonf.startYear, jetzt, z.apple).some((k) => k.startsWith("DAILY:") && z.apple[k]?.fehlt) : false;
  const unvollstaendig = [...jePaket.values()].some((p) => !p.vollstaendig) || Object.keys(z.fehler).length > 0 || apfel.length > 0 || appleFehlt;
  // Gleiche Meldung fuer mehrere Apps nur einmal zeigen.
  const hinweise = [...new Set([...apfel.map((h) => h.replace(/^Apple-Löschungen \d+/, "Apple")), ...Object.entries(z.fehler).map(([k, v]) => `${k}: ${v}`)])];
  return { zeilen, stand: z.lauf || null, unvollstaendig, hinweise };
}
