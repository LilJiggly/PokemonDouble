// =====================================================
// BATTLE AI
// -----------------------------------------------------
// Scores every move + target for each active Pokémon
// and picks a good one. Follows a team set's script
// (e.g. "turn 1: Solrock uses Will-O-Wisp on its ally")
// and knows a few doubles tricks on its own.
// =====================================================

import { nextRandom } from "./rng.js";
import { CHOICE_ITEMS } from "./items.js";

const WEATHER_OF = { "rain-dance": "rain", "sunny-day": "sun", sandstorm: "sand", hail: "hail" };
const STATUS_OF_AILMENT = { burn: "brn", paralysis: "par", sleep: "slp", freeze: "frz", poison: "psn" };
// Abilities that like having a status condition
const LIKES_STATUS = new Set(["guts", "flare-boost", "toxic-boost", "quick-feet", "marvel-scale", "poison-heal"]);

const MOLD_BREAKERS = new Set(["mold-breaker", "turboblaze", "teravolt"]);

// Would this stat drop just fail? (Clear Body, Mist, a substitute…) The AI shouldn't keep trying it.
function blocksStatDrop(battle, user, target, stat) {
  if (target.volatile.substitute) return true;
  if (battle.state.sides[target.side].conditions.mist) return true;
  if (MOLD_BREAKERS.has(user.ability)) return false;
  const ab = target.ability;
  return ab === "clear-body" || ab === "white-smoke" || (ab === "hyper-cutter" && stat === "atk")
    || (ab === "keen-eye" && stat === "accuracy") || (ab === "big-pecks" && stat === "def");
}

// Would this status condition just fail on the target?
function blocksStatus(battle, user, target, status) {
  if (target.volatile.substitute || battle.state.sides[target.side].conditions.safeguard) return true;
  if (MOLD_BREAKERS.has(user.ability)) return false;
  const ab = target.ability;
  return (ab === "immunity" && (status === "psn" || status === "tox")) || (ab === "limber" && status === "par")
    || ((ab === "insomnia" || ab === "vital-spirit") && status === "slp") || (ab === "water-veil" && status === "brn")
    || (ab === "magma-armor" && status === "frz") || (ab === "leaf-guard" && battle.weather() === "sun");
}

// ===============================
// PUBLIC
// ===============================

export function chooseTurn(battle, sideIndex) {
  const req = battle.getRequest(sideIndex);
  if (req.type !== "move") return [];
  const choices = [];
  let focusTarget = null;

  for (const slotReq of req.slots) {
    const mon = battle.monAt(sideIndex, slotReq.slot);
    if (slotReq.forced) {
      choices.push({ slot: slotReq.slot, type: "move", move: 0 });
      continue;
    }
    const scripted = scriptChoice(battle, mon, slotReq, choices);
    if (scripted) {
      choices.push(scripted);
      continue;
    }
    const options = scoreOptions(battle, mon, slotReq, choices, focusTarget);
    const choice = pickOption(battle, options);
    choices.push({ slot: slotReq.slot, type: "move", move: choice.move, target: choice.target });
    if (choice.damaging && choice.target) focusTarget = choice.target;
  }
  return choices;
}

export function chooseSwitches(battle, sideIndex) {
  const req = battle.getRequest(sideIndex);
  if (req.type !== "switch") return [];
  const used = new Set();
  return req.slots.map(({ slot }) => {
    const options = battle.bench(sideIndex).filter((m) => !used.has(m.teamIndex));
    let best = options[0];
    let bestScore = -Infinity;
    for (const m of options) {
      const s = matchupScore(battle, m) + nextRandom(battle.state) * 10;
      if (s > bestScore) { best = m; bestScore = s; }
    }
    used.add(best.teamIndex);
    return { slot, teamIndex: best.teamIndex };
  });
}

// ===============================
// SCRIPT (team set strategy)
// ===============================

