/** Version priors for unranked models (owner directive 2026-11-29, 15:04 EAT:
 * "assume that every new model comes out better than its predecessor model
 * thus glm-5.4 should always outrank glm-5.3 and so forth for other unranked
 * models").
 *
 * A family no board and no recorded score names can still be ranked when an
 * OLDER version of the SAME series carries a score: the unscored model
 * inherits that score plus a bump, so a newer version always outranks its
 * predecessor and an older sibling always sits below its scored successor.
 * This is a declared policy, not a measurement — every prior is marked
 * `version-prior` and names its anchor, and the day any board scores the
 * family the real number replaces it.
 *
 * A SERIES is the family with its version numbers removed, variant suffix
 * kept: glm-5.4 and glm-5.3 are series "glm"; glm-5.3-flash is series
 * "glmflash" and inherits only from other flash models. Region, dating and
 * tier suffixes (-sg, -202605, -free) are part of the series too, exactly as
 * the exact-match scorer already treats them: a neighbouring name borrows
 * nothing. No digits in the name means no version means no prior.
 */

import { TABLE } from "./chains.js";
import { familyKeys, intelligenceFor, RECORDED_INTELLIGENCE, RECORDED_MODELS } from "./intelligence.js";

// One prior step on the index scale (scores run ~5–60). Large enough that a
// newer version is strictly above its predecessor, small enough that a prior
// never leapfrogs a genuinely different model.
export const PRIOR_BUMP = 0.5;

const round1 = (v) => Math.round(v * 10) / 10;

/** One id's name split into word tokens, letter→digit boundaries included:
 * "qwen3.8-flash" → qwen, 3, 8, flash. Separators and case are noise.
 * `canonical` first applies the scorer's own two spelling rules — a dated
 * build suffix is the same model, and glm-5p3 is glm-5.3 with the dot
 * spelled as a p — so one model lands in one series however a seller
 * writes it. */
function canonical(segment) {
  return String(segment).toLowerCase().trim()
    .replace(/[ _-]\d{4}$/, "")
    .replace(/(\d)p(\d)/g, "$1.$2");
}

function splitTokens(segment) {
  const tokens = [];
  for (const raw of String(segment).toLowerCase().split(/[-_.\s]+/)) {
    for (const part of raw.match(/[a-z]+|\d+/g) || []) tokens.push(part);
  }
  return tokens;
}

/** A family id's series and version: the tokens before the first number are
 * the base, the run of numbers from there is the version, and what follows is
 * the variant — series is base + variant with the version removed. `null`
 * when the id has no version to order by (or no name left after removing it).
 * `cmpVersion` orders two versions elementwise, missing positions as 0:
 * 5.4 > 5.3 > 5; 6 > 5.6; 3 > 2.8. */
export function parseSeries(feedId) {
  const parts = String(feedId).toLowerCase().trim().split("/").filter(Boolean);
  const tokens = splitTokens(canonical(parts[parts.length - 1] ?? ""));
  const firstNum = tokens.findIndex(t => /^\d+$/.test(t));
  if (firstNum === -1) return null;
  let end = firstNum;
  while (end + 1 < tokens.length && /^\d+$/.test(tokens[end + 1])) end += 1;
  const version = tokens.slice(firstNum, end + 1).map(Number);
  const series = [...tokens.slice(0, firstNum), ...tokens.slice(end + 1)].join("");
  return series && version.length ? { series, version } : null;
}

export function cmpVersion(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const av = a[i] ?? 0, bv = b[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

/** Priors for the families the chain is about to rank. The anchor universe is
 * every name that carries a score the scorer can resolve — the feed's own
 * scored ids, the board's raw model names, the recorded ids — grouped by
 * series and ordered by version. Ascending, an unscored family takes the
 * nearest score below it plus the bump (and becomes the anchor for the next
 * one up, so a series orders monotonically); descending, a family the
 * ascending pass could not place takes the nearest score above it minus the
 * bump. A series with no scored member at all gets nothing: a
 * missing score stays a gap rather than a guess. */
export function versionPriors(feedIds, { board = null, recorded = RECORDED_INTELLIGENCE } = {}) {
  const originals = [];
  for (const id of feedIds) if (typeof id === "string" && id.trim()) originals.push(id);
  for (const row of board?.scored || []) {
    for (const name of [row?.model, row?.name]) {
      if (typeof name === "string" && name.trim()) originals.push(name);
    }
  }
  for (const [name] of RECORDED_MODELS) originals.push(name);

  const seen = new Set();
  const groups = new Map();
  for (const original of originals) {
    const parsed = parseSeries(original);
    if (!parsed) continue;
    const key = familyKeys(original)[0];
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const resolved = intelligenceFor(original, { board, recorded });
    if (!groups.has(parsed.series)) groups.set(parsed.series, []);
    groups.get(parsed.series).push({ key, ...parsed, score: resolved?.score ?? null, anchor: original });
  }

  const priors = TABLE({});
  for (const members of groups.values()) {
    members.sort((a, b) => cmpVersion(a.version, b.version) || a.key.localeCompare(b.key));
    let carried = null; // nearest resolved score at or below the cursor
    for (const m of members) {
      if (m.score !== null) { carried = { score: m.score, anchor: m.anchor }; continue; }
      if (carried) {
        const score = round1(carried.score + PRIOR_BUMP);
        priors[m.key] = { score, anchor: carried.anchor };
        carried = { score, anchor: m.anchor };
      }
    }
    let above = null; // nearest resolved score at or above the cursor
    for (let i = members.length - 1; i >= 0; i--) {
      const m = members[i];
      const effective = m.score !== null ? m.score
        : (priors[m.key] !== undefined ? priors[m.key].score : null);
      if (effective !== null) { above = { score: effective, anchor: m.anchor }; continue; }
      if (above) {
        const score = round1(above.score - PRIOR_BUMP);
        priors[m.key] = { score, anchor: above.anchor };
        above = { score, anchor: m.anchor };
      }
    }
  }
  return priors;
}
