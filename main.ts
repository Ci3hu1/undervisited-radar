// Undervisited Radar — rank the next Roblox breakout.
//
// Reads one snapshot from /input/<id>.in and writes {"ranked": [...]} to
// /output/<id>.out. A game breaks out when its visits reach 100,000 within
// the 30 days after the snapshot; only games under 25,000 visits may be
// picked, at most 10, strongest first. Fully deterministic: no randomness,
// no clock, no network. Runs in milliseconds on 240-340 games.
//
// Model (fitted on the 12 public practice snapshots, validated by the
// kit checker; see STRATEGY.md for the numbers):
//   * robust daily level: winsorize each day at 3x the median nonzero day,
//     level = mean of the last 3 nonzero winsorized days. This kills
//     one-day spikes, which never break out (0/82 in the dev set).
//   * robust log-linear growth slope r over the 14 days, shrunk by
//     nz/(nz+2) where nz is the number of nonzero days (a 3-day-old game's
//     slope is mostly launch noise). Games with <3 nonzero days get a
//     prior slope of 0.05.
//   * hard filters from the dev data: age > 60 days never breaks out
//     (0/855 eligible games), spike (max/median) >= 8 never breaks out.
//   * predicted future log-growth reff = -0.127 + 0.744*r + 0.055*drift
//     + 0.305*favShare + 0.018*(session/20), where drift is the week's
//     platform drift (median log ratio of last-3 to first-3 daily visits
//     across all games). Breakout probability P = Phi((reff - rNeeded)/0.06)
//     with rNeeded the growth rate whose 30-day exponential sum reaches
//     100,000 - visits from the current level.
//   * week gate: drift < -0.16 means a no-breakout week (dev no-breakout
//     weeks sit at -0.21..-0.24, quiet weeks at -0.05..-0.11) -> emit [].
//     Otherwise emit games with P >= 0.08, up to round(6 + 22*drift)
//     picks (viral weeks take all 10, quiet weeks take ~3-4).
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, basename } from "node:path";

// The grader mounts the case input at /input and the output at /output
// (docker/k8s drivers). Under the process driver (grade-local) the same
// mounts arrive as environment variables instead, so read them first and
// fall back to the literal paths.
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Standard normal CDF, Abramowitz-Stegun 7.1.26 (error < 1.5e-7):
// Phi(z) = 1 - (1/sqrt(2*pi)) * exp(-z^2/2) * (b1 t + ... + b5 t^5),
// t = 1 / (1 + 0.2316419 |z|), for z >= 0; mirrored for z < 0.
function phi(z: number): number {
  const ax = Math.abs(z);
  const t = 1 / (1 + 0.2316419 * ax);
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const upper = (Math.exp((-ax * ax) / 2) / Math.sqrt(2 * Math.PI)) * poly;
  const p = 1 - upper;
  return z >= 0 ? p : 1 - p;
}

// Sum_{t=1..30} exp(r*t), closed form.
function s30(r: number): number {
  if (Math.abs(r) < 1e-9) return 30;
  const er = Math.exp(r);
  return (er * (Math.exp(30 * r) - 1)) / (er - 1);
}