function scriptChoice(battle, mon, slotReq, earlier) {
  const side = battle.state.sides[mon.side];
  const step = side.script.find((s) => s.turn === battle.state.turn && s.species === mon.species);
  if (!step) return null;
  const moveOpt = slotReq.moves.find((m) => m.id === step.move && !m.disabled);
  if (!moveOpt) return null;

  let target = null;
  if (step.target === "ally") {
    const ally = battle.allyOf(mon);
    if (!ally) return null;
    target = battle.ref(ally);
  } else if (step.target === "foe" || ["selected-pokemon", "selected-pokemon-me-first"].includes(moveOpt.target)) {
    // The foe the partner can hurt the most (or the healthiest one)
    const foes = battle.foesOf(mon);
    if (!foes.length) return null;
    const partner = battle.allyOf(mon);
    let best = foes[0];
    let bestScore = -Infinity;
    for (const f of foes) {
      const s = partner ? bestDamagePct(battle, partner, f) : f.hp / f.maxHp;
      if (s > bestScore) { best = f; bestScore = s; }
    }
    const already = earlier.find((c) => c.target);
    target = already?.target ?? battle.ref(best);
  }
  return { slot: slotReq.slot, type: "move", move: moveOpt.index, target };
}

// ===============================
// SCORING
// ===============================

function scoreOptions(battle, mon, slotReq, earlier, focusTarget) {
  const options = [];
  if (slotReq.struggle) return [{ move: 0, target: null, score: 1 }];
  const ally = battle.allyOf(mon);
  const allyChoice = ally && earlier.find((c) => c.slot === battle.slotOf(ally));

  for (const m of slotReq.moves) {
    if (m.disabled) continue;
    const move = battle.move(m.id);
    const single = ["selected-pokemon", "selected-pokemon-me-first"].includes(move.target);
    const targets = single ? battle.activeMons().filter((t) => t !== mon) : [null];

    for (const t of targets) {
      let score;
      let damaging = false;
      if (move.category !== "status") {
        damaging = true;
        if (t && t.side === mon.side) continue; // don't attack the partner
        score = damageScore(battle, mon, move, t);
        // Future Sight / Doom Desire fail on a slot that already has one coming (from before, or from the partner this turn)
        if (["future-sight", "doom-desire"].includes(move.key) && t) {
          const slot = battle.slotOf(t);
          const coming = battle.state.sides[t.side].future?.[slot];
          const partnerAims = earlier.some((c) => c.target && c.target.side === t.side && c.target.slot === slot && ["future-sight", "doom-desire"].includes(ally?.moves[c.move]?.id));
          if (coming || partnerAims) score = -100;
        }
        if (t && focusTarget && focusTarget.side === t.side && focusTarget.slot === battle.slotOf(t)) score *= 1.15;
      } else {
        score = statusScore(battle, mon, move, t, ally, allyChoice);
        // A Choice item locks the holder into the first move it uses: never open with a status or setup move
        if ((battle.item(mon) in CHOICE_ITEMS) && !mon.volatile.choiceLock) score = Math.min(score, -80);
        // Sleep clause: never put a second foe to sleep, or both in the same turn
        if (isSleepMove(move) && sleepClause(battle, mon, ally, earlier)) score = -100;
      }
      options.push({ move: m.index, target: t ? battle.ref(t) : null, score, damaging });
    }
  }
  return options.length ? options : [{ move: 0, target: null, score: 0 }];
}

// Sleep moves: the ones that put a foe to sleep (Spore, Hypnosis, Sleep Powder, Yawn, Dark Void…), not Rest
const isSleepMove = (move) => move.meta?.ailment === "sleep" || move.meta?.ailment === "yawn" || move.key === "dark-void";

// Is a foe already asleep (or about to be), or did the partner just choose a sleep move this turn?
function sleepClause(battle, mon, ally, earlier) {
  if (battle.foesOf(mon).some((f) => f.status === "slp" || f.volatile.yawn)) return true;
  return earlier.some((c) => c.type === "move" && ally && isSleepMove(battle.move(ally.moves[c.move]?.id)) );
}

function pickOption(battle, options) {
  options.sort((a, b) => b.score - a.score);
  const [best, second] = options;
  if (second && second.score > best.score * 0.75 && nextRandom(battle.state) < 0.25) return second;
  return best;
}

