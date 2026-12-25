// Reine Logik aus worker/sammeln.ts, ohne Netz. Ausfuehren: npm run test:worker
import { test } from "node:test";
import assert from "node:assert/strict";
import { playAuswahl, playJePaket, appleAuftraege, appleAuswahl, uebersicht, leererZustand, loeschungenAus, loeschungenMerken, loeschungenSumme, loeschQuote, iosMindestens, ereignisseAus, iosAktuell, iosDownloadsGesamt, leereAnalytik, androidVerlauf, aktivTage, iosDownloads, appleVerlaufAuftraege, wienerTag } from "./sammeln";
import { werteJeTag } from "../lib/googleplay";

const datei = (paket: string, monat: string) => `stats/installs/installs_${paket}_${monat}_overview.csv`;
const JETZT = Date.UTC(2026, 8, 30, 12); // 30.09.2026

test("playAuswahl: erst fehlende (neueste zuerst), dann veraenderliche Monate, gedeckelt", () => {
  const dateien = ["202607", "202608", "202609"].map((m) => datei("at.x", m)).concat(datei("at.y", "202609"));
  const alt = JETZT - 4 * 3600_000;
  const play = { [datei("at.x", "202607")]: { installs: 1, deinst: 0, aktiv: 1, geholt: alt }, [datei("at.x", "202608")]: { installs: 1, deinst: 0, aktiv: 1, geholt: alt } };
  const wahl = playAuswahl(dateien.sort(), play, JETZT, 3);
  assert.deepEqual(wahl, [datei("at.y", "202609"), datei("at.x", "202609"), datei("at.x", "202608")]);
  // Juli ist abgeschlossen und wird nie wieder geholt.
  assert.ok(!playAuswahl(dateien.sort(), play, JETZT, 10).includes(datei("at.x", "202607")));
});

test("playJePaket: Installationen summiert, aktiv aus juengstem Monat, Luecke = unvollstaendig", () => {
  const z = leererZustand();
  z.playDateien = [datei("at.x", "202608"), datei("at.x", "202609"), datei("at.y", "202609")];
  z.play[datei("at.x", "202608")] = { installs: 10, deinst: 1, aktiv: 7, geholt: 1 };
  z.play[datei("at.x", "202609")] = { installs: 5, deinst: 0, aktiv: 9, geholt: 1 };
  const p = playJePaket(z);
  assert.deepEqual(p.get("at.x"), { installs: 15, aktiv: 9, vollstaendig: true });
  assert.equal(p.get("at.y")?.vollstaendig, false);
});

test("appleAuftraege: Jahre, Monate, Tage; fehlender Vormonat wird durch Tage ersetzt", () => {
  const a = appleAuftraege(2025, JETZT, {});
  assert.ok(a.includes("YEARLY:2025") && a.includes("MONTHLY:2026-08") && a.includes("DAILY:2026-09-29"));
  assert.ok(!a.includes("DAILY:2026-09-30") && !a.includes("DAILY:2026-08-31"));
  const mitLuecke = appleAuftraege(2025, JETZT, { "MONTHLY:2026-08": { fehlt: true, geholt: JETZT } });
  assert.ok(mitLuecke.includes("DAILY:2026-08-31") && mitLuecke.includes("DAILY:2026-08-01"));
  // Frisch als fehlend markiert -> nicht sofort wieder holen.
  assert.ok(!appleAuswahl(mitLuecke, { "MONTHLY:2026-08": { fehlt: true, geholt: JETZT } }, JETZT, 100).includes("MONTHLY:2026-08"));
});

