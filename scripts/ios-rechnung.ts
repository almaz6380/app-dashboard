// Rechnet die iOS-Zelle je App mit denselben Funktionen wie der Worker nach und
// zeigt jeden Baustein einzeln - zum Vergleichen mit App Store Connect.
// Liest nur die Zustandsdatei aus KV (siehe .github/workflows/diagnose.yml).
import { readFileSync } from "node:fs";

import { APPS } from "../lib/apps";
import { appleAuftraege, iosAktuell, iosDownloadsGesamt, iosMindestens, leereAnalytik, loeschQuote, loeschungenSumme, offeneInstanzen, type Zustand } from "../worker/sammeln";

const z = JSON.parse(readFileSync(process.argv[2], "utf8")) as Zustand;
const jetzt = z.lauf ?? Date.now();
// Wie readConfig in lib/appstore.ts.
const startJahr = Number(process.env.APPSTORE_START_YEAR) || new Date(jetzt).getFullYear() - 2;
const auftraege = appleAuftraege(startJahr, jetzt, z.apple ?? {});
const a = z.analytik ?? leereAnalytik();

const fehlend = auftraege.filter((k) => !z.apple?.[k] || z.apple[k].fehlt);
console.log(`\niOS-Rechnung je App (Stand ${new Date(jetzt).toISOString().slice(0, 16).replace("T", " ")} UTC, Sales ab ${startJahr})`);
console.log(`  Sales-Berichte ohne Daten: ${fehlend.join(", ") || "keine"}`);

const reihe = (tage: Record<string, number>, gran: string) =>
  Object.entries(tage).filter(([k]) => k.startsWith(`${gran}:`)).sort().map(([k, n]) => `${k.slice(gran.length + 1)}=${n}`).join(", ") || "-";

for (const app of APPS) {
  const id = app.appleAppId;
  if (!id) continue;
  console.log(`\n== ${app.name} (${id})`);

  // 1. Erst-Downloads: Jahre und Monate einzeln, Tagesberichte je Monat zusammengefasst.
  const teile = new Map<string, { n: number; von: string; bis: string }>();
  let downloads = 0;
  for (const k of auftraege) {
    const n = z.apple?.[k]?.units?.[id] ?? 0;
    downloads += n;
    const [gran, datum] = k.split(":");
    const name = gran === "DAILY" ? `Tage ${datum.slice(0, 7)}` : datum;
    const t = teile.get(name) ?? { n: 0, von: datum, bis: datum };
    teile.set(name, { n: t.n + n, von: t.von, bis: datum });
  }
  console.log(`  Erst-Downloads (Sales): ${downloads}`);
  for (const [name, t] of teile) if (t.n) console.log(`    ${name}${name.startsWith("Tage") ? ` (${t.von.slice(8)}.-${t.bis.slice(8)}.)` : ""}: ${t.n}`);

  // 2. Analytics: nur Nutzer mit Analyse-Freigabe.
  const inst = a.installationen?.[id] ?? {}, loesch = a.loeschungen[id] ?? {};
  for (const gran of ["MONTHLY", "WEEKLY", "DAILY"]) {
    console.log(`  Analytics ${gran}: Installationen ${reihe(inst, gran)}`);
    console.log(`  Analytics ${gran}: Loeschungen    ${reihe(loesch, gran)}`);
  }

  // 3. Quote, wie loeschQuote sie bildet.
  const monate = Object.keys(inst).filter((k) => k.startsWith("MONTHLY:") && inst[k] > 0).sort();
  const weg = monate.length ? monate.reduce((s, k) => s + (loesch[k] ?? 0), 0) : loeschungenSumme(loesch);
  const rein = monate.length ? monate.reduce((s, k) => s + inst[k], 0) : loeschungenSumme(inst);
  const quote = loeschQuote(loesch, inst);
  console.log(
    quote === null
      ? `  Loeschquote: keine (Apple hat keine Installationen gemeldet)`
      : `  Loeschquote: ${weg} / ${rein} = ${quote.toFixed(3)} (${monate.length ? `Monate ${monate.map((k) => k.slice(8, 15)).join(", ")}` : "Wochen und Tage"})`,
  );
  const mind = iosMindestens(loesch, inst);
  if (mind !== null) console.log(`  Mindestens (Installationen - Loeschungen, ohne Hochrechnung): ${mind}`);
  const offen = offeneInstanzen(a, id).length;
  if (offen) console.log(`  ${offen} Analytics-Instanzen noch nicht ausgewertet`);

  // 4. Was das Dashboard daraus macht: Hauptzahl = exakte Downloads,
  //    die Schaetzung "aktuell installiert" nur noch als Zusatz.
  const d = iosDownloadsGesamt(z, id, startJahr, jetzt);
  console.log(`  Dashboard Downloads (exakt): ${d.value ?? "-"} ${d.detail ?? ""}`.trimEnd());
  const m = iosAktuell(z, id, startJahr, jetzt);
  console.log(`  Dashboard aktuell ca.: ${m.value ?? "-"} ${m.detail ?? ""}`.trimEnd() + (m.mind == null ? "" : `, mind. ${m.mind}`) + (quote !== null && m.detail === "ca." ? `  (= ${downloads} x (1 - ${quote.toFixed(3)}))` : ""));
}
