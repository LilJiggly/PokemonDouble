// =====================================================
// THE RUN
// -----------------------------------------------------
// All run logic, no screen code. The whole run is one
// JSON-safe object (`run`), saved after every action.
// Random rolls use the run's own seeded RNG, so offers
// don't change when the page is reloaded.
//
// Screens (run.screen):
//   draft → hub → battle → recruit → items → hub → …
//   over (lost) / won (beat the Final Rival)
// =====================================================

import { nextRandom } from "../engine/rng.js";
import { Battle } from "../engine/battle.js";
import { NATURES as NATURE_TABLE } from "../engine/constants.js";
import { createRecruit, levelUpMovesAt, randomMovesAt } from "./recruit.js";
import { emptyRunStats, STARTER_LINES } from "./progress.js";
import { itemOddsFor, tmMaxPowerFor, TIERS } from "./rules.js";
import { ITEMS, pocketOf, isRetired } from "./item-catalog.js";
import { hasPerk as badgeHasPerk, perkParam, battleBonus, EFFECTS } from "./badges.js";

// Held items that trigger once per battle and are back afterwards
const RESTORED_AFTER_BATTLE = new Set(["focus-sash"]);
export const FINAL_ORDER = 14;
export const FIXED_SIX_CARDS = 18; // the draft of Fixed Six: 18 cards, you pick 6

// The Gauntlet (a final path): the five generations back to back, a chapter each. A chapter is the Elite Four, the Champion and the rival
// (battles 9 to 14 of that generation), so run.order cycles 9 to 14 and run.chapter counts 0 to 4. Everything is carried over, the team
// is levelled to the next foe as always, and every chapter is GAUNTLET_BUMP levels harder than the one before.
export const GAUNTLET_FIRST = 9;
export const GAUNTLET_CHAPTERS = 5;
export const GAUNTLET_BUMP = 6;
export const isGauntlet = (run) => run.settings?.path === "gauntlet";
export const chapterBump = (run) => (isGauntlet(run) ? (run.chapter ?? 0) * GAUNTLET_BUMP : 0);
export const nextOrder = (run) => (isGauntlet(run) && (run.order === FINAL_ORDER || run.order === 0) ? GAUNTLET_FIRST : run.order + 1);
export const gauntletBattles = () => GAUNTLET_CHAPTERS * (FINAL_ORDER - GAUNTLET_FIRST + 1);
export const REPLACEMENT_PICK_CAP = 2;
// Hard mode: foes are 2 levels higher, bring one more Pokémon from battle 3 (never more than 6),
// have perfect IVs, a fitting Nature and a held item
export const HARD_MODE_LEVELS = 2;
export const HARD_MODE_EXTRA_FROM = 3;
export const EVIL_LEVELS = 1; // the evil paths: every foe is 1 level higher
const HARD_ITEMS = ["leftovers", "life-orb", "expert-belt", "choice-scarf", "muscle-band", "wise-glasses", "choice-band", "choice-specs"];
const NATURES = ["hardy", "adamant", "modest", "jolly", "timid", "bold", "impish", "calm", "careful", "brave", "quiet", "naive", "hasty"];

// ctx = { data, dex, rules, tms, leaders: { 1: gen1Json, … } }

// Is this gym-badge perk equipped? (§3k)
export const hasPerk = (run, ctx, id) => badgeHasPerk(run, ctx.rules, id);
// The number of a run badge effect (0 when the badge isn't worn; it grows with the badge's strength)
// The skill tree adds to it (Haggler, Swap…) when the effect is a plain number
const perkN = (run, ctx, id, none = 0) => {
  const base = perkParam(run, ctx.rules, id, none);
  const extra = run.perks?.tree?.run?.[id] ?? 0;
  return extra && typeof base === "number" ? base + extra : base;
};

// The Interest badge and the skill tree's Interest node: the better of the two
function interestOf(run, ctx) {
  const badge = perkParam(run, ctx.rules, "interest", null);
  const level = run.perks?.interestLevel ?? 0;
  const tree = level ? EFFECTS.interest.param(level) : null;
  return badge && tree ? (badge.rate >= tree.rate ? badge : tree) : badge ?? tree;
}

// TMs that do nothing in this game are never given (§3g)
const TM_EXCLUDED = new Set(["flash", "natural-gift", "fling", "snatch", "recycle"]);
// Bigger Bag upgrade kits (§3i)
// Bigger Bag: a random held item to start with (level 1: an Uncommon one, level 2: a Rare one too)
function giveBagKit(run, level) {
  const pool = (tier) => Object.entries(ITEMS).filter(([, it]) => it.kind === "held" && it.tier === tier && !it.retired && !it.species).map(([id]) => id);
  if (level >= 1) addToBag(run, pickOne(run, pool("uncommon")));
  if (level >= 2) addToBag(run, pickOne(run, pool("rare")));
}

const rand = (run) => () => nextRandom(run);
const pickOne = (run, list) => list[Math.floor(nextRandom(run) * list.length)];

function rollTier(run, odds, available) {
  const entries = TIERS.filter((t) => available.has(t) && (odds[t] ?? 0) > 0).map((t) => [t, odds[t]]);
  if (!entries.length) return [...available][0];
  const total = entries.reduce((a, [, w]) => a + w, 0);
  let r = nextRandom(run) * total;
  for (const [t, w] of entries) {
    if ((r -= w) < 0) return t;
  }
  return entries[entries.length - 1][0];
}

// ===============================
// NEW RUN & DRAFT
// ===============================

// perks: Trainer upgrades from meta progression (see meta.js perksFromMeta)
export function newRun(ctx, { gen, pools, seed = Math.floor(Math.random() * 2 ** 32), perks = {}, character = "lucas", badges = [], badgeLinks = [], badgeOff = [], dupes = true, fixedSix = false, modes = {}, picks = {}, monoType = "", path = "normal", favType = "" }) {
  const run = {
    version: 1,
    character,
    rng: seed >>> 0,
    settings: { gen, pools: [...pools].sort(), dupes, fixedSix, modes: { ...modes }, picks: { ...picks }, monoType, path, favType }, // favType: the Type Magnet type; path: "normal" or "evil" (the Team path of that generation) // dupes: the dupes clause (a line you had before, even a fallen or released one, doesn't come back as a recruit); fixedSix: pick six at the start, never recruit again
    lines: [], // evolution lines of every Pokémon you recruited this run
    rerollsUsed: 0, // recruit and shop rerolls (for the "No rerolls" challenge)
    evolutions: 0, // Pokémon you evolved (for the "Don't evolve anything" challenge)
    seenSpecies: [], // every species that was on your team at some point of this run (for the Obtain unlocks)
    perks: { scout: 0, dice: 0, allowance: 0, bag: 0, gift: 0, hidden: 0, shiny: 0, shiny2: 0, tree: { flat: {}, pct: {}, run: {} }, tpPct: 0, unlocked: [], ...perks },
    money: 0,
    tms: [],
    shop: null,
    startedOn: new Date().toISOString().slice(0, 10),
    playMs: 0, // time spent playing this run (for the Fast win unlock)
    order: 0,
    screen: "draft",
    team: [],
    bag: {},
    nextUid: 1,
    fallen: [],
    pendingMoves: [],
    stats: emptyRunStats(), // counters for the character unlocks (progress.js)
    badges: { slots: Array.from({ length: 8 }, (_, i) => badges[i] ?? null), links: badgeLinks, off: badgeOff.filter((id) => badges.includes(id)), equipped: badges.filter(Boolean), gen }, // the badge case, frozen for this run (§3k)
    offer: null,
    opponent: null,
    battle: null,
    rival: null,
    messages: [],
  };
  if (!modes.noitems) { // No items (mode): nothing in the bag at the start
    for (const [id, count] of Object.entries(ctx.rules.startingBag ?? {})) {
      if (ITEMS[id]) addToBag(run, id, count);
    }
    giveBagKit(run, Math.min(run.perks.bag, 2));
  }
  run.money = (ctx.rules.money?.start ?? 500) + run.perks.allowance * 500;
  // Random gyms (mixed or wild) and Rainbow (your generation's 8 gyms in a random order); the evil paths have their own order
  if (path === "mixed") run.gymPlan = makeMixedPlan(run, ctx, !!modes.rainbow); // Mixed Gens: every leader from a different game
  else if ((modes.opponents || modes.rainbow) && path !== "evil") run.gymPlan = makeGymPlan(run, ctx, modes.opponents || "shuffled");
  if (path === "gauntlet") { // chapter by chapter, Kanto to Unova (Rainbow: a random order)
    const gens = [1, 2, 3, 4, 5];
    if (modes.rainbow) for (let i = gens.length - 1; i > 0; i--) { const j = Math.floor(nextRandom(run) * (i + 1)); [gens[i], gens[j]] = [gens[j], gens[i]]; }
    run.chapter = 0;
    run.chapterGens = gens;
    run.settings.gen = gens[0];
  }
  const rivalEntry = leaderFor(run, ctx, FINAL_ORDER);
  run.rival = pickOne(run, rivalEntry.options);
  run.nextOpponent = chooseOpponent(run, ctx, path === "gauntlet" ? GAUNTLET_FIRST : 1);

  run.charFx = parseCharacterEffects(ctx.rules.characterUnlocks?.[run.character]?.effect);
  run.perks.scout += run.charFx.scout ?? 0; // Mira: one more card on every recruit screen
  run.perks.dice += run.charFx.dice ?? 0; // Dawn: one more reroll on every recruit screen
  const gauntlet = path === "gauntlet"; // the Gauntlet starts with a draft of six at the level of the Elite Four
  const row = ctx.rules.progression.find((r) => r.order === (gauntlet ? GAUNTLET_FIRST : 0));
  const level = playerLevelFor(ctx, gauntlet ? GAUNTLET_FIRST : 1);
  run.offer = makeRecruitOffer(run, ctx, { count: (gauntlet ? 12 : fixedSix ? FIXED_SIX_CARDS : row.recruitOptions) + run.perks.scout + (run.charFx["starter-card"] ?? 0), picks: fixedSix || gauntlet ? 6 : row.recruitPicks, odds: row.odds, level, starter: !gauntlet });
  if (gauntlet) run.offer.starter = true; // (it is the starting draft, even though the cards are fully evolved)
  applyCharacterPerk(run, ctx);
  if (picks.starter) guaranteeOption(run, ctx, picks.starter); // Skills: Starter pick
  if (fixedSix) for (const slot of ["encounter", "legend", "mythic"]) if (picks[slot]) guaranteeOption(run, ctx, picks[slot]); // Fixed Six has no later recruit screens: the other picks stack in the draft
  run.offer.rerollsLeft += run.perks.starterReroll ?? 0; // Skills: Starter reroll
  if (picks.item && ITEMS[picks.item]?.kind === "held" && !modes.noitems) addToBag(run, picks.item); // Skills: Starting item
  return run;
}