test("Jahreswechsel: ohne Jahresbericht zaehlen Monate und Dezembertage des Vorjahrs weiter", () => {
  const app = "a1";
  const silvester = Date.UTC(2026, 11, 31, 12), neujahr = Date.UTC(2027, 0, 1, 12);
  const z = leererZustand();
  for (const k of appleAuftraege(2025, silvester, {})) z.apple[k] = { units: { [app]: 1 }, geholt: 1 };
  z.apple["YEARLY:2025"] = { fehlt: true, geholt: 1 }; // Jahr ohne Verkaeufe
  assert.equal(iosDownloadsGesamt(z, app, 2025, silvester).value, 11 + 30);
  // Neujahr, noch nichts abgefragt: "laedt" statt einer falschen Zahl.
  assert.equal(iosDownloadsGesamt(z, app, 2025, neujahr).detail, "lädt");
  // Jahres- und Dezemberbericht noch 404, der 31.12. ist da: nichts geht verloren.
  z.apple["YEARLY:2026"] = { fehlt: true, geholt: 1 };
  z.apple["MONTHLY:2026-12"] = { fehlt: true, geholt: 1 };
  z.apple["DAILY:2026-12-31"] = { units: { [app]: 1 }, geholt: 1 };
  assert.equal(iosDownloadsGesamt(z, app, 2025, neujahr).value, 11 + 31);
  // Dezemberbericht ersetzt die Tage, der Jahresbericht die Monate - nie doppelt.
  z.apple["MONTHLY:2026-12"] = { units: { [app]: 31 }, geholt: 1 };
  assert.equal(iosDownloadsGesamt(z, app, 2025, neujahr).value, 11 + 31);
  z.apple["YEARLY:2026"] = { units: { [app]: 42 }, geholt: 1 };
  assert.equal(iosDownloadsGesamt(z, app, 2025, neujahr).value, 42);
  // Heute (Dezember 2026) keine Zusatzabrufe fuer das leere Jahr 2025.
  assert.ok(!appleAuftraege(2025, silvester, z.apple).some((k) => k.startsWith("MONTHLY:2025")));
});

test("uebersicht: bekannte Apps mit Android-Zahl, unbekanntes Paket als neu", () => {
  process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: "a@b", private_key: "x" });
  process.env.GOOGLE_PLAY_BUCKET = "gs://pubsite_prod_rev_1";
  const z = leererZustand();
  z.playDateien = [datei("at.gallab.swaply", "202609"), datei("com.unbekannt", "202609")];
  z.play[datei("at.gallab.swaply", "202609")] = { installs: 40, deinst: 3, aktiv: 31, geholt: 1 };
  z.play[datei("com.unbekannt", "202609")] = { installs: 2, deinst: 0, aktiv: 2, geholt: 1 };
  z.lauf = JETZT;
  const u = uebersicht(z, JETZT);
  // Hauptzahl = exakte Downloads (40 Installationen), aktiv (31) nur als Zusatz.
  assert.equal(u.zeilen.find((r) => r.id === "swaply")?.android.value, 40);
  assert.equal(u.zeilen.find((r) => r.id === "swaply")?.androidAktuell.value, 31);
  assert.equal(u.zeilen.find((r) => r.id === "mahjong")?.mitglieder.detail, "keine Konten");
  assert.equal(u.zeilen.find((r) => r.id === "play:com.unbekannt")?.neu, true);
  assert.equal(u.unvollstaendig, false);
});

const TSV = [
  "Date\tApp Name\tApp Apple Identifier\tEvent\tDownload Type\tTerritory\tCounts\tUnique Devices",
  "2026-09-28\tSwaply\t6787695557\tInstall\tFirst-time download\tAT\t5\t5",
  "2026-09-28\tSwaply\t6787695557\tDelete\t\tAT\t2\t2",
  "2026-09-28\tSwaply\t6787695557\tDelete\t\tDE\t1\t1",
  "2026-09-29\tSwaply\t6787695557\tDelete\t\tAT\t3\t3",
].join("\n");

test("loeschungenAus: nur Delete-Zeilen, je App und Tag summiert", () => {
  assert.deepEqual(loeschungenAus(TSV, "x"), { "6787695557": { "DAILY:2026-09-28": 3, "DAILY:2026-09-29": 3 } });
  assert.throws(() => loeschungenAus("A\tB\n1\t2", "x"), /Spalten unbekannt/);
});

test("loeschungenMerken: gleicher Tag aus Snapshot und laufender Anforderung zaehlt einmal", () => {
  const a = leereAnalytik();
  loeschungenMerken(a, loeschungenAus(TSV, "x"));
  loeschungenMerken(a, loeschungenAus(TSV, "x"));
  assert.deepEqual(a.loeschungen["6787695557"], { "DAILY:2026-09-28": 3, "DAILY:2026-09-29": 3 });
});