function wouldBeImmune(battle, user, move, target) {
  const type = battle.moveType(user, move);
  if (battle.effectiveness(type, target) === 0) return true;
  const ab = target.ability;
  const absorbs = { "volt-absorb": "electric", "water-absorb": "water", "dry-skin": "water", "motor-drive": "electric",
    "flash-fire": "fire", "lightning-rod": "electric", "storm-drain": "water", "sap-sipper": "grass" };
  if (absorbs[ab] === type && !["mold-breaker", "turboblaze", "teravolt"].includes(user.ability)) return true;
  if (ab === "wonder-guard" && battle.effectiveness(type, target) <= 1) return true;
  return false;
}

// Expected % of the target's current HP removed (0–100+)
function estimateDamage(battle, user, move, target, spread) {
  if (wouldBeImmune(battle, user, move, target)) return 0;
  const fixed = { "seismic-toss": user.level, "night-shade": user.level, "dragon-rage": 40, "sonic-boom": 20,
    "super-fang": Math.floor(target.hp / 2) }[move.key];
  let dmg;
  if (fixed !== undefined) dmg = fixed;
  else {
    battle.currentMove = { user, move, moldBreaker: ["mold-breaker", "turboblaze", "teravolt"].includes(user.ability) };
    try {
      dmg = battle.calcDamage(user, target, move, { type: battle.moveType(user, move), crit: false, spread, roll: 92 });
    } finally {
      battle.currentMove = null;
    }
    if (move.meta?.minHits) dmg *= (move.meta.minHits + move.meta.maxHits) / 2;
  }
  return dmg;
}

function bestDamagePct(battle, user, target) {
  let best = 0;
  for (const m of user.moves) {
    const move = battle.move(m.id);
    if (move.category === "status" || m.pp <= 0 || (move.key === "last-resort" && !battle.lastResortReady(user))) continue;
    best = Math.max(best, Math.min(1, estimateDamage(battle, user, move, target, false) / target.hp));
  }
  return best;
}

function damageScore(battle, user, move, chosen) {
  const acc = (move.accuracy ?? 100) / 100;
  const targets = chosen ? [chosen]
    : move.target === "all-opponents" ? battle.foesOf(user)
      : move.target === "all-other-pokemon" ? battle.activeMons().filter((m) => m !== user)
        : battle.foesOf(user);
  const spread = targets.length > 1 && move.target !== "random-opponent";
  let score = 0;
  let hitsFoe = false; // does the move do anything to an opponent?
  for (const t of targets) {
    const dmg = estimateDamage(battle, user, move, t, spread);
    if (t.side !== user.side && dmg > 0) hitsFoe = true;
    const pct = Math.min(dmg, t.hp) / t.maxHp;
    let s = pct * 100;
    if (dmg >= t.hp) s += 40;
    if (t.side === user.side) {
      // Hitting the partner with a spread move
      s = dmg >= t.hp ? -150 : -s * 1.5;
      if (t.volatile.protect || t.volatile.pendingMove === "protect" || t.volatile.pendingMove === "detect") s = 0;
    }
    score += move.target === "random-opponent" ? s / targets.length : s;
  }
  score *= acc;
  if (!hitsFoe && !["future-sight", "doom-desire"].includes(move.key)) score = Math.min(score, -40); // immune foes (Flying vs Ground…): don't keep trying it
  if (move.key === "self-destruct" || move.key === "explosion") score -= 60 * (user.hp / user.maxHp);
  if (move.key === "fake-out") score = user.volatile.firstTurn === false ? -100 : score + 40;
  if (move.key === "last-resort" && !battle.lastResortReady(user)) score = -100; // it would just fail
  // Moves that fail unless something is true: don't spam them
  if (move.key === "dream-eater" && !(chosen && chosen.status === "slp")) score = -100;
  if (move.key === "snore" && user.status !== "slp") score = -100;
  if (move.key === "spit-up" && !user.volatile.stockpile) score = -100;
  if (move.key === "sucker-punch") score *= 0.7; // only works if the target is about to attack: a gamble
  if (move.priority > 0) score += 5;
  if (RECHARGE_MOVES.has(move.key)) score *= 0.8;
  return score;
}

const RECHARGE_MOVES = new Set(["hyper-beam", "giga-impact", "blast-burn", "hydro-cannon", "frenzy-plant", "rock-wrecker", "roar-of-time"]);