// The Effect column of §3j as numbers the run keeps (run.charFx): effects that work during the whole run.
//   scout:1  dice:1  weak-badge:1  free-reroll-first:1  rare-first:1  starter-card:1  shiny:384  revive:1  iv-rating:1  level-first:1  level-gyms:1  potion:20  prize:10
//   power:fire:5  acc:fighting:5  discount:berry:50  bias:dragon  starter-extra:kanto  stat:atk:5 (stat:all:5 for every stat)
export function parseCharacterEffects(effect) {
  const fx = { power: {}, acc: {}, discount: {}, stat: {} };
  if (!effect || effect === "—") return fx;
  for (const part of effect.split(";").map((x) => x.trim())) {
    const [kind, a, b] = part.split(":");
    if (["power", "acc", "discount", "stat"].includes(kind)) fx[kind][a] = Number(b);
    else if (["bias", "starter-extra"].includes(kind)) fx[kind] = a;
    else if (["scout", "dice", "weak-badge", "free-reroll-first", "rare-first", "starter-card", "shiny", "revive", "iv-rating", "level-first", "level-gyms", "potion", "prize"].includes(kind)) fx[kind] = Number(a);
  }
  return fx;
}

// The perk of the chosen trainer (the Effect column of §3j). Effects, separated by ";":
//   money:300  bag:oran-berry:2  item-pick:1  starter-reroll:1  starter:kanto  first-recruit:ralts  starter-extra:kanto
// (more effects that last the whole run: see parseCharacterEffects)
function applyCharacterPerk(run, ctx) {
  const effect = ctx.rules.characterUnlocks?.[run.character]?.effect;
  if (!effect || effect === "—") return;
  for (const part of effect.split(";").map((x) => x.trim())) {
    const [kind, a, b] = part.split(":");
    if (kind === "money") run.money += Number(a);
    else if (kind === "bag" && ITEMS[a]) addToBag(run, a, Number(b ?? 1));
    else if (kind === "item-pick") run.perks.gift += Number(a);
    else if (kind === "starter-reroll") run.offer.rerollsLeft += Number(a);
    else if (kind === "first-recruit") guaranteeOption(run, ctx, a);
    else if (kind === "starter-extra") addStarterCard(run, ctx, a);
    else if (kind === "starter") {
      const pools = new Set(run.settings.pools);
      const lines = (STARTER_LINES[a] ?? []).filter((k) => ctx.data.pokemonByKey[k] && pools.has(ctx.data.pokemonByKey[k].gen));
      const roots = new Set(lines);
      if (lines.length && !run.offer.options.some((o) => roots.has(ctx.dex.lineOf[o.spec.species]))) guaranteeOption(run, ctx, pickOne(run, lines));
    }
  }
}

// One more card in the starter draft: a starter of that region (not one the draft already shows)
function addStarterCard(run, ctx, region) {
  const pools = new Set(run.settings.pools);
  const shown = new Set(run.offer.options.map((o) => ctx.dex.lineOf[o.spec.species]));
  const lines = (STARTER_LINES[region] ?? []).filter((k) => ctx.data.pokemonByKey[k] && pools.has(ctx.data.pokemonByKey[k].gen) && !shown.has(ctx.dex.lineOf[k]));
  if (!lines.length) return;
  const key = pickOne(run, lines);
  const spec = newSpec(run, ctx, key, run.offer.level);
  run.offer.options.push({ spec, tier: ctx.dex.tier(ctx.dex.lineOf[key]), taken: false });
}

// One more card of this tier in a recruit offer (Hilda): a line that is not in the offer yet
function addCardOfTier(run, ctx, offer, tier) {
  const byTier = candidateLines(run, ctx, { level: offer.level, starter: false, strict: run.settings?.dupes === true });
  const used = new Set(offer.options.map((o) => ctx.dex.lineOf[o.spec.species]));
  const choices = (byTier[tier] ?? []).filter((c) => !used.has(c.root));
  if (!choices.length) return;
  const pick = pickOne(run, choices);
  const species = pickOne(run, pick.species);
  const spec = newSpec(run, ctx, species, offer.level);
  offer.options.push({ spec, tier, taken: false });
}

// Make sure the offer has a card of this species' line: it replaces the last card
function guaranteeOption(run, ctx, speciesKey) {
  const offer = run.offer;
  const p = ctx.data.pokemonByKey[speciesKey];
  if (!offer || !p || !run.settings.pools.includes(p.gen)) return;
  if (run.settings.monoType && !p.types.includes(run.settings.monoType)) return; // Mono type: a pick of another type would break the rule
  const root = ctx.dex.lineOf[speciesKey];
  if (offer.options.some((o) => ctx.dex.lineOf[o.spec.species] === root)) return;
  const spec = newSpec(run, ctx, speciesKey, offer.level);
  const card = { spec, tier: ctx.dex.tier(root), taken: false, guaranteed: true };
  // It replaces the last card, but never one the Type Magnet put there, or another pick (the Fixed Six draft holds all four)
  let at = offer.options.length - 1;
  while (at > 0 && (offer.options[at].typed || offer.options[at].guaranteed)) at--;
  if (offer.options.length) offer.options[at] = card;
  else offer.options.push(card);
}

// Opponent's level for a battle
export function levelFor(ctx, order, bump = 0) {
  return (ctx.rules.progression.find((r) => r.order === order)?.level ?? 50) + bump;
}

// The player's level for a battle: enemy level + Level bonus (§3a)
export function playerLevelFor(ctx, order, bump = 0) {
  const row = ctx.rules.progression.find((r) => r.order === order);
  return (row?.level ?? 50) + (row?.levelBonus ?? 0) + bump;
}

export function rowFor(ctx, order) {
  return ctx.rules.progression.find((r) => r.order === order);
}

// The leader of a battle. gen and gymOrder say which gym of which generation it really is (they differ from the run's
// Challenge Gen and from the battle number when the Random gyms mode is on, see makeGymPlan)
export function leaderFor(run, ctx, order) {
  if (run.settings.path === "evil") { // a Team path: its own 14 opponents
    const file = ctx.evil[run.settings.gen];
    return { ...file.opponents.find((o) => o.order === order), gen: run.settings.gen, gymOrder: order };
  }
  const plan = order >= 1 ? run.gymPlan?.[order - 1] : null; // (Random gyms plans 8 battles, Mixed Gens plans 13)
  const gen = plan?.gen ?? run.settings.gen;
  const entry = ctx.leaders[gen].opponents.find((o) => o.order === (plan?.order ?? order));
  return { ...entry, gen, gymOrder: plan?.order ?? order };
}

// The name of the place you play in ("Kanto", or "Kanto · Team Rocket" on a Team path)
export const regionOf = (run, ctx) => (run.settings.path === "mixed" ? "All regions" : run.settings.path === "gauntlet" ? "Gauntlet" : run.settings.path === "evil" ? ctx.evil[run.settings.gen].region : ctx.leaders[run.settings.gen].region);