test("iosAktuell: Erst-Downloads minus Loeschungen, erst wenn alles geladen ist", () => {
  const app = "6787695557";
  const z = leererZustand();
  const auftraege = appleAuftraege(2026, JETZT, {});
  for (const k of auftraege) z.apple[k] = { units: { [app]: 2 }, geholt: 1 };
  // Ohne Loeschungen: vorerst die Downloads, als solche beschriftet.
  assert.deepEqual(iosAktuell(z, app, 2026, JETZT), { value: auftraege.length * 2, status: "ok", detail: "Downloads" });
  z.analytik!.instanzen.r1 = { app, ids: ["i1", "i2"], geholt: 1 };
  z.analytik!.erledigt.i1 = 1;
  assert.equal(iosAktuell(z, app, 2026, JETZT).detail, "Downloads");
  z.analytik!.erledigt.i2 = 1;
  loeschungenMerken(z.analytik!, loeschungenAus(TSV, app));
  const m = iosAktuell(z, app, 2026, JETZT);
  assert.equal(m.value, auftraege.length * 2 - 6);
  assert.equal(m.status, "ok");
  // Mit Apples Installationen: Loeschquote auf alle Downloads hochrechnen.
  z.analytik!.installationen![app] = { "MONTHLY:2026-09-01": 12 };
  z.analytik!.loeschungen[app]["MONTHLY:2026-09-01"] = 4;
  assert.equal(iosAktuell(z, app, 2026, JETZT).value, Math.round(auftraege.length * 2 * (2 / 3)));
  // Ein fehlender Sales-Bericht -> noch keine Zahl statt einer zu niedrigen.
  delete z.apple[auftraege[0]];
  assert.equal(iosAktuell(z, app, 2026, JETZT).detail, "lädt");
});

test("uebersicht: Android ohne Play-Bericht heisst 'noch kein Bericht', nicht 'einrichten'", () => {
  process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: "x", private_key: "y" });
  process.env.GOOGLE_PLAY_BUCKET = "b";
  const z = leererZustand();
  const oddini = () => uebersicht(z, JETZT).zeilen.find((r) => r.id === "oddini")!.android;
  assert.equal(oddini().detail, undefined); // keine Dateiliste -> "einrichten"
  z.playDateien = [datei("at.gallab.swaply", "202609")];
  assert.equal(oddini().detail, "noch kein Bericht");
  z.playDateien.push(datei("at.gallab.oddini", "202609"));
  z.play[datei("at.gallab.oddini", "202609")] = { installs: 4, deinst: 0, aktiv: 4, geholt: 1 };
  assert.deepEqual(oddini(), { value: 4, status: "ok" });
  delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON; delete process.env.GOOGLE_PLAY_BUCKET;
});

test("iosDownloadsGesamt: exakte Erst-Downloads aus allen Berichten, keine Schaetzung", () => {
  const app = "6787695557";
  const z = leererZustand();
  const auftraege = appleAuftraege(2026, JETZT, {});
  for (const k of auftraege) z.apple[k] = { units: { [app]: 3 }, geholt: 1 };
  // Reine Summe der Sales-Berichte - Loeschungen/Analytics aendern daran nichts.
  assert.deepEqual(iosDownloadsGesamt(z, app, 2026, JETZT), { value: auftraege.length * 3, status: "ok", detail: "Downloads" });
  assert.deepEqual(iosDownloadsGesamt(z, "unbekannt", 2026, JETZT), { value: 0, status: "ok", detail: "Downloads" });
  // Fehlt ein Bericht, gibt es keine (zu niedrige) Zahl, sondern "laedt".
  delete z.apple[auftraege[0]];
  assert.equal(iosDownloadsGesamt(z, app, 2026, JETZT).detail, "lädt");
  // In der Uebersicht ist das die iOS-Hauptzahl, die Schaetzung nur Zusatz.
  for (const k of auftraege) z.apple[k] = { units: { [app]: 3 }, geholt: 1 };
  process.env.APPSTORE_ISSUER_ID = "i"; process.env.APPSTORE_KEY_ID = "k"; process.env.APPSTORE_PRIVATE_KEY = "p"; process.env.APPSTORE_VENDOR_NUMBER = "v"; process.env.APPSTORE_START_YEAR = "2026";
  const u = uebersicht(z, JETZT);
  assert.equal(u.zeilen.find((r) => r.id === "swaply")?.ios.value, auftraege.length * 3);
  delete process.env.APPSTORE_ISSUER_ID; delete process.env.APPSTORE_KEY_ID; delete process.env.APPSTORE_PRIVATE_KEY; delete process.env.APPSTORE_VENDOR_NUMBER; delete process.env.APPSTORE_START_YEAR;
});