// Growth rate whose 30-day sum from `level` reaches `need` visits.
function rNeeded(need: number, level: number): number {
  if (level <= 0) return 9.9;
  const target = need / level;
  if (target <= 30) return -0.2;
  let lo = -0.2;
  let hi = 0.6;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (s30(mid) < target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

function logSlope(days: number[], wins: number[]): number {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < days.length; i++) {
    if (days[i] > 0) pts.push([i, Math.log(wins[i])]);
  }
  if (pts.length < 2) return 0;
  let mx = 0;
  let my = 0;
  for (const p of pts) {
    mx += p[0];
    my += p[1];
  }
  mx /= pts.length;
  my /= pts.length;
  let den = 0;
  let num = 0;
  for (const p of pts) {
    den += (p[0] - mx) * (p[0] - mx);
    num += (p[0] - mx) * (p[1] - my);
  }
  return den === 0 ? 0 : num / den;
}

function idNum(id: string): number {
  const n = parseInt(id.slice(1), 10);
  return Number.isFinite(n) ? n : 0;
}

function main(): void {
  let inPath: string;
  let outPath: string;
  if (process.argv.length >= 4) {
    // Local testing only: node main.ts <input> <output>.
    inPath = process.argv[2];
    outPath = process.argv[3];
  } else {
    const files = existsSync(INPUT_DIR)
      ? readdirSync(INPUT_DIR).filter((f) => f.endsWith(".in")).sort()
      : [];
    if (files.length === 0) {
      process.stderr.write(`no .in file in ${INPUT_DIR}\n`);
      process.exit(1);
    }
    const name = files[0];
    inPath = join(INPUT_DIR, name);
    outPath = join(OUTPUT_DIR, basename(name, ".in") + ".out");
  }

  const snap = JSON.parse(readFileSync(inPath, "utf8"));
  const games: any[] = Array.isArray(snap.games) ? snap.games : [];

  // Week kind from platform-wide drift: median log(last-3 / first-3).
  const ratios: number[] = [];
  for (const g of games) {
    const d: number[] = Array.isArray(g.daily_visits) ? g.daily_visits : [];
    if (d.length < 3) continue;
    let a = 0;
    let b = 0;
    for (let i = 0; i < 3; i++) a += d[i];
    for (let i = d.length - 3; i < d.length; i++) b += d[i];
    if (a > 0 && b > 0) ratios.push(Math.log(b / a));
  }
  const drift = median(ratios);

  const scored: Array<{ p: number; id: string }> = [];
  for (const g of games) {
    const visits = Number(g.visits) || 0;
    if (visits >= 25000) continue;
    const d: number[] = Array.isArray(g.daily_visits) ? g.daily_visits : [];
    const nzVals: number[] = [];
    for (const v of d) if (v > 0) nzVals.push(v);
    if (nzVals.length === 0) continue;
    const med = median(nzVals);
    if (med <= 0) continue;
    const cap = 3 * med;
    const wins = d.map((v) => Math.min(v, cap));
    const r = logSlope(d, wins);
    const nz = nzVals.length;
    // Level: mean of the last 3 nonzero winsorized days.
    let lvlSum = 0;
    let lvlN = 0;
    for (let i = d.length - 1; i >= 0 && lvlN < 3; i--) {
      if (d[i] > 0) {
        lvlSum += wins[i];
        lvlN++;
      }
    }
    const level = lvlN === 0 ? 0 : lvlSum / lvlN;
    if (level <= 0) continue;
    let mx = 0;
    for (const v of d) if (v > mx) mx = v;
    const spike = mx / med;
    const age = typeof g.days_since_release === "number" ? g.days_since_release : 60;
    if (age > 60 || spike >= 8) continue;
    const rUsed = nz >= 3 ? r * (nz / (nz + 2)) : 0.05;
    const fav = (Number(g.favorites) || 0) / Math.max(visits, 1);
    const sess = Number(g.avg_session_min) || 0;
    const reff = -0.127 + 0.744 * rUsed + 0.055 * drift + 0.305 * fav + 0.018 * (sess / 20);
    const rn = rNeeded(100000 - visits, level);
    const p = phi((reff - rn) / 0.06);
    scored.push({ p, id: String(g.id) });
  }

  let ranked: string[] = [];
  if (drift >= -0.16) {
    scored.sort((a, b) => (b.p - a.p) || (idNum(a.id) - idNum(b.id)) || (a.id < b.id ? -1 : 1));
    const target = Math.max(1, Math.min(10, Math.round(6 + 22 * drift)));
    for (const s of scored) {
      if (ranked.length >= target) break;
      if (s.p >= 0.08) ranked.push(s.id);
    }
  }

  const outDir = outPath.slice(0, outPath.lastIndexOf("/")) || ".";
  mkdirSync(outDir, { recursive: true });
  writeFileSync(outPath, JSON.stringify({ ranked }) + "\n", "utf8");
}

main();