// Random gyms (mode): which gym stands in each of the first 8 battles. Every leader is { gen, order } (their place in their own game).
//   shuffled (the Rainbow mode): the 8 gyms of your Challenge Gen, in a random order
//   mixed: gyms from every generation, no two of the same type
//   wild: any 8 different gyms from every generation
export function makeGymPlan(run, ctx, kind) {
  const shuffle = (list) => { const a = [...list]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(nextRandom(run) * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const gyms = (gens) => gens.flatMap((gen) => ctx.leaders[gen].opponents.filter((o) => o.order >= 1 && o.order <= 8).map((o) => ({ gen, order: o.order, theme: o.theme })));
  if (kind === "shuffled") return shuffle(gyms([run.settings.gen])).map(({ gen, order }) => ({ gen, order }));
  const all = shuffle(gyms(Object.keys(ctx.leaders).map(Number)));
  if (kind === "wild") return all.slice(0, 8).map(({ gen, order }) => ({ gen, order }));
  const types = new Set();
  const plan = [];
  for (const g of all) {
    if (plan.length === 8) break;
    if (g.theme && types.has(g.theme)) continue;
    types.add(g.theme);
    plan.push({ gen: g.gen, order: g.order });
  }
  return plan;
}

// Mixed Gens (the final path): 8 gyms of different types from any generation, 4 Elite Four members of different types, and a Champion,
// each from a random game. The gyms follow a fixed type order, or a random one with Rainbow on.
const MIXED_TYPE_ORDER = ["normal", "bug", "rock", "fighting", "electric", "grass", "water", "fire", "flying", "poison", "ground", "ghost", "ice", "psychic", "steel", "dark", "dragon"];
export function makeMixedPlan(run, ctx, random = false) {
  const shuffle = (list) => { const a = [...list]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(nextRandom(run) * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const pool = (from, to) => Object.keys(ctx.leaders).map(Number).flatMap((gen) => ctx.leaders[gen].opponents.filter((o) => o.order >= from && o.order <= to).map((o) => ({ gen, order: o.order, theme: o.theme })));
  const unique = (list, n) => { const seen = new Set(); const out = []; for (const g of shuffle(list)) { if (out.length === n) break; if (g.theme && seen.has(g.theme)) continue; seen.add(g.theme); out.push(g); } return out; };
  let gyms = unique(pool(1, 8), 8);
  if (!random) gyms = gyms.sort((a, b) => MIXED_TYPE_ORDER.indexOf(a.theme) - MIXED_TYPE_ORDER.indexOf(b.theme));
  const champion = shuffle(pool(13, 13))[0];
  return [...gyms, ...unique(pool(9, 12), 4), champion].map(({ gen, order }) => ({ gen, order }));
}

// ===============================
// RECRUIT OFFERS
// ===============================

function teamLines(run, ctx, strict = false) {
  const lines = new Set(run.team.map((m) => ctx.dex.lineOf[m.species]));
  if (strict) {
    for (const root of run.lines ?? []) lines.add(root);
    for (const f of run.fallen) lines.add(ctx.dex.lineOf[f.species]);
  }
  return lines;
}

// Mono type (mode): a Pokémon that is not of the type yet but evolves into it ("Onix" in a Steel run) can be recruited. It waits on
// the bench, out of battle, until it has evolved into the type (see benched()).
export function eventuallyType(ctx, key, type) {
  const seen = new Set();
  const walk = (k) => {
    if (seen.has(k)) return false;
    seen.add(k);
    if (ctx.data.pokemonByKey[k]?.types.includes(type)) return true;
    return (ctx.dex.evolvesTo[k] ?? []).some((e) => walk(e.to));
  };
  return walk(key);
}
export const benched = (run, ctx, mon) => !!run.settings?.monoType && !ctx.data.pokemonByKey[mon.species].types.includes(run.settings.monoType);

// Candidate lines grouped by tier
function candidateLines(run, ctx, { level, starter, strict = false }) {
  const { dex, data } = ctx;
  const pools = new Set(run.settings.pools);
  const inPool = (k) => pools.has(data.pokemonByKey[k].gen);
  const taken = teamLines(run, ctx, strict);
  const byTier = {};
  for (const root of Object.keys(dex.lines)) {
    if (taken.has(root)) continue;
    let species;
    if (starter) {
      const first = dex.firstStage(root);
      if (!inPool(first) || !dex.isLegalAt(first, level)) continue;
      const p = data.pokemonByKey[first];
      if (p.isLegendary || p.isMythical) continue;
      // Fixed Six: you keep these six for the whole run, so every card can evolve (and in No items, without needing an item or a trade for the first step)
      if (run.settings?.fixedSix) {
        if (dex.isSingleStage(first)) continue;
        if (run.settings.modes?.noitems && !(dex.evolvesTo[first] ?? []).some((e) => !["stone", "trade", "held"].includes(e.method.kind))) continue;
      }
      // Pokémon that don't evolve only if they're Common or Uncommon (§3a starter rule)
      if (dex.isSingleStage(first) && dex.tierRank(dex.tier(first)) > dex.tierRank("uncommon")) continue;
      species = [first];
    } else {
      species = dex.highestLegalStages(root, level, inPool);
      if (!species.length) continue;
    }
    // Mono type (mode): only Pokémon of the chosen type
    let pending = false;
    if (run.settings?.monoType) {
      const typed = species.filter((k) => data.pokemonByKey[k].types.includes(run.settings.monoType));
      if (typed.length) species = typed;
      else if (!starter && species.some((k) => eventuallyType(ctx, k, run.settings.monoType))) pending = true; // not the type yet, but it will be
      else continue;
    }
    const tier = dex.tier(root);
    (byTier[tier] ??= []).push({ root, species, pending });
  }
  return byTier;
}

export function makeRecruitOffer(run, ctx, { count, picks, odds, level, starter = false }) {
  // Dupes clause: lines you already had (fallen or released too) stay out, unless that would leave too few cards
  let byTier = candidateLines(run, ctx, { level, starter, strict: run.settings?.dupes === true });
  if (run.settings?.dupes === true && Object.values(byTier).flat().length < count) byTier = candidateLines(run, ctx, { level, starter });
  const options = [];
  const usedRoots = new Set();
  for (let i = 0; i < count; i++) {
    const available = new Set(TIERS.filter((t) => byTier[t]?.some((c) => !usedRoots.has(c.root))));
    if (!available.size) break;
    const tier = rollTier(run, odds, available);
    let choices = byTier[tier].filter((c) => !usedRoots.has(c.root));
    // Lance: Dragon-types (or whatever the trainer favours) turn up more often
    const bias = run.charFx?.bias;
    if (bias && nextRandom(run) < 0.35) {
      const liked = choices.filter((c) => c.species.some((k) => ctx.data.pokemonByKey[k].types.includes(bias)));
      if (liked.length) choices = liked;
    }
    const pick = pickOne(run, choices);
    usedRoots.add(pick.root);
    const species = pickOne(run, pick.species);
    const spec = newSpec(run, ctx, species, level);
    options.push({ spec, tier: tier ?? ctx.dex.tier(pick.root), taken: false, ...(pick.pending ? { pending: true } : {}) });
  }
  // Type Magnet (skill tree, the favoured type of the Rules window): every recruit screen has this many cards of that type, when any can be offered.
  // The cards come from the same lines as the others (the dupes clause and the level still decide), and replace cards of other types.
  const magnet = Math.min(3, run.perks?.typeMagnet ?? 0);
  const favType = run.settings?.favType;
  if (magnet && favType && !run.settings?.monoType) {
    const hasType = (k) => ctx.data.pokemonByKey[k].types.includes(favType);
    const have = () => options.filter((o) => hasType(o.spec.species)).length;
    while (have() < Math.min(magnet, options.length || magnet)) {
      const pool = TIERS.flatMap((t) => (byTier[t] ?? []).filter((c) => !usedRoots.has(c.root) && c.species.some(hasType)).map((c) => ({ ...c, tier: t })));
      if (!pool.length) break;
      const pick = pickOne(run, pool);
      usedRoots.add(pick.root);
      const species = pickOne(run, pick.species.filter(hasType));
      const card = { spec: newSpec(run, ctx, species, level), tier: pick.tier, taken: false, typed: true };
      // Replace the last card that is not of the type (a new card when the offer has room)
      let slot = -1;
      for (let i = options.length - 1; i >= 0; i--) if (!hasType(options[i].spec.species)) { slot = i; break; }
      if (slot >= 0) options[slot] = card; else options.push(card);
    }
  }
  return { kind: "recruit", starter, options, magnet: magnet && favType && !run.settings?.monoType ? { type: favType, n: magnet } : null, picks, picksLeft: Math.min(picks, options.length), level, odds,
    rerollsLeft: 1 + (run.perks?.dice ?? 0) + perkN(run, ctx, "reroll") };
}

// A recruit card's Pokémon, with the run modes applied: Random levels (±5) and Random moves
function newSpec(run, ctx, speciesKey, level) {
  const modes = run.settings?.modes ?? {};
  const lv = modes.levels ? Math.max(5, level + Math.floor(nextRandom(run) * 11) - 5) : level;
  const spec = createRecruit(ctx.data, speciesKey, lv, rand(run), recruitChances(run, ctx));
  if (modes.moves) spec.moves = randomMovesAt(ctx.data.pokemonByKey[speciesKey], lv, ctx.data, rand(run));
  spec.abilitySlot = abilitySlotOf(ctx, spec);
  return spec;
}

function recruitChances(run, ctx) {
  return {
    hidden: Math.min(0.6, 0.1 + 0.1 * (run.perks?.hidden ?? 0) + perkN(run, ctx, "hidden")),
    shiny: run.perks?.shiny2 ? 1 / 64 : run.perks?.shiny ? 1 / 128 : 1 / (run.charFx?.shiny ?? 512), // Lyra: 1/384
    ivFloor: run.perks?.ivFloor ?? 0, // skill tree: IV floor
  };
}

// One free reroll per recruit offer: every card that wasn't picked is replaced
export function rerollOffer(run, ctx) {
  const offer = run.offer;
  // Older saves used a "rerolled" flag instead of a counter
  if (offer && offer.rerollsLeft === undefined) offer.rerollsLeft = offer.rerolled ? 0 : 1;
  if (offer?.kind !== "recruit" || offer.rerollsLeft <= 0 || offer.picksLeft <= 0) return { ok: false };
  const kept = offer.options.filter((o) => o.taken);
  const count = offer.options.length - kept.length;
  // Offers saved before rerolls existed don't store their odds: use §3a
  const odds = offer.odds ?? rowFor(ctx, offer.starter ? 0 : run.order).odds;
  const fresh = makeRecruitOffer(run, ctx, { count, picks: offer.picks, odds, level: offer.level, starter: offer.starter });
  offer.options = [...kept, ...fresh.options];
  offer.rerollsLeft -= 1;
  run.rerollsUsed = (run.rerollsUsed ?? 0) + 1;
  return { ok: true };
}

function abilitySlotOf(ctx, mon) {
  const p = ctx.data.pokemonByKey[mon.species];
  if (p.abilities.hidden === mon.ability) return "H";
  return String(Math.max(0, p.abilities.normal.indexOf(mon.ability)));
}

// Take an offered Pokémon. replaceUid: team member to release when the team is full.
export function pickRecruit(run, ctx, optionIndex, replaceUid = null) {
  const offer = run.offer;
  const option = offer?.options[optionIndex];
  if (offer?.kind !== "recruit" || !option || option.taken || offer.picksLeft <= 0) return { ok: false, reason: "Can't pick that." };
  if (run.team.length >= 6) {
    const idx = run.team.findIndex((m) => m.uid === replaceUid);
    if (idx === -1) return { ok: false, reason: "Choose a team member to replace." };
    const [released] = run.team.splice(idx, 1);
    if (released.item) addToBag(run, released.item);
    run.messages.push(`${released.name ?? displayName(ctx, released)} was released.`);
  }
  option.taken = true;
  offer.picksLeft -= 1;
  const mon = { ...structuredClone(option.spec), uid: run.nextUid++ };
  run.team.push(mon);
  noteRecruited(run, ctx, mon.species, offer.starter);
  if (mon.shiny) run.shinies = (run.shinies ?? 0) + 1;
  (run.lines ??= []).push(ctx.dex.lineOf[mon.species]);
  (run.seenSpecies ??= []).push(mon.species);
  if (offer.picksLeft <= 0) finishOffer(run, ctx);
  return { ok: true };
}

// Swap badge (§3k): once (twice when boosted) per recruit screen, trade one of your Pokémon for a recruit card without using a pick.
// The recruit takes the released Pokémon's place in the team order.
export function swapForRecruit(run, ctx, optionIndex, uid) {
  const offer = run.offer;
  const option = offer?.options[optionIndex];
  if (offer?.kind !== "recruit" || offer.starter || !option || option.taken || (offer.swapsUsed ?? 0) >= perkN(run, ctx, "swap")) return { ok: false };
  const idx = run.team.findIndex((m) => m.uid === uid);
  if (idx === -1) return { ok: false };
  const [released] = run.team.splice(idx, 1);
  if (released.item) addToBag(run, released.item);
  run.messages.push(`${released.nickname ?? displayName(ctx, released)} was swapped out for a new recruit.`);
  option.taken = true;
  offer.swapsUsed = (offer.swapsUsed ?? 0) + 1;
  run.team.splice(idx, 0, { ...structuredClone(option.spec), uid: run.nextUid++ });
  noteRecruited(run, ctx, option.spec.species, false);
  if (option.spec.shiny) run.shinies = (run.shinies ?? 0) + 1;
  (run.lines ??= []).push(ctx.dex.lineOf[option.spec.species]);
  (run.seenSpecies ??= []).push(option.spec.species);
  return { ok: true };
}

// Counters for the character unlocks (progress.js)
function noteRecruited(run, ctx, species, starter) {
  run.stats ??= emptyRunStats();
  if (!run.stats.species.includes(species)) run.stats.species.push(species);
  if (starter) run.stats.picks.push(ctx.dex.lineOf[species] ?? species);
}

export function skipOffer(run, ctx) {
  if (run.offer?.starter && run.offer.picksLeft > 0) return { ok: false, reason: "Pick your starters first." };
  finishOffer(run, ctx);
  return { ok: true };
}

function finishOffer(run, ctx) {
  const offer = run.offer;
  run.offer = null;
  if (offer.kind === "recruit") {
    startItemOffer(run, ctx);
  } else {
    enterHub(run, ctx, nextOrder(run));
  }
}

// ===============================
// ITEM OFFERS
// ===============================

function startItemOffer(run, ctx) {
  const row = rowFor(ctx, run.order);
  if (!row?.itemOptions || run.settings.modes?.noitems) { // (No items mode: no item screens)
    enterHub(run, ctx, nextOrder(run));
    return;
  }
  const odds = itemOddsFor(ctx.rules, run.order);
  const gift = run.order === 0 ? (run.perks?.gift ?? 0) : 0;
  const box = run.order === 0 ? { picks: 0, cards: 0 } : perkN(run, ctx, "gift", { picks: 0, cards: 0 }); // Gift Box badge
  const giftBadge = box.picks;
  const giftCards = gift + box.cards;
  const scout = run.order === 0 ? 0 : perkN(run, ctx, "scout");
  const teamSpecies = new Set(run.team.map((m) => m.species));
  const byTier = {};
  for (const [id, item] of Object.entries(ITEMS)) {
    if (item.species && !item.species.some((s) => teamSpecies.has(s))) continue;
    if (item.retired) continue; // berries and healing items are no longer offered
    (byTier[item.tier] ??= []).push(id);
  }
  const options = [];
  const used = new Set();
  for (let i = 0; i < row.itemOptions + giftCards + scout; i++) {
    const available = new Set(Object.keys(byTier).filter((t) => byTier[t].some((id) => !used.has(id))));
    const tier = rollTier(run, odds, available);
    const id = pickOne(run, byTier[tier].filter((x) => !used.has(x)));
    used.add(id);
    options.push({ id, tier, taken: false });
  }
  run.offer = { kind: "item", options, picks: row.itemPicks + gift + giftBadge, picksLeft: row.itemPicks + gift + giftBadge };
  run.screen = "items";
}

export function pickItem(run, ctx, optionIndex) {
  const offer = run.offer;
  const option = offer?.options[optionIndex];
  if (offer?.kind !== "item" || !option || option.taken || offer.picksLeft <= 0) return { ok: false };
  option.taken = true;
  offer.picksLeft -= 1;
  addToBag(run, option.id);
  if (offer.picksLeft <= 0) finishOffer(run, ctx);
  return { ok: true };
}

export function addToBag(run, id, n = 1) {
  run.bag[id] = (run.bag[id] ?? 0) + n;
}

function removeFromBag(run, id, n = 1) {
  run.bag[id] = (run.bag[id] ?? 0) - n;
  if (run.bag[id] <= 0) delete run.bag[id];
}

// ===============================
// HUB (between battles)
// ===============================

export function enterHub(run, ctx, order) {
  run.order = order;
  run.screen = "hub";
  levelTeam(run, ctx, playerLevelFor(ctx, order, chapterBump(run)));
  // The next opponent is usually already known (revealed after the previous win)
  run.opponent = run.nextOpponent?.order === order ? run.nextOpponent : chooseOpponent(run, ctx, order);
  run.nextOpponent = null;
  run.shop = makeShop(run, ctx);
}

// Auto-level the team to the next opponent's level (§2), queueing new moves
function levelTeam(run, ctx, level) {
  for (const mon of run.team) {
    if (mon.level >= level) continue;
    const old = mon.level;
    mon.level = level;
    const p = ctx.data.pokemonByKey[mon.species];
    for (const [lvl, move] of p.learnset.levelUp) {
      if (lvl <= old || lvl > level || mon.moves.includes(move) || !ctx.data.moves[move]) continue;
      // Free slot: learned at once. Full: it waits in the Moves bar's "can learn" list. Either way it is flagged as new until you look at it.
      if (mon.moves.length < 4) {
        mon.moves.push(move);
        run.messages.push(`${displayName(ctx, mon)} learned ${ctx.data.moves[move].name}!`);
      }
      (mon.fresh ??= []).push(move);
    }
  }
}

// replaceIndex: which of the 4 moves to forget, or null to skip learning
export function answerMove(run, ctx, replaceIndex) {
  const q = run.pendingMoves.shift();
  if (!q) return;
  const mon = run.team.find((m) => m.uid === q.uid);
  if (!mon || replaceIndex === null || replaceIndex === undefined) return;
  mon.moves[replaceIndex] = q.move;
}

// The player looked at a new move (hovered it): it is no longer highlighted
export function seeMove(run, uid, move) {
  const mon = run.team.find((m) => m.uid === uid);
  if (mon?.fresh) mon.fresh = mon.fresh.filter((id) => id !== move);
}

// Move Relearner: any level-up move up to the current level
export function relearnableMoves(ctx, mon) {
  const p = ctx.data.pokemonByKey[mon.species];
  const seen = new Set(mon.moves);
  const out = [];
  for (const [lvl, move] of p.learnset.levelUp) {
    if (lvl <= mon.level && !seen.has(move) && ctx.data.moves[move]) {
      seen.add(move);
      out.push(move);
    }
  }
  return out;
}

export function relearnMove(run, ctx, uid, move, replaceIndex) {
  const mon = run.team.find((m) => m.uid === uid);
  if (!mon || !relearnableMoves(ctx, mon).includes(move)) return;
  if (mon.moves.length < 4) mon.moves.push(move);
  else mon.moves[replaceIndex] = move;
}

// Swap two of a Pokémon's moves (drag & drop in the Moves bar)
export function swapMoves(run, uid, i, j) {
  const mon = run.team.find((m) => m.uid === uid);
  if (!mon || i === j || !mon.moves[i] || !mon.moves[j]) return;
  [mon.moves[i], mon.moves[j]] = [mon.moves[j], mon.moves[i]];
}

export function moveTeamMember(run, uid, delta) {
  const i = run.team.findIndex((m) => m.uid === uid);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= run.team.length) return;
  [run.team[i], run.team[j]] = [run.team[j], run.team[i]];
}

// Swap a team member with whoever is in another slot (team slot buttons)
export function swapTeamMember(run, uid, index) {
  const i = run.team.findIndex((m) => m.uid === uid);
  if (i < 0 || index < 0 || index >= run.team.length || i === index) return;
  [run.team[i], run.team[index]] = [run.team[index], run.team[i]];
}

// Move a team member to a new position (drag & drop)
export function moveTeamMemberTo(run, uid, index) {
  const i = run.team.findIndex((m) => m.uid === uid);
  if (i < 0 || index < 0 || index >= run.team.length || i === index) return;
  const [mon] = run.team.splice(i, 1);
  run.team.splice(index, 0, mon);
}

// Move a held item from one Pokémon to another (swaps if the other holds one)
export function moveHeldItem(run, fromUid, toUid) {
  const from = run.team.find((m) => m.uid === fromUid);
  const to = run.team.find((m) => m.uid === toUid);
  if (!from?.item || !to || from === to) return;
  [from.item, to.item] = [to.item, from.item];
}

export function giveItem(run, uid, itemId) {
  const mon = run.team.find((m) => m.uid === uid);
  if (!mon || !(run.bag[itemId] > 0) || ITEMS[itemId]?.kind !== "held") return;
  if (mon.item) addToBag(run, mon.item);
  removeFromBag(run, itemId);
  mon.item = itemId;
  run.stats ??= emptyRunStats();
  run.stats.items += 1;
  if (itemId.endsWith("-berry")) run.stats.berries += 1;
}

export function takeItem(run, uid) {
  const mon = run.team.find((m) => m.uid === uid);
  if (!mon?.item) return;
  addToBag(run, mon.item);
  mon.item = null;
}

export function evolve(run, ctx, uid, to) {
  const mon = run.team.find((m) => m.uid === uid);
  if (!mon) return { ok: false };
  const option = ctx.dex.evolutionOptions(mon, run.bag).find((o) => o.to === to);
  if (!option?.ready) return { ok: false, reason: option?.needs.join(", ") };
  const fromName = displayName(ctx, mon);
  const fromSpecies = mon.species;
  run.evolutions = (run.evolutions ?? 0) + 1; // (the "Don't evolve anything" challenge)
  mon.species = to;
  const p = ctx.data.pokemonByKey[to];
  mon.ability = mon.abilitySlot === "H" && p.abilities.hidden ? p.abilities.hidden
    : p.abilities.normal[Number(mon.abilitySlot)] ?? p.abilities.normal[0];
  run.messages.push(`${fromName} evolved into ${p.name}!`);

  // Shedinja: a free bonus when Nincada becomes Ninjask (if there's room)
  if (fromSpecies === "nincada" && to === "ninjask" && run.team.length < 6) {
    const shed = createRecruit(ctx.data, "shedinja", mon.level, rand(run), recruitChances(run, ctx));
    shed.moves = [...mon.moves];
    shed.nature = mon.nature;
    shed.abilitySlot = "0";
    run.team.push({ ...shed, uid: run.nextUid++ });
    run.messages.push("Something appeared in the empty slot: Shedinja joined your team!");
  }
  return { ok: true };
}

// kind: "ability-patch" (other normal ability) or "hidden-ability-patch"
export function usePatch(run, ctx, uid, kind) {
  const mon = run.team.find((m) => m.uid === uid);
  if (!mon || !(run.bag[kind] > 0)) return { ok: false };
  const p = ctx.data.pokemonByKey[mon.species];
  if (kind === "hidden-ability-patch") {
    if (!p.abilities.hidden || mon.ability === p.abilities.hidden) return { ok: false, reason: "No Hidden Ability to switch to." };
    mon.ability = p.abilities.hidden;
    mon.abilitySlot = "H";
  } else {
    const others = p.abilities.normal.filter((a) => a !== mon.ability);
    if (!others.length) return { ok: false, reason: "No other normal Ability." };
    mon.ability = others[0];
    mon.abilitySlot = String(p.abilities.normal.indexOf(others[0]));
  }
  run.bag[kind] -= 1; // patches are used up
  if (run.bag[kind] <= 0) delete run.bag[kind];
  run.messages.push(`${displayName(ctx, mon)}'s Ability became ${ctx.data.abilities[mon.ability]?.name ?? mon.ability}!`);
  return { ok: true };
}

// Forfeit: the run ends as a loss. The battles you beat still pay Trainer Points (the progress bar rule: on the recruit and item
// screens the current battle is already won).
export function forfeit(run) {
  const beaten = ["recruit", "items"].includes(run.screen) ? run.order : run.order - 1;
  run.lastBattle = { won: false, order: Math.max(0, beaten) + 1, opponent: run.opponent?.name ?? "", fallen: [], forfeited: true };
  run.battle = null;
  run.screen = "over";
  return run;
}

// Nature Mint: the Pokémon gets the Nature you picked (its stats follow, and its level-up stays the same)
export function useNatureMint(run, ctx, uid, nature) {
  const mon = run.team.find((m) => m.uid === uid);
  if (!mon || !(run.bag["nature-mint"] > 0) || !(nature in NATURE_TABLE) || mon.nature === nature) return { ok: false };
  mon.nature = nature;
  run.bag["nature-mint"] -= 1; // a mint is used up
  if (run.bag["nature-mint"] <= 0) delete run.bag["nature-mint"];
  run.messages.push(`${displayName(ctx, mon)} is ${nature} now!`);
  return { ok: true };
}

export function displayName(ctx, mon) {
  return mon.nickname ?? ctx.data.pokemonByKey[mon.species].name;
}

// ===============================
// SHOP (§3h)
// ===============================

export function priceOf(ctx, id) {
  return ctx.rules.shopPrices?.[ITEMS[id]?.tier] ?? 500;
}

// Haggler badge: cheaper shop prices
// Trainer perks (§3j) can also make some items cheaper: discount:berry, discount:evo (stones), discount:guard (Guard Spec. and X items)
const itemGroups = (id) => [ITEMS[id]?.kind === "evo" ? "evo" : null, pocketOf(id) === "berries" ? "berry" : null, id === "guard-spec" || id.startsWith("x-") ? "guard" : null].filter(Boolean);
const haggle = (run, ctx, price, id = null) => {
  const cut = id ? Math.max(0, ...itemGroups(id).map((g) => run.charFx?.discount?.[g] ?? 0)) : 0;
  return Math.max(1, Math.round(price * (1 - perkN(run, ctx, "haggler")) * (1 - cut / 100)));
};

// Deals (§3h): every time the shop restocks, a few items and one TM are on sale
export const SALE = { items: 2, tms: 1, discounts: [20, 25, 30, 40, 50] };

function putOnSale(run, entries, count) {
  const open = entries.filter((e) => !e.sale && e.price > 1);
  for (let i = 0; i < count && open.length; i++) {
    const [e] = open.splice(Math.floor(nextRandom(run) * open.length), 1);
    const pct = SALE.discounts[Math.floor(nextRandom(run) * SALE.discounts.length)];
    e.was = e.price;
    e.sale = pct;
    e.price = Math.max(1, Math.round(e.price * (1 - pct / 100)));
  }
}

function makeShop(run, ctx) {
  const odds = itemOddsFor(ctx.rules, Math.max(1, run.order));
  const teamSpecies = new Set(run.team.map((m) => m.species));
  // Item ids by section, then by tier
  const bySection = {};
  for (const [id, item] of Object.entries(ITEMS)) {
    if (item.species && !item.species.some((s) => teamSpecies.has(s))) continue;
    if (item.retired) continue;
    ((bySection[pocketOf(id)] ??= {})[item.tier] ??= []).push(id);
  }
  // Every section rolls its own items with the item odds (§3d)
  const counts = ctx.rules.shopStock ?? {};
  const stock = [];
  for (const section of run.settings.modes?.noitems ? [] : ["items", "key"]) {
    const byTier = bySection[section] ?? {};
    const used = new Set();
    for (let i = 0; i < (counts[section] ?? 0); i++) {
      const available = new Set(Object.keys(byTier).filter((t) => byTier[t].some((id) => !used.has(id))));
      if (!available.size) break;
      const tier = rollTier(run, odds, available);
      const id = pickOne(run, byTier[tier].filter((x) => !used.has(x)));
      used.add(id);
      stock.push({ id, tier, price: haggle(run, ctx, priceOf(ctx, id), id), sold: false });
    }
  }
  // TMs you don't own, within the power limit for this battle (§3g)
  const max = tmMaxPowerFor(ctx.rules, Math.max(1, run.order));
  const owned = new Set(run.tms);
  const tmPool = (ctx.tms ?? []).filter((t) => !TM_EXCLUDED.has(t.move) && !owned.has(t.move)
    && (ctx.data.moves[t.move].power ?? 0) <= max);
  const tms = [];
  for (let i = 0; i < (counts.tms ?? 3) && tmPool.length; i++) {
    const [t] = tmPool.splice(Math.floor(nextRandom(run) * tmPool.length), 1);
    tms.push({ move: t.move, price: haggle(run, ctx, tmPrice(ctx, t.move)), sold: false });
  }
  putOnSale(run, stock, SALE.items);
  putOnSale(run, tms, SALE.tms);
  return { stock, tms, rerolls: run.shop?.order === run.order ? run.shop.rerolls : 0, order: run.order };
}

export function tmPrice(ctx, move) {
  const m = ctx.rules.money ?? {};
  const power = ctx.data.moves[move]?.power ?? 0;
  return power > 85 ? (m.tmHigh ?? 5000) : power > 60 ? (m.tmMid ?? 3000) : (m.tmLow ?? 1500);
}

// First reroll per battle is free, after that it costs money (§3h)
export function shopRerollCost(run, ctx) {
  return (run.shop?.rerolls ?? 0) === 0 ? 0 : (ctx.rules.money?.reroll ?? 200);
}

export function rerollShop(run, ctx) {
  const cost = shopRerollCost(run, ctx);
  if (run.money < cost) return { ok: false, reason: "Not enough money." };
  run.money -= cost;
  const rerolls = (run.shop?.rerolls ?? 0) + 1;
  run.shop = makeShop(run, ctx);
  run.shop.rerolls = rerolls;
  run.rerollsUsed = (run.rerollsUsed ?? 0) + 1;
  return { ok: true };
}

export function buyTM(run, ctx, index) {
  const entry = run.shop?.tms?.[index];
  if (!entry || entry.sold) return { ok: false, reason: "Sold out." };
  if (run.money < entry.price) return { ok: false, reason: "Not enough money." };
  run.money -= entry.price;
  entry.sold = true;
  if (!run.tms.includes(entry.move)) run.tms.push(entry.move);
  return { ok: true };
}

export function buyItem(run, ctx, index) {
  const entry = run.shop?.stock[index];
  if (!entry || entry.sold) return { ok: false, reason: "Sold out." };
  if (run.money < entry.price) return { ok: false, reason: "Not enough money." };
  run.money -= entry.price;
  entry.sold = true;
  addToBag(run, entry.id);
  return { ok: true };
}

export function sellPrice(ctx, id) {
  return Math.floor(priceOf(ctx, id) / 2);
}

export function sellItem(run, ctx, id) {
  if (!(run.bag[id] > 0)) return { ok: false };
  removeFromBag(run, id);
  run.money += sellPrice(ctx, id);
  return { ok: true };
}

// ===============================
// TMs (§3g) — reusable
// ===============================

function rollTM(run, ctx) {
  const opp = run.opponent;
  const owned = new Set(run.tms);
  const max = tmMaxPowerFor(ctx.rules, opp.order);
  const all = (ctx.tms ?? []).filter((t) => !TM_EXCLUDED.has(t.move) && !owned.has(t.move));
  const ofType = all.filter((t) => !opp.theme || ctx.data.moves[t.move].type === opp.theme);
  const power = (t) => ctx.data.moves[t.move].power ?? 0;
  let pool = ofType.filter((t) => power(t) <= max);
  if (!pool.length && ofType.length) {
    const weakest = Math.min(...ofType.map(power));
    pool = ofType.filter((t) => power(t) === weakest);
  }
  if (!pool.length) pool = all.filter((t) => power(t) <= max);
  if (!pool.length) return null;
  return pickOne(run, pool).move;
}

export function tmLabel(ctx, move) {
  const tm = (ctx.tms ?? []).find((t) => t.move === move);
  return `${tm?.tm ?? "TM"} ${ctx.data.moves[move]?.name ?? move}`;
}

// TMs this Pokémon can learn (and doesn't know yet)
export function teachableTMs(run, ctx, mon) {
  const learnable = new Set(ctx.data.pokemonByKey[mon.species].learnset.machine);
  return run.tms.filter((move) => learnable.has(move) && !mon.moves.includes(move));
}

export function teachTM(run, ctx, uid, move, replaceIndex) {
  const mon = run.team.find((m) => m.uid === uid);
  if (!mon || !teachableTMs(run, ctx, mon).includes(move)) return { ok: false };
  if (mon.moves.length < 4) mon.moves.push(move);
  else if (replaceIndex !== null && replaceIndex !== undefined) mon.moves[replaceIndex] = move;
  else return { ok: false };
  run.messages.push(`${displayName(ctx, mon)} learned ${ctx.data.moves[move].name}!`);
  return { ok: true };
}

// ===============================
// OPPONENTS
// ===============================

export function chooseOpponent(run, ctx, order) {
  const entry = leaderFor(run, ctx, order);
  const baseRow = rowFor(ctx, order);
  const hard = !!run.settings?.modes?.hard;
  const evilLevels = run.settings?.path === "evil" ? EVIL_LEVELS : 0;
  const bump = chapterBump(run); // the Gauntlet: every chapter is harder
  const row = hard || evilLevels || bump ? { ...baseRow, level: baseRow.level + (hard ? HARD_MODE_LEVELS : 0) + evilLevels + bump, teamSize: hard && order >= HARD_MODE_EXTRA_FROM && order < FINAL_ORDER ? Math.min(6, baseRow.teamSize + 1) : baseRow.teamSize } : baseRow; // Hard mode (see HARD_MODE_LEVELS)
  const name = order === FINAL_ORDER ? run.rival.name : entry.name;
  const base = { order, id: entry.id, sprites: entry.sprites, gen: entry.gen, gymOrder: entry.gymOrder, name, title: entry.title, theme: entry.theme, level: row.level,
    playerLevel: baseRow.level + (baseRow.levelBonus ?? 0) + bump, teamSize: row.teamSize };
  // Team pools (§5) take priority over handcrafted sets
  const pool = run.settings.path === "evil" ? null : ctx.rules.teamPools?.[entry.gen ?? run.settings.gen]?.[order === FINAL_ORDER ? `rival-${run.rival.id}` : entry.id];
  if (pool?.some((g) => g?.length)) return { ...base, pooled: true, team: poolTeam(run, ctx, entry, row, pool) };
  if (run.settings.path === "evil" && entry.pool?.length) return { ...base, pooled: true, team: personalTeam(run, ctx, entry, row) }; // an evil team's own Pokémon
  if (entry.sets.length) {
    const setIndex = Math.floor(nextRandom(run) * entry.sets.length);
    return { ...base, teamSize: baseRow.teamSize, setIndex, placeholder: false }; // (a handcrafted team keeps its size, Hard mode adds no Pokémon to it)
  }
  return { ...base, placeholder: true, team: placeholderTeam(run, ctx, entry, row) };
}

// One random opponent Pokémon at the battle level
// Smeargle only knows Sketch, and the AI uses it badly (it needs the foe to have moved first).
// Opponent Smeargle come with moves already sketched, like a trainer's Smeargle in the games.
const SMEARGLE_SKETCHES = [
  "thunderbolt", "ice-beam", "flamethrower", "shadow-ball", "psychic", "earthquake", "surf", "energy-ball",
  "crunch", "aura-sphere", "thunder-wave", "recover", "protect", "swords-dance", "calm-mind", "will-o-wisp",
];
function smeargleMoves(run, ctx) {
  const pool = SMEARGLE_SKETCHES.filter((m) => ctx.data.moves[m]);
  const picked = [];
  while (picked.length < 4 && pool.length) picked.push(pool.splice(Math.floor(nextRandom(run) * pool.length), 1)[0]);
  return picked;
}

function opponentMon(run, ctx, species, level, order = 0) {
  const p = ctx.data.pokemonByKey[species];
  const mon = {
    species, level,
    ability: p.abilities.normal[Math.floor(nextRandom(run) * p.abilities.normal.length)],
    nature: NATURES[Math.floor(nextRandom(run) * NATURES.length)],
    ivs: Object.fromEntries(["hp", "atk", "def", "spa", "spd", "spe"].map((k) => [k, 15 + Math.floor(nextRandom(run) * 17)])), // like recruits (15–31): Hidden Power differs too
    moves: species === "smeargle" ? smeargleMoves(run, ctx) : levelUpMovesAt(p, level, ctx.data),
    item: null,
  };
  // Hard mode: perfect IVs, the Nature that fits, a held item. The evil paths are a step harder too: perfect IVs and a fitting Nature
  // everywhere, and a held item for the elite (battle 9 on).
  const hard = !!run.settings?.modes?.hard, evil = run.settings?.path === "evil";
  if (hard || evil) {
    mon.ivs = Object.fromEntries(Object.keys(mon.ivs).map((k) => [k, 31]));
    mon.nature = p.baseStats.atk >= p.baseStats.spa ? "adamant" : "modest";
  }
  if (hard || (evil && order >= 9)) {
    const items = HARD_ITEMS.filter((id) => ITEMS[id]);
    mon.item = items[Math.floor(nextRandom(run) * items.length)] ?? null;
  }
  return mon;
}

// Random team from the trainer's pool (§5 Team pools). The battle position picks the power
// groups; a thin window widens one group down (never Group 0), then up, until there's enough choice.
export function poolTeam(run, ctx, entry, row, groups) {
  const { dex, data } = ctx;
  const level = row.level;
  const top = groups.length - 1;
  let [lo, hi] = ctx.rules.poolGroups?.[row.order] ?? [1, top];
  // Evolution line → its strongest legal species inside the window
  const linesIn = (lo, hi) => {
    const best = new Map();
    for (let g = lo; g <= hi; g++) {
      for (const k of groups[g] ?? []) {
        if (!dex.isLegalAt(k, level) || dex.isBaby(k)) continue;
        const line = dex.lineOf[k];
        const cur = best.get(line);
        if (!cur || data.pokemonByKey[k].bst > data.pokemonByKey[cur].bst) best.set(line, k);
      }
    }
    return best;
  };
  const need = Math.ceil(row.teamSize * (ctx.rules.minChoice ?? 1.5));
  let lines = linesIn(lo, hi);
  while (lines.size < need && (lo > 1 || hi < top)) {
    if (lo > 1) lo--; else hi++;
    lines = linesIn(lo, hi);
  }

  // Legendaries and Mythicals are drawn less often (§5 Legendary weight)
  const rare = (k) => data.pokemonByKey[k].isLegendary || data.pokemonByKey[k].isMythical;
  // First one at Legendary weight, a second one at Second legendary weight, never more than the max
  const { legendaryWeight = 0.15, secondLegendaryWeight = 0.05, maxLegendaries = 2 } = ctx.rules;
  let options = [...lines.values()];
  const team = [];
  let legends = 0;
  while (team.length < row.teamSize && options.length) {
    const weightOf = (k) => !rare(k) ? 1 : legends >= maxLegendaries ? 0 : legends ? secondLegendaryWeight : legendaryWeight;
    options = options.filter((k) => weightOf(k) > 0);
    if (!options.length) break;
    let roll = nextRandom(run) * options.reduce((sum, k) => sum + weightOf(k), 0);
    let i = 0;
    while (i < options.length - 1 && (roll -= weightOf(options[i])) >= 0) i++;
    const [species] = options.splice(i, 1);
    if (rare(species)) legends++;
    team.push(opponentMon(run, ctx, species, level, row.order));
  }
  // A thin pool: let the same Pokémon show up twice (the least used ones first) instead of filling with others
  if (team.length < row.teamSize && lines.size) {
    const pickable = [...lines.values()].filter((k) => !rare(k));
    const all = pickable.length ? pickable : [...lines.values()];
    while (team.length < row.teamSize) {
      const used = (k) => team.filter((m) => m.species === k).length;
      const least = Math.min(...all.map(used));
      const fresh = all.filter((k) => used(k) === least);
      team.push(opponentMon(run, ctx, fresh[Math.floor(nextRandom(run) * fresh.length)], level, row.order));
    }
  }
  if (team.length < row.teamSize) {
    const taken = new Set(team.map((m) => dex.lineOf[m.species]));
    const extra = placeholderTeam(run, ctx, entry, { ...row, teamSize: row.teamSize + taken.size })
      .filter((m) => !taken.has(dex.lineOf[m.species]));
    team.push(...extra.slice(0, row.teamSize - team.length));
  }
  return team;
}

// Until a leader has a pool or handmade sets: a random team that fits their type theme
// An evil team's grunt, admin, executive or boss (the path files in data/leaders/evil*.json): a boss's anchors are always there, then the character's signature Pokémon,
// then the team's own Pokémon (half of them of the battle's type, when the pool has them), then, only if that is not enough, any Pokémon of the arena type.
function personalTeam(run, ctx, entry, row) {
  const { dex, data } = ctx;
  const level = row.level;
  const stageOf = (key, allowLegend = false) => {
    const stages = dex.highestLegalStages(dex.lineOf[key] ?? key, level);
    const p = stages.length && data.pokemonByKey[stages[Math.floor(nextRandom(run) * stages.length)]];
    return p && (allowLegend || (!p.isLegendary && !p.isMythical)) ? p.key : null;
  };
  const shuffle = (list) => { const a = [...list]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(nextRandom(run) * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const lines = new Set();
  const team = [];
  const add = (key, allowLegend = false, onlyTheme = false) => {
    const line = dex.lineOf[key] ?? key;
    if (!key || lines.has(line) || team.length >= row.teamSize) return;
    const species = stageOf(key, allowLegend);
    if (!species || (onlyTheme && !data.pokemonByKey[species].types.includes(entry.theme))) return;
    lines.add(line);
    team.push(opponentMon(run, ctx, species, level, row.order));
  };
  const anchors = entry.anchor ?? []; // a boss's legendary Pokémon: always there
  for (const key of anchors) add(key, true);
  for (const key of shuffle(entry.signature ?? []).slice(0, Math.max(1, row.teamSize - anchors.length - 2))) add(key);
  // The battle's type tag is honest: half the team (rounded up) is of that type when the pool has the Pokémon, the rest is anything from the pool
  const pool = shuffle(entry.pool);
  const isTheme = (m) => data.pokemonByKey[m.species].types.includes(entry.theme);
  if (entry.theme && row.order <= 12) for (const k of pool) if (team.filter(isTheme).length < Math.ceil(row.teamSize / 2)) add(k, false, true);
  for (const k of pool) add(k);
  if (team.length < row.teamSize) {
    for (const mon of placeholderTeam(run, ctx, entry, { ...row, teamSize: row.teamSize + team.length })) {
      if (team.length >= row.teamSize) break;
      const line = dex.lineOf[mon.species];
      if (!lines.has(line)) { lines.add(line); team.push(mon); }
    }
  }
  return team;
}

function placeholderTeam(run, ctx, entry, row) {
  const { dex, data } = ctx;
  const level = row.level;
  const candidates = [];
  for (const root of Object.keys(dex.lines)) {
    const stages = dex.highestLegalStages(root, level).filter((k) => !entry.theme || data.pokemonByKey[k].types.includes(entry.theme));
    const p = stages.length && data.pokemonByKey[stages[0]];
    if (!p || p.isMythical || (p.isLegendary && row.order < 13)) continue;
    candidates.push(stages);
  }
  const team = [];
  const pool = [...candidates];
  while (team.length < row.teamSize && pool.length) {
    const i = Math.floor(nextRandom(run) * pool.length);
    const [stages] = pool.splice(i, 1);
    team.push(opponentMon(run, ctx, stages[Math.floor(nextRandom(run) * stages.length)], level, row.order));
  }
  return team;
}

export function opponentTeam(run, ctx) {
  const opp = run.opponent;
  if (opp.pooled) return { team: opp.team, script: [], setName: "Random team" };
  if (opp.placeholder) return { team: opp.team, script: [], setName: "Placeholder team" };
  const entry = leaderFor(run, ctx, opp.order);
  const set = entry.sets[opp.setIndex];
  return { team: set.team.map((m) => ({ ...m, level: opp.level })), script: set.script ?? [], setName: set.name };
}

// ===============================
// BATTLE
// ===============================

export function startBattle(run, ctx) {
  if (run.pendingMoves.length) return { ok: false, reason: "Decide on the new moves first." };
  const foe = opponentTeam(run, ctx);
  const bag = {};
  for (const [id, count] of Object.entries(run.settings.modes?.noitems ? {} : run.bag)) {
    const item = ITEMS[id];
    if (item?.kind === "bag" && item.battle) bag[id] = { name: item.name, count, effect: item.effect };
  }
  const title = run.opponent.title === "Rival" ? "Rival" : run.opponent.title;
  // Mono type: Pokémon that are not of the type yet stay on the bench (unless that would leave nobody to fight)
  let roster = run.team.filter((m) => !benched(run, ctx, m));
  if (!roster.length) roster = [...run.team];
  run.battleUids = roster.map((m) => m.uid);
  const battle = Battle.create(ctx.data, {
    seed: Math.floor(nextRandom(run) * 2 ** 32),
    terrain: run.opponent.theme ?? "normal", // Camouflage turns into the arena's type
    sides: [
      { name: "You", isPlayer: true, team: roster.map((m) => ({ ...m, level: m.level + levelBump(run) })), bag, badge: withTrainerEffects(battleBonus(run, ctx.rules), run), bonus: run.perks?.tree },
      { name: `${title} ${run.opponent.name}`, team: foe.team, script: foe.script },
    ],
  });
  run.battle = battle.state;
  run.screen = "battle";
  return { ok: true, battle, events: battle.takeEvents() };
}

// A Pokémon's stats as the battle will use them: its level (with the Training / Nate bump), then the gym badges, the Skill Tree and the trainer perks.
// The details window shows these next to the plain ones. It builds a small battle with the same arguments as startBattle, and reads the numbers back.
export function battleStats(run, ctx, mon) {
  const b = Battle.create(ctx.data, {
    seed: 1,
    sides: [
      { name: "You", isPlayer: true, team: [{ ...mon, level: mon.level + levelBump(run) }], bag: {}, badge: withTrainerEffects(battleBonus(run, ctx.rules), run), bonus: run.perks?.tree },
      { name: "Test", team: [{ species: "magikarp", level: 5, moves: ["splash"] }] },
    ],
  });
  const m = b.state.sides[0].team[0];
  return { ...m.stats, hp: m.maxHp, level: m.level };
}

// Trainer perks that work in battle: Silver (+1 level in the first gym), Nate (+1 level at every gym)
function levelBump(run) {
  const fx = run.charFx ?? {};
  const gym = run.order >= 1 && run.order <= 8;
  return (gym && run.order === 1 ? fx["level-first"] ?? 0 : 0) + (gym ? (fx["level-gyms"] ?? 0) + (run.perks?.training ?? 0) : 0); // Nate, and the tree's Training
}

// Type power (chili, cilan, cress), accuracy (buck) and potion perks ride along with the badge effects the engine already reads
function withTrainerEffects(bonus, run) {
  const fx = run.charFx;
  if (!fx) return bonus;
  const effects = { ...(bonus?.effects ?? {}) };
  for (const [type, pct] of Object.entries(fx.power ?? {})) effects[`power-${type}`] = pct / 100;
  for (const [type, pct] of Object.entries(fx.acc ?? {})) effects[`acc-${type}`] = pct / 100;
  if (fx.potion) effects.potion = fx.potion;
  // Whole-team stat perks (Buck, Cheren, Rosa, Barry, Red) add to the badge stat bonuses
  const stats = { ...(bonus?.stats ?? {}) };
  for (const [stat, pct] of Object.entries(fx.stat ?? {})) {
    for (const k of stat === "all" ? ["atk", "def", "spa", "spd", "spe"] : [stat]) stats[k] = (stats[k] ?? 0) + pct / 100;
  }
  return { ...(bonus ?? { names: {} }), stats, effects };
}

// After the battle: permadeath, items, then offers (or the end of the run)
export function finishBattle(run, ctx) {
  const st = run.battle;
  const won = st.winner === 0;
  const side = st.sides[0];
  const survivors = [];
  const roster = (run.battleUids ?? run.team.map((m) => m.uid)).map((uid) => run.team.find((m) => m.uid === uid));
  const bench = run.team.filter((m) => !roster.includes(m)); // (Mono type: waiting for their type)
  side.team.forEach((bm, i) => {
    const mon = roster[i];
    // Items that are only used up for the length of the battle (the Focus Sash)
    const keeps = RESTORED_AFTER_BATTLE.has(bm.consumedItem) && !bm.item ? bm.consumedItem : null;
    const saves = (run.charFx?.revive ?? 0) + (run.perks?.revive ?? 0); // Kris, and the tree's Second Chance
    if (bm.fainted && won && (run.revivesUsed ?? 0) < saves) {
      // Once per source and run, a Pokémon that fell in a won battle is saved
      run.revivesUsed = (run.revivesUsed ?? 0) + 1;
      mon.item = bm.item ?? keeps ?? mon.item;
      survivors.push(mon);
      (run.revivedNow ??= []).push(displayName(ctx, mon));
      return;
    }
    if (bm.fainted) {
      // Permadeath: gone for good. Its held item (if not used up) returns to the bag.
      if (bm.item) addToBag(run, bm.item);
      else if (keeps) addToBag(run, keeps);
      run.fallen.push({ species: mon.species, name: displayName(ctx, mon), level: mon.level, order: run.order, opponent: run.opponent.name });
      return;
    }
    if (bm.item) mon.item = bm.item;
    else if (keeps) mon.item = keeps;
    else if (bm.consumedItem) mon.item = null; // single use: lost for good
    // Sketch is permanent: the sketched move replaces the Sketch slot for the rest of the run
    for (const { index, move } of bm.sketched ?? []) mon.moves[index] = move;
    // (knocked off / swapped away items come back after battle)
    survivors.push(mon);
  });
  const alive = new Set(survivors);
  run.team = run.team.filter((m) => alive.has(m) || bench.includes(m)); // (keeps the team order)
  delete run.battleUids;
  for (const [id, n] of Object.entries(side.usedItems ?? {})) removeFromBag(run, id, n);
  run.lastBattle = { won, order: run.order, opponent: run.opponent.name, fallen: run.fallen.filter((f) => f.order === run.order) };
  if (run.revivedNow) { run.lastBattle.revived = run.revivedNow; delete run.revivedNow; } // Kris saved someone
  run.battle = null;

  // Rewards for a win: prize money and a TM (§3g, §3h)
  if (won) {
    const m = ctx.rules.money ?? { perBattle: 150, flawlessBonus: 50 };
    let prize = m.perBattle * run.order;
    const flawless = run.lastBattle.fallen.length === 0;
    if (flawless) prize = Math.round(prize * (1 + m.flawlessBonus / 100));
    // Gym badge (§3k): the leader's badge is unlocked for good (saved by the screen code); the equipped badges' perks count now
    const badge = run.settings.path !== "evil" && run.order >= 1 && run.order <= 8 ? { gen: run.opponent.gen ?? run.settings.gen, order: run.opponent.gymOrder ?? run.order } : null; // (the gym's own badge, even when the gyms are random)
    prize = Math.round(prize * (1 + perkN(run, ctx, "wallet"))); // Lucky Wallet badge
    if (run.charFx?.prize) prize = Math.round(prize * (1 + run.charFx.prize / 100)); // Hugh: more money from every battle
    // Interest badge: a share of the money you held before this prize (up to a cap)
    const bank = interestOf(run, ctx);
    const interest = bank ? Math.min(bank.cap, Math.floor(run.money * bank.rate)) : 0;
    run.money += prize + interest;
    const tm = rollTM(run, ctx);
    if (tm) run.tms.push(tm);
    const extraTms = [];
    if (nextRandom(run) < perkN(run, ctx, "tm")) { // TM Master badge: a chance of one more TM
      const t = rollTM(run, ctx);
      if (t && !run.tms.includes(t)) { run.tms.push(t); extraTms.push(t); }
    }
    run.lastBattle.rewards = { money: prize, interest, flawless, tm, extraTms, badge };
    // The Gauntlet: the rival of a chapter is beaten, on to the next region (its leaders, its rival, 6 levels more)
    if (isGauntlet(run) && run.order >= FINAL_ORDER && run.chapter < GAUNTLET_CHAPTERS - 1 && run.team.length) {
      const done = ctx.leaders[run.settings.gen].region;
      run.chapter += 1;
      run.settings.gen = run.chapterGens[run.chapter];
      run.rival = pickOne(run, leaderFor(run, ctx, FINAL_ORDER).options);
      run.chapterJustEnded = true;
      (run.messages ??= []).push(`Chapter ${run.chapter} of ${GAUNTLET_CHAPTERS} cleared: ${done}! Next up: ${ctx.leaders[run.settings.gen].region}.`);
    }
    // Reveal who's next, so recruit choices can be based on it
    if ((run.order < FINAL_ORDER || run.chapterJustEnded) && run.team.length) run.nextOpponent = chooseOpponent(run, ctx, nextOrder(run));
  }

  if (!won || !run.team.length) {
    run.screen = "over";
    return;
  }
  const chapterEnded = !!run.chapterJustEnded; // (the Gauntlet goes on)
  delete run.chapterJustEnded;
  if (run.order >= FINAL_ORDER && !chapterEnded) {
    run.screen = "won";
    return;
  }
  const row = chapterEnded ? rowFor(ctx, 13) : rowFor(ctx, run.order); // (the rival's row has no recruit screen)
  if (row.recruitOptions > 0 && !run.settings.fixedSix) { // Fixed Six: no recruit screens after the draft
    const level = playerLevelFor(ctx, nextOrder(run), chapterBump(run));
    // Replacement picks: +1 pick and +1 card per Pokémon lost this battle (DESIGN.md §3a)
    const lost = run.lastBattle.fallen.length;
    const bonus = Math.min(REPLACEMENT_PICK_CAP, lost, Math.max(0, 6 - run.team.length));
    const extra = perkN(run, ctx, "recruit", { picks: 0, cards: 0 }); // Extra Recruit badge
    const extraPicks = extra.picks + (run.perks?.recruitPicks ?? 0); // + the skill tree's Wide Choice
    const extraCards = extra.cards + perkN(run, ctx, "scout") + (run.perks?.recruitCards ?? 0); // Extra Recruit and Scout badges, and the tree's Extra Recruit
    run.offer = makeRecruitOffer(run, ctx, { count: row.recruitOptions + bonus + extraCards, picks: row.recruitPicks + bonus + extraPicks, odds: row.odds, level });
    run.offer.replacementPicks = bonus;
    // Hilda and Bianca: the first recruit screen of the run has an extra Rare card / an extra free reroll
    if (run.order === 1 && (run.charFx?.["rare-first"] || run.perks?.rareFirst)) addCardOfTier(run, ctx, run.offer, "rare");
    if (run.order === 1 && run.charFx?.["free-reroll-first"]) run.offer.rerollsLeft += run.charFx["free-reroll-first"];
    // Skills: the Pokémon you picked for the first screen, and the Legendary / Mythical for the later ones
    const picks = run.settings.picks ?? {};
    if (run.order === 1 && picks.encounter) guaranteeOption(run, ctx, picks.encounter);
    run.picksUsed ??= {};
    for (const [slot, from] of [["legend", 7], ["mythic", 11]]) {
      if (!picks[slot] || run.picksUsed[slot] || run.order < from) continue;
      guaranteeOption(run, ctx, picks[slot]);
      if (run.offer.options.some((o) => o.spec.species === picks[slot])) run.picksUsed[slot] = true;
    }
    run.screen = "recruit";
  } else {
    startItemOffer(run, ctx);
  }
}