test("loeschungenSumme: Monat vor Woche vor Tag, nichts doppelt (echte Mahjong-Daten vom 05.10.)", () => {
  // Snapshot: Monate Aug + Sep, Wochen 10.08., 31.08., 21.09. - alle von Monaten abgedeckt.
  const tage = { "MONTHLY:2026-08-01": 7, "MONTHLY:2026-09-01": 5, "WEEKLY:2026-08-10": 2, "WEEKLY:2026-08-31": 2, "WEEKLY:2026-09-21": 3 };
  assert.equal(loeschungenSumme(tage), 12);
  // Oktober hat noch keinen Monat: Woche zaehlt, Tag in der Woche nicht, Tag danach schon.
  assert.equal(loeschungenSumme({ ...tage, "WEEKLY:2026-10-05": 2, "DAILY:2026-10-06": 1, "DAILY:2026-10-13": 4 }), 18);
});

test("werteJeTag: aktive Geraete je Datum, leere Zellen fehlen", () => {
  const csv = "Date,Package Name,Active Device Installs\n2026-10-01,at.x,10\n2026-10-02,at.x,\n2026-10-03,at.x,12";
  assert.deepEqual(werteJeTag(csv, "Active Device Installs"), { "2026-10-01": 10, "2026-10-03": 12 });
});

test("androidVerlauf: Vortag und 7 Tage ueber die Monatsgrenze, juengster Google-Tag zaehlt", () => {
  const z = leererZustand();
  z.playDateien = [datei("at.x", "202609"), datei("at.x", "202610")];
  z.play[datei("at.x", "202609")] = { installs: 0, deinst: 0, aktiv: 20, geholt: 1, tage: { "2026-09-27": 20 } };
  z.play[datei("at.x", "202610")] = { installs: 0, deinst: 0, aktiv: 25, geholt: 1, tage: { "2026-10-03": 23, "2026-10-04": 25 } };
  assert.deepEqual(androidVerlauf(z, "at.x"), { vortag: 2, woche: 5, datum: "2026-10-04" });
  // Alte Datei ohne Tage: kein Vergleich, kein Absturz.
  delete z.play[datei("at.x", "202610")].tage;
  assert.deepEqual(androidVerlauf(z, "at.x"), { vortag: null, woche: null, datum: "2026-09-27" });
});

test("iosDownloads: gestern und 7 Tage aus Tagesberichten, null solange einer fehlt", () => {
  const z = leererZustand();
  const tage = appleVerlaufAuftraege(JETZT);
  assert.equal(tage[6], "DAILY:2026-09-29");
  for (const k of tage) z.apple[k] = { units: { a1: 2 }, geholt: 1 };
  assert.deepEqual(iosDownloads(z, "a1", JETZT), { gestern: 2, woche: 14 });
  assert.deepEqual(iosDownloads(z, "andere", JETZT), { gestern: 0, woche: 0 });
  z.apple[tage[0]] = { fehlt: true, geholt: 1 };
  assert.deepEqual(iosDownloads(z, "a1", JETZT), { gestern: 2, woche: null });
});

test("Tages-Schnappschuss: Vergleich zu gestern, iOS nur bei gleicher Art, 40 Tage", () => {
  delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  const z = leererZustand();
  z.mitglieder.wellbooked = { value: 100, status: "ok" };
  z.verlauf = { "2026-09-29": { wellbooked: { m: 97 } }, "2026-08-01": { wellbooked: { m: 1 } } };
  const u = uebersicht(z, JETZT);
  const w = u.zeilen.find((r) => r.id === "wellbooked")!;
  assert.deepEqual(w.verlauf?.mitglieder, { vortag: 3, woche: null });
  assert.equal(z.verlauf["2026-09-30"].wellbooked.m, 100);
  assert.ok(!z.verlauf["2026-08-01"], "aelter als 40 Tage wird geloescht");
  assert.equal(wienerTag(Date.UTC(2026, 9, 29, 23, 30)), "2026-10-30");
});