function teamBenefitsFromWeather(battle, mon, weather) {
  const team = battle.state.sides[mon.side].team.filter((m) => !m.fainted);
  return team.some((m) => {
    const ab = m.ability;
    const moves = m.moves.map((x) => battle.move(x.id));
    if (weather === "rain") return ab === "swift-swim" || ab === "rain-dish" || ab === "hydration" || moves.some((x) => x.type === "water" && x.category !== "status");
    if (weather === "sun") return ab === "chlorophyll" || ab === "solar-power" || ab === "flower-gift" || moves.some((x) => x.type === "fire" && x.category !== "status");
    if (weather === "sand") return m.types.includes("rock") || ab === "sand-veil" || ab === "sand-force" || ab === "sand-rush";
    if (weather === "hail") return m.types.includes("ice") || ab === "snow-cloak" || ab === "ice-body";
    return false;
  });
}

function statusScore(battle, mon, move, target, ally, allyChoice) {
  const key = move.key;
  const meta = move.meta ?? {};
  const field = battle.state.field;
  const foes = battle.foesOf(mon);
  const hpPct = mon.hp / mon.maxHp;

  // Moves that only make sense against a foe
  const foeOnly = new Set(["disable", "spite", "psycho-shift", "transform", "mimic", "mirror-move", "me-first", "sketch",
    "soak", "simple-beam", "entrainment", "guard-split", "power-split", "telekinesis", "quash", "reflect-type"]);
  if (foeOnly.has(key) && (!target || target.side === mon.side)) return -100;

  if (WEATHER_OF[key]) {
    const w = WEATHER_OF[key];
    return field.weather === w ? -50 : teamBenefitsFromWeather(battle, mon, w) ? 75 : 5;
  }
  switch (key) {
    case "protect": case "detect": {
      if ((mon.volatile.protectCount ?? 0) > 0) return -50;
      let s = 8;
      if (hpPct < 0.25) s += 25;
      const allyMove = allyChoice && ally && ally.moves[allyChoice.move] && battle.move(ally.moves[allyChoice.move].id);
      if (allyMove && allyMove.target === "all-other-pokemon" && allyMove.category !== "status") s += 80;
      return s;
    }
    case "helping-hand":
      return ally && ally.moves.some((m) => battle.move(m.id).category !== "status") ? 35 : -50;
    case "follow-me":
      return ally && ally.hp / ally.maxHp < 0.5 ? 35 : 10;
    case "trick-room": {
      if (field.trickRoom > 0) return -80;
      const mine = [mon, ally].filter(Boolean).reduce((a, m) => a + battle.speed(m), 0);
      const theirs = foes.reduce((a, m) => a + battle.speed(m), 0);
      return mine < theirs ? 85 : -40;
    }
    case "baton-pass": { // only worth it with something to hand over, and someone to hand it to
      if (!battle.bench(mon.side).length) return -100;
      const v = mon.volatile;
      const worth = Object.values(mon.boosts).reduce((a, n) => a + Math.max(0, n), 0) > 0 || v.substitute || v.aquaRing || v.ingrain || v.focusEnergy || v.magnetRise;
      return worth ? 45 : -60;
    }
    case "reflect": return battle.state.sides[mon.side].conditions.reflect ? -50 : 45;
    case "light-screen": return battle.state.sides[mon.side].conditions.lightScreen ? -50 : 45;
    case "tailwind": return battle.state.sides[mon.side].conditions.tailwind ? -50 : 50;
    case "taunt":
      if (!target || target.side === mon.side || target.volatile.taunt) return -50;
      return target.moves.some((m) => battle.move(m.id).category === "status") ? 35 : 5;
    case "substitute": return mon.volatile.substitute || hpPct < 0.5 ? -50 : 20;
    case "ingrain": return mon.volatile.ingrain ? -50 : hpPct < 0.85 ? 25 : 8;
    case "gravity": return field.gravity > 0 ? -50 : foes.some((f) => !battle.isGrounded(f)) && ![mon, ally].some((m) => m && !battle.isGrounded(m)) ? 40 : 5;
    case "disable": return target.volatile.disabled || !target.volatile.lastMove ? -50 : 25;
    case "spite": return target.volatile.lastMove ? 12 : -50;
    case "mimic": case "mirror-move": case "sketch": return target.volatile.lastMove ? 22 : -50;
    case "copycat": return field.previousMove ? 22 : -50;
    case "assist": return battle.state.sides[mon.side].team.some((m) => m !== mon && m.moves.length) ? 25 : -50;
    case "me-first": return 8;
    case "transform": return mon.volatile.transformed || target.volatile.transformed ? -100
      : Object.values(target.stats).reduce((a, b) => a + b, 0) > Object.values(mon.stats).reduce((a, b) => a + b, 0) * 1.15 ? 40 : 3;
    case "psycho-shift": return mon.status && !target.status ? 45 : -60;
    case "power-trick": return mon.volatile.powerTrick ? -40 : mon.stats.def > mon.stats.atk * 1.4 && mon.moves.some((m) => battle.move(m.id).category === "physical") ? 40 : -30;
    case "recycle": return mon.consumedItem && !mon.item ? 30 : -50;
    case "imprison": return foes.some((f) => f.moves.some((m) => mon.moves.some((mm) => mm.id === m.id))) ? 30 : -40;
    case "grudge": return hpPct < 0.3 ? 15 : -20;
    case "magic-coat": return foes.some((f) => f.moves.some((m) => battle.move(m.id).category === "status")) ? 15 : 3;
    case "snatch": return 8;
    case "mud-sport": return field.mudSport ? -50 : foes.some((f) => f.moves.some((m) => battle.move(m.id).type === "electric" && battle.move(m.id).category !== "status")) ? 25 : -40;
    case "water-sport": return field.waterSport ? -50 : foes.some((f) => f.moves.some((m) => battle.move(m.id).type === "fire" && battle.move(m.id).category !== "status")) ? 25 : -40;
    case "conversion": case "conversion-2": case "camouflage": return 3;
    case "wide-guard": return foes.some((f) => ["all-opponents", "all-other-pokemon"].includes(battle.move(f.moves[0]?.id ?? "splash").target)) ? 15 : 4;
    case "quick-guard": return 8;
    case "rage-powder": return ally && ally.hp / ally.maxHp < 0.5 ? 35 : 10;
    case "heal-pulse": return target && target.side === mon.side && target.hp / target.maxHp < 0.5 ? 55 : -50;
    case "after-you": return -30;
    case "ally-switch": return ally ? 3 : -80;
    case "bestow": return mon.item && ally && !ally.item ? 12 : -50;
    case "wonder-room": return field.wonderRoom > 0 ? -40 : 6;
    case "magic-room": return field.magicRoom > 0 ? -40 : mon.item ? 4 : 12;
    case "guard-split": case "power-split": return 12;
    case "soak": return target.types.includes("fire") || target.types.includes("ground") || target.types.includes("rock") ? 20 : 5;
    case "simple-beam": case "entrainment": return 8;
    case "telekinesis": return target.volatile.telekinesis ? -50 : 8;
    case "quash": return 6;
    case "reflect-type": return 4;
    case "autotomize": return mon.boosts.spe >= 4 ? -20 : battle.speed(mon) < Math.max(...foes.map((f) => battle.speed(f))) ? 30 : 8;
    case "nightmare": return target && target.side !== mon.side && target.status === "slp" && !target.volatile.nightmare ? 45 : -100;
    case "swallow": return mon.volatile.stockpile && hpPct < 0.6 ? 50 : -100;
    case "stockpile": return (mon.volatile.stockpile ?? 0) >= 3 ? -50 : 10;
    case "haze": {
      const foeBoosts = foes.reduce((a, f) => a + Object.values(f.boosts).reduce((x, y) => x + Math.max(0, y), 0), 0);
      return foeBoosts >= 2 ? 50 : -20;
    }
  }

  if (meta.category === "heal") return hpPct < 0.5 ? 60 : hpPct < 0.75 ? 20 : -30;

  if (["user", "user-and-allies"].includes(move.target) && move.statChanges.length) {
    let s = 0, room = false;
    for (const { stat, change } of move.statChanges) {
      const stage = mon.boosts[stat] ?? 0;
      if (change > 0 && stage < 6) room = true;
      if (stat === "atk" && change > 0 && !mon.moves.some((m) => battle.move(m.id).category === "physical")) continue; // nothing to power up
      if (stat === "spa" && change > 0 && !mon.moves.some((m) => battle.move(m.id).category === "special")) continue;
      if (change > 0 && stage < 4) s += (stat === "spe" && foes.some((f) => battle.speed(f) > battle.speed(mon)) ? 30 : 18) * Math.min(change, 2);
    }
    if (move.statChanges.some((c) => c.change > 0) && !room) return -100; // everything it raises is at +6 already: it would do nothing
    if (s === 0) return -30; // nothing worth raising (or nearly maxed): don't spend the turn
    return hpPct > 0.6 ? s : s * 0.3;
  }

  if (!target) return 5;
  const isAlly = target.side === mon.side;

  if (meta.category === "ailment" || meta.category === "swagger") {
    const status = STATUS_OF_AILMENT[meta.ailment] ?? (key === "toxic" ? "tox" : null);
    if (status) {
      if (target.status) return -100;
      if (!isAlly && blocksStatus(battle, mon, target, status)) return -100;
      if (status === "brn" && target.types.includes("fire")) return -100;
      if ((status === "psn" || status === "tox") && (target.types.includes("poison") || target.types.includes("steel"))) return -100;
      if (key === "thunder-wave" && battle.effectiveness("electric", target) === 0) return -100;
      if (isAlly) return LIKES_STATUS.has(target.ability) && status !== "slp" && status !== "frz" ? 120 : -200;
      if (LIKES_STATUS.has(target.ability)) return -40;
      if (status === "slp") return 60;
      if (status === "par") return battle.speed(target) > battle.speed(mon) ? 45 : 30;
      if (status === "brn") return target.stats.atk > target.stats.spa ? 45 : 20;
      if (status === "tox") return 35;
      return 25;
    }
    if (isAlly) return -200;
    if (target.volatile.substitute || battle.state.sides[target.side].conditions.safeguard) return -100;
    if (meta.ailment === "confusion") return target.volatile.confusion || (target.ability === "own-tempo" && !MOLD_BREAKERS.has(mon.ability)) ? -100 : 25;
    if (meta.ailment === "yawn") return target.status || target.volatile.yawn || ["insomnia", "vital-spirit"].includes(target.ability) ? -100 : 40;
    if (meta.ailment === "leech-seed") return target.types.includes("grass") || target.volatile.leechSeed ? -50 : 30;
    return 10;
  }

  if (meta.category === "net-good-stats" && move.statChanges.length) {
    if (isAlly) return -100;
    let s = 0;
    // A drop is only worth a turn when it helps something we do (our attacks, or the foe's best attacks), and not again once the target is at -2
    const mine = [mon, ally].filter((m) => m && !m.fainted).flatMap((m) => m.moves.map((x) => battle.move(x.id)));
    const uses = (cat) => mine.some((m) => m.category === cat);
    const foeUses = (cat) => target.moves.some((m) => battle.move(m.id).category === cat);
    for (const { stat, change } of move.statChanges) {
      if (change >= 0 || target.boosts[stat] <= -2 || blocksStatDrop(battle, mon, target, stat)) continue;
      const useful = stat === "def" ? uses("physical") : stat === "spd" ? uses("special")
        : stat === "atk" ? foeUses("physical") : stat === "spa" ? foeUses("special")
          : stat === "spe" ? battle.speed(target) > battle.speed(mon) : false;
      s += (useful ? 12 : 3) * -change;
    }
    if (s === 0) return -100; // nothing would happen (Clear Body, Mist, already very low…)
    // Lower defenses before the partner attacks
    if (ally && move.statChanges.some((c) => c.stat === "def" || c.stat === "spd")) s += 10;
    return s;
  }
  return 5;
}

// How well a Pokémon would do against the current foes (for replacements)
function matchupScore(battle, mon) {
  const foes = battle.activeMons().filter((m) => m.side !== mon.side);
  let s = 0;
  for (const f of foes) s += bestDamagePct(battle, mon, f) * 100;
  return s + (mon.hp / mon.maxHp) * 20;
}