test("loeschQuote: aus ganzen Monaten (echte Mahjong-Daten vom 06.11.: 155 Downloads)", () => {
  const loesch = { "MONTHLY:2026-08-01": 7, "MONTHLY:2026-09-01": 5, "MONTHLY:2026-10-01": 13, "WEEKLY:2026-10-19": 4, "DAILY:2026-10-21": 1 };
  const inst = { "MONTHLY:2026-09-01": 17, "MONTHLY:2026-10-01": 33, "WEEKLY:2026-10-19": 8, "DAILY:2026-10-21": 4 };
  // August hat keine Installationszahl und zaehlt darum nicht mit: 18 / 50.
  assert.equal(loeschQuote(loesch, inst), 0.36);
  assert.equal(Math.round(155 * (1 - loeschQuote(loesch, inst)!)), 99);
  // Ohne Monate: Wochen/Tage wie bei loeschungenSumme. Ohne Installationen: null.
  assert.equal(loeschQuote({ "WEEKLY:2026-10-26": 3 }, { "WEEKLY:2026-10-26": 17, "DAILY:2026-10-27": 3 }), 3 / 17);
  assert.equal(loeschQuote({ "MONTHLY:2026-10-01": 5 }, {}), null);
  assert.deepEqual(ereignisseAus(TSV, "x", "DAILY", "install"), { "6787695557": { "DAILY:2026-09-28": 5 } });
});

test("aktivTage: unfertiger letzter Google-Tag (0 nach 59) zaehlt nicht, echte 0 schon", () => {
  const z = leererZustand();
  z.playDateien = [datei("at.x", "202610"), datei("at.x", "202611"), datei("at.y", "202611")];
  z.play[datei("at.x", "202610")] = { installs: 0, deinst: 0, aktiv: 34, geholt: 1, tage: { "2026-10-31": 34 } };
  // Echte Mahjong-Zeilen vom 20.11.: 13.11.=54, 14.11.=59, 15.11.=0 (unfertig).
  z.play[datei("at.x", "202611")] = { installs: 0, deinst: 0, aktiv: 0, geholt: 1, tage: { "2026-11-07": 60, "2026-11-13": 54, "2026-11-14": 59, "2026-11-15": 0 } };
  assert.equal(playJePaket(z).get("at.x")?.aktiv, 59);
  assert.deepEqual(androidVerlauf(z, "at.x"), { vortag: 5, woche: -1, datum: "2026-11-14" });
  // Monatsanfang: die 0 steht allein in der neuen Datei, der Vortag im alten Monat.
  z.play[datei("at.x", "202611")] = { installs: 0, deinst: 0, aktiv: 0, geholt: 1, tage: { "2026-11-01": 0 } };
  assert.equal(playJePaket(z).get("at.x")?.aktiv, 34);
  // Zwei Tage 0 hintereinander: die App ist wirklich nirgends mehr installiert.
  z.play[datei("at.y", "202611")] = { installs: 1, deinst: 1, aktiv: 0, geholt: 1, tage: { "2026-11-13": 1, "2026-11-14": 0, "2026-11-15": 0 } };
  assert.equal(playJePaket(z).get("at.y")?.aktiv, 0);
  assert.equal(Object.keys(aktivTage(z, "at.y")).length, 3);
});

test("iosMindestens: Installationen minus Loeschungen ohne Hochrechnung (echte Mahjong-Daten vom 30.11.)", () => {
  const inst = { "MONTHLY:2026-09-01": 17, "MONTHLY:2026-10-01": 33, "WEEKLY:2026-10-19": 8, "DAILY:2026-10-21": 4, "WEEKLY:2026-11-02": 9, "WEEKLY:2026-11-09": 11,
    "DAILY:2026-11-11": 5, "WEEKLY:2026-11-16": 18, "DAILY:2026-11-18": 7, "DAILY:2026-11-19": 6, "DAILY:2026-11-26": 8, "DAILY:2026-11-28": 8, "DAILY:2026-11-29": 9 };
  const loesch = { "WEEKLY:2026-08-10": 2, "WEEKLY:2026-08-31": 2, "WEEKLY:2026-09-21": 3, "MONTHLY:2026-09-01": 5, "MONTHLY:2026-08-01": 7, "WEEKLY:2026-10-05": 2,
    "DAILY:2026-10-21": 1, "WEEKLY:2026-10-12": 3, "WEEKLY:2026-10-19": 4, "MONTHLY:2026-10-01": 13, "WEEKLY:2026-11-02": 5, "DAILY:2026-11-18": 1, "DAILY:2026-11-26": 2,
    "WEEKLY:2026-11-16": 3, "DAILY:2026-11-28": 3, "DAILY:2026-11-29": 4 };
  // 113 Installationen ab September, 35 Loeschungen ab September; die 7 vom August zaehlen nicht.
  assert.equal(iosMindestens(loesch, inst), 78);
  assert.equal(iosMindestens(loesch, {}), null);
  assert.equal(iosMindestens({ "MONTHLY:2026-10-01": 9 }, { "MONTHLY:2026-10-01": 4 }), 0);
});
