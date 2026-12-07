// =====================================================
// BATTLE SCREEN
// -----------------------------------------------------
// Draws the battle (top screen), plays back the engine's
// events with animations and text, and collects the
// player's choices on the touch menu (bottom screen).
// =====================================================

import { chooseTurn, chooseSwitches } from "../engine/ai.js";
import { alignSprite, hovers } from "./sprite-align.js";
import { targetIcon, categoryIcon } from "./target-icon.js";
import { itemInfo } from "../game/item-catalog.js";
import { NATURES, STAT_NAMES } from "../engine/constants.js";
import { hiddenPowerOf } from "../engine/pokemon.js";

const PLAYER = 0;
const FOE = 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const posKey = (side, slot) => `${side}-${slot}`;
export const CATEGORY_LABEL = { physical: "Phys", special: "Spec", status: "Status" };
export const TARGET_LABEL = {
  "selected-pokemon": "One target",
  "selected-pokemon-me-first": "One target",
  "all-opponents": "Both foes",
  "all-other-pokemon": "All others",
  "random-opponent": "Random foe",
  user: "Self",
  ally: "Partner",
  "user-or-ally": "Self or partner",
  "users-field": "Your side",
  "user-and-allies": "Your side",
  "opponents-field": "Foe side",
  "entire-field": "Whole field",
  "all-pokemon": "Everyone",
  "specific-move": "Varies",
};

// Short line with category, power and accuracy for a move
export function moveStats(move, { withCategory = true } = {}) {
  const parts = withCategory ? [CATEGORY_LABEL[move.category]] : [];
  if (move.power) parts.push(`${move.power} power`);
  parts.push(move.accuracy ? `${move.accuracy}% accuracy` : "never misses");
  if (move.priority > 0) parts.push(`priority +${move.priority}`);
  if (move.priority < 0) parts.push(`priority ${move.priority}`);
  return parts.join(" · ");
}

const TEXT_SPEED = { normal: { char: 14, hold: 750 }, fast: { char: 5, hold: 350 } };

export class BattleScreen {
  // battle: Battle instance. opts: { data, onSave(state), onEnd(winner), terrain,
  //   trainer: { title, name, sprites: [url] } }
  constructor(battle, { data, onSave, onEnd, onForfeit = null, terrain = "normal", trainer = null, playerBack = null }) {
    this.terrain = terrain;
    this.playerBack = playerBack;
    this.trainer = trainer;
    this.battle = battle;
    this.data = data;
    this.onSave = onSave ?? (() => {});
    this.onEnd = onEnd ?? (() => {});
    this.onForfeit = onForfeit; // gives up the run (asked and handled by the run screens)
    this.scene = document.getElementById("scene");
    this.menu = document.getElementById("menu");
    this.textbox = document.getElementById("textbox");
    this.textEl = document.getElementById("text");
    this.turnBadge = document.getElementById("turnBadge");
    this.logLines = []; // everything said in this battle, for the Log button: { turn, text }
    // Reflect, Light Screen, Tailwind and Safeguard stay visible at the top while they are up
    this.scene.querySelectorAll(".cond-tags").forEach((el) => el.remove()); // tags of the previous battle
    this.condTags = document.createElement("div");
    this.condTags.className = "cond-tags";
    this.scene.appendChild(this.condTags);
    this.conds = { [PLAYER]: new Set(), [FOE]: new Set() };
    this.speed = localStorage.getItem("pd.textSpeed") === "fast" ? "fast" : "normal";
    this.view = {}; // what's shown at each position: { teamIndex, hp, maxHp, status }
    this.skip = null;

    this.textbox.onclick = () => this.skip?.();
    this.keyHandler = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        if (this.skip) { e.preventDefault(); this.skip(); }
      }
    };
    document.addEventListener("keydown", this.keyHandler);
  }

  destroy() {
    document.removeEventListener("keydown", this.keyHandler);
  }

  // ===============================
  // MAIN LOOP
  // ===============================

  async run({ resumed = false, initialEvents = [] } = {}) {
    this.clearScene();
    this.showWaiting();
    this.initParty();
    if (resumed) {
      this.renderFromState();
      await this.say("The battle continues!");
    } else {
      await this.trainerIntro();
      await this.play(initialEvents);
      this.onSave(this.battle.state);
    }

    const b = this.battle;
    while (b.state.phase !== "ended") {
      if (b.state.phase === "choose") {
        const playerChoices = await this.collectTurnChoices();
        const foeChoices = chooseTurn(b, FOE);
        this.showWaiting();
        const events = b.submitTurn([playerChoices, foeChoices]);
        this.onSave(b.state);
        await this.play(events);
      } else if (b.state.phase === "switch") {
        const req = b.getRequest(PLAYER);
        const playerSwitches = req.type === "switch" ? await this.collectReplacements(req) : [];
        const foeSwitches = chooseSwitches(b, FOE);
        this.showWaiting();
        const events = b.submitSwitches([playerSwitches, foeSwitches]);
        this.onSave(b.state);
        await this.play(events);
      }
    }
    if (b.state.winner === PLAYER) await this.trainerDefeat();
    this.onEnd(b.state.winner);
  }

  // After you win: the trainer you beat shows up again for a few seconds
  async trainerDefeat() {
    if (!this.trainer?.sprites?.length) return;
    const shown = document.createElement("div");
    shown.className = "trainer-intro";
    shown.innerHTML = this.trainer.sprites.map((src) => `<img src="${src}" alt="" onerror="this.remove()">`).join("");
    this.scene.appendChild(shown);
    shown.querySelectorAll("img").forEach((img) => alignSprite(img));
    await sleep(this.speed === "fast" ? 1300 : 2800);
    shown.classList.add("leave");
    await sleep(this.speed === "fast" ? 250 : 450);
    shown.remove();
  }

  // ===============================
  // SCENE RENDERING
  // ===============================

  sprite(side, slot) { return this.scene.querySelector(`.sprite[data-pos="${posKey(side, slot)}"]`); }
  hpbox(side, slot) { return this.scene.querySelector(`.hpbox[data-pos="${posKey(side, slot)}"]`); }

  clearScene() {
    this.view = {};
    for (const side of [PLAYER, FOE]) {
      for (const slot of [0, 1]) {
        const s = this.sprite(side, slot);
        s.className = `sprite ${side === PLAYER ? "player" : "foe"} s${slot}`;
        s.removeAttribute("src");
        this.hpbox(side, slot).classList.remove("visible");
      }
    }
    this.scene.dataset.weather = "";
    this.scene.dataset.terrain = this.terrain;
    this.turnBadge.textContent = "";
    this.conds = { [PLAYER]: new Set(), [FOE]: new Set() };
    this.renderConds();
  }

  // ===============================
  // TRAINER INTRO + PARTY BALLS
  // ===============================

  async trainerIntro() {
    if (!this.trainer?.sprites?.length) return;
    const intro = document.createElement("div");
    intro.className = "trainer-intro";
    intro.innerHTML = this.trainer.sprites.map((src) => `<img src="${src}" alt="" onerror="this.remove()">`).join("");
    this.scene.appendChild(intro);
    intro.querySelectorAll("img").forEach((img) => alignSprite(img)); // feet on the foe baseline
    let me = null;
    if (this.playerBack) {
      me = document.createElement("img");
      me.className = "player-trainer player enter-left";
      me.src = this.playerBack;
      me.alt = "";
      this.scene.appendChild(me);
      alignSprite(me); // feet on the player's line
    }
    await this.say(`${this.trainer.title} ${this.trainer.name} would like to battle!`);
    intro.classList.add("leave");
    me?.classList.add("leave-left");
    await sleep(this.speed === "fast" ? 250 : 450);
    intro.remove();
    me?.remove();
  }

  // Which team members have fainted, per side (from what the player has seen so far)
  initParty() {
    this.party = this.battle.state.sides.map((side) => side.team.map((m) => m.fainted));
    for (const side of [PLAYER, FOE]) {
      let bar = this.scene.querySelector(`.party-bar.${side === PLAYER ? "player" : "foe"}`);
      if (!bar) {
        bar = document.createElement("div");
        bar.className = `party-bar ${side === PLAYER ? "player" : "foe"}`;
        this.scene.appendChild(bar);
      }
    }
    this.renderParty();
  }

  renderParty() {
    for (const side of [PLAYER, FOE]) {
      const bar = this.scene.querySelector(`.party-bar.${side === PLAYER ? "player" : "foe"}`);
      bar.innerHTML = this.party[side].map((out) => `<img src="images/ui/ball.png" alt="" class="${out ? "out" : ""}">`).join("");
      bar.setAttribute("aria-label", `${this.party[side].filter((o) => !o).length} of ${this.party[side].length} Pokémon left`);
    }
  }

  // Draw everything straight from the battle state (used when resuming a save)
  renderFromState() {
    const st = this.battle.state;
    this.battleStarted = true; // resumed in the middle of a battle
    for (const side of st.sides) this.conds[side.index] = new Set(Object.keys(side.conditions ?? {}).filter((k) => side.conditions[k] > 0));
    this.renderConds();
    for (const side of st.sides) {
      for (const slot of [0, 1]) {
        const mon = this.battle.monAt(side.index, slot);
        if (mon && !mon.fainted) {
          this.placeMon(side.index, slot, mon.teamIndex, mon.hp, mon.maxHp, mon.volatile?.illusion ?? null);
          this.view[posKey(side.index, slot)].status = mon.status;
          const away = { air: "away-air", underground: "away-ground", underwater: "away-water", vanished: "away-ghost" }[mon.volatile?.charging?.invulnerable];
          if (away) this.sprite(side.index, slot).classList.add(away); // resumed in the middle of a Fly / Dig
          if (mon.volatile?.substitute) { const img = this.sprite(side.index, slot); img.src = this.dollUrl(side.index); alignSprite(img); } // resumed behind a Substitute
          this.drawHpbox(side.index, slot);
        }
      }
    }
    this.scene.dataset.weather = st.field.weather ?? "";
    this.turnBadge.textContent = `Turn ${st.turn}`;
  }

  monData(side, teamIndex) { return this.battle.state.sides[side].team[teamIndex]; }

  // The Substitute doll, in the sprite style that is picked (front for the foe, back for your side)
  dollUrl(side) {
    const mode = this.data.spriteMode;
    const dir = mode === "gen5-ani" ? "gen5-ani" : mode === "gen4" ? "gen4" : "gen5";
    return `images/sprites/${dir}/${side === PLAYER ? "back" : "front"}/substitute.${mode === "gen5-ani" ? "gif" : "png"}`;
  }

  spriteUrl(mon, side) {
    const shown = mon.shown ?? mon; // Illusion: the sprite of the Pokémon it pretends to be
    const species = this.data.pokemonByKey[shown.species];
    const s = species.sprites;
    if (side === PLAYER) return shown.shiny ? s.backShiny : s.back;
    return shown.shiny ? s.frontShiny : s.front;
  }

  // shown: { species, name, shiny } when an Illusion disguise is up
  placeMon(side, slot, teamIndex, hp, maxHp, shown = null) {
    const mon = this.monData(side, teamIndex);
    this.view[posKey(side, slot)] = { teamIndex, hp, maxHp, status: mon.status, shown };
    const img = this.sprite(side, slot);
    img.className = `sprite ${side === PLAYER ? "player" : "foe"} s${slot} visible`;
    img.src = this.spriteUrl({ ...mon, shown }, side);
    img.alt = (shown ?? mon).name;
    const species = this.data.pokemonByKey[(shown ?? mon).species];
    alignSprite(img, { hover: hovers(species) });
    this.drawHpbox(side, slot);
    this.hpbox(side, slot).classList.add("visible");
  }

  drawHpbox(side, slot) {
    const v = this.view[posKey(side, slot)];
    if (!v) return;
    const mon = this.monData(side, v.teamIndex);
    const box = this.hpbox(side, slot);
    const gender = mon.gender ? `<span class="gender ${mon.gender}">${mon.gender === "M" ? "♂" : "♀"}</span>` : "";
    box.innerHTML = `
      <div class="row">
        <span class="name">${(v.shown ?? mon).name}${gender}</span>
        <span class="level">Lv${mon.level}</span>
      </div>
      <div class="bar-row">
        <span class="status ${v.status ?? ""}">${v.status ? v.status.toUpperCase() : ""}</span>
        <span class="hp-label">HP</span>
        <div class="hpbar"><i></i></div>
      </div>
      <div class="hp-numbers">${v.hp}/${v.maxHp}</div>`;
    this.setBar(box, v.hp, v.maxHp, false);
  }

  setBar(box, hp, maxHp, animate = true) {
    const bar = box.querySelector(".hpbar > i");
    if (!bar) return;
    const pct = Math.max(0, hp / maxHp);
    if (!animate) bar.style.transition = "none";
    bar.style.width = `${pct * 100}%`;
    bar.className = pct <= 0.2 ? "red" : pct <= 0.5 ? "yellow" : "";
    if (!animate) {
      void bar.offsetWidth;
      bar.style.transition = "";
    }
  }

  async animateHp(side, slot, hp, maxHp) {
    const v = this.view[posKey(side, slot)];
    if (!v) return;
    const box = this.hpbox(side, slot);
    const from = v.hp;
    v.hp = hp;
    v.maxHp = maxHp;
    this.setBar(box, hp, maxHp, true);
    const numbers = box.querySelector(".hp-numbers");
    const steps = 12;
    for (let i = 1; i <= steps; i++) {
      numbers.textContent = `${Math.round(from + ((hp - from) * i) / steps)}/${maxHp}`;
      await sleep(this.speed === "fast" ? 18 : 45);
    }
  }

  // A red glow with arrows rising over the sprite for a raised stat, a blue one with arrows sinking for a lowered stat
  showStatPop(side, slot, amount) {
    const pop = document.createElement("div");
    pop.className = `stat-pop ${amount > 0 ? "up" : "down"} ${side === PLAYER ? "player" : "foe"} s${slot}`;
    pop.innerHTML = `<span>${"<i></i>".repeat(3)}</span>`;
    this.scene.appendChild(pop);
    setTimeout(() => pop.remove(), 1000);
  }

  // A number that pops up over the target for each hit of a multi-hit move
  showHitBadge(side, slot, n, crit) {
    const img = this.sprite(side, slot);
    if (!img) return;
    const scene = this.scene.getBoundingClientRect();
    const r = img.getBoundingClientRect();
    const badge = document.createElement("div");
    badge.className = `hit-badge${crit ? " crit" : ""}`;
    badge.textContent = `${n}`;
    badge.style.left = `${((r.left + r.width / 2 - scene.left) / scene.width) * 100}%`;
    badge.style.top = `${((r.top + r.height * 0.25 - scene.top) / scene.height) * 100}%`;
    this.scene.appendChild(badge);
    setTimeout(() => badge.remove(), 900);
  }

  // The screens and other field effects that are up, as small tags at the top of the scene
  renderConds() {
    const LABEL = { reflect: "Reflect", lightScreen: "Light Screen", tailwind: "Tailwind", safeguard: "Safeguard", mist: "Mist", luckyChant: "Lucky Chant" };
    const tag = (side, key) => `<span class="cond-tag ${side === PLAYER ? "mine" : "foe"}" title="${side === PLAYER ? "Your side" : "The foe's side"}: ${LABEL[key]}">${LABEL[key]}</span>`;
    this.condTags.innerHTML = [FOE, PLAYER].flatMap((side) => [...this.conds[side]].filter((k) => LABEL[k]).map((k) => tag(side, k))).join("");
  }

  // Back from a Fly / Dig / Dive: the Pokémon drops back onto the field
  restoreAway(side, slot) {
    const img = this.sprite(side, slot);
    if (!img || !/away-/.test(img.className)) return;
    img.classList.remove("away-air", "away-ground", "away-water", "away-ghost");
    this.hpbox(side, slot).classList.remove("semi");
    img.classList.add("return");
    setTimeout(() => img.classList.remove("return"), 450);
  }

  async animateSprite(side, slot, cls, ms) {
    const img = this.sprite(side, slot);
    img.classList.remove(cls);
    void img.offsetWidth;
    img.classList.add(cls);
    await sleep(this.speed === "fast" ? ms * 0.6 : ms);
    if (cls !== "faint" && cls !== "leave") img.classList.remove(cls);
  }

  // ===============================
  // TEXT BOX
  // ===============================

  // Type out a message; click / Enter skips ahead
  say(text) {
    if (!text) return Promise.resolve();
    this.logLines.push({ turn: this.battle.state.turn, text });
    const { char, hold } = TEXT_SPEED[this.speed];
    return new Promise((resolve) => {
      let i = 0;
      let done = false;
      this.textbox.classList.remove("waiting");
      const finish = () => {
        if (done) return;
        done = true;
        clearInterval(timer);
        clearTimeout(holdTimer);
        this.skip = null;
        resolve();
      };
      let holdTimer;
      const typed = () => {
        this.textEl.textContent = text;
        this.textbox.classList.add("waiting");
        this.skip = finish;
        holdTimer = setTimeout(finish, hold);
      };
      this.skip = () => { clearInterval(timer); typed(); };
      const timer = setInterval(() => {
        i += 1;
        this.textEl.textContent = text.slice(0, i);
        if (i >= text.length) { clearInterval(timer); typed(); }
      }, char);
    });
  }

  // ===============================
  // EVENT PLAYBACK
  // ===============================

  async play(events) {
    for (const e of events) await this.playEvent(e);
  }

  async playEvent(e) {
    switch (e.t) {
      case "turn":
        this.turnBadge.textContent = `Turn ${e.turn}`;
        return;
      case "sidecond":
        this.conds[e.side][e.on ? "add" : "delete"](e.key);
        this.renderConds();
        return e.text ? this.say(e.text) : undefined;
      case "switch":
        this.placeMon(e.side, e.slot, e.teamIndex, e.hp, e.maxHp, e.disguised ? { species: e.species, name: e.name, shiny: e.shiny } : null);
        await this.animateSprite(e.side, e.slot, "enter", 450);
        return this.say(e.text);
      case "boost":
        if (this.view[posKey(e.side, e.slot)]) this.showStatPop(e.side, e.slot, e.amount);
        return this.say(e.text);
      case "swapPlaces": {
        // Ally Switch: the two Pokémon trade positions
        e.occupants.forEach((o, slot) => this.placeMon(e.side, slot, o.teamIndex, o.hp, o.maxHp));
        return this.say(e.text);
      }
      case "form": {
        // Castform's Forecast: a weather form (or back to normal)
        const species = this.data.pokemonByKey[e.species];
        const set = e.form ? species.forms?.[e.form] ?? species.sprites : species.sprites;
        const img = this.sprite(e.side, e.slot);
        if (!img) return this.say(e.text);
        const pick = (sp) => (e.side === PLAYER ? (e.shiny ? sp.backShiny : sp.back) : (e.shiny ? sp.frontShiny : sp.front));
        img.onerror = () => { img.onerror = null; img.src = pick(species.sprites); }; // (a form whose sprite is not downloaded yet keeps the normal one)
        img.src = pick(set);
        alignSprite(img, { hover: hovers(species) });
        this.animateSprite(e.side, e.slot, "enter", 450);
        return this.say(e.text);
      }
      case "transform": {
        // The Pokémon looks like its target until it leaves the field
        const img = this.sprite(e.side, e.slot);
        const sprites = this.data.pokemonByKey[e.species].sprites;
        img.src = e.side === PLAYER ? (e.shiny ? sprites.backShiny : sprites.back) : (e.shiny ? sprites.frontShiny : sprites.front);
        alignSprite(img, { hover: hovers(this.data.pokemonByKey[e.species]) });
        return this.say(e.text);
      }
      case "illusionBreak": {
        // The disguise drops: the real Pokémon, its name and its sprite
        const img = this.sprite(e.side, e.slot);
        const v = this.view[posKey(e.side, e.slot)];
        if (img && v) {
          const mon = this.monData(e.side, v.teamIndex);
          v.shown = null;
          img.src = this.spriteUrl(mon, e.side);
          alignSprite(img, { hover: hovers(this.data.pokemonByKey[mon.species]) });
          this.drawHpbox(e.side, e.slot);
        }
        return e.text ? this.say(e.text) : undefined;
      }
      case "doll": {
        // Substitute: the Pokémon steps aside and a doll stands in its place until it breaks
        const img = this.sprite(e.side, e.slot);
        const v = this.view[posKey(e.side, e.slot)];
        if (!img || !v) return;
        const mon = this.monData(e.side, v.teamIndex);
        img.src = e.on ? this.dollUrl(e.side) : this.spriteUrl(mon, e.side);
        alignSprite(img, { hover: e.on ? false : hovers(this.data.pokemonByKey[mon.species]) });
        if (e.on) this.animateSprite(e.side, e.slot, "enter", 450);
        return;
      }
      case "switchOut":
        await this.say(e.text);
        await this.animateSprite(e.side, e.slot, "leave", 300);
        this.hpbox(e.side, e.slot).classList.remove("visible");
        delete this.view[posKey(e.side, e.slot)];
        return;
      case "cant":
        this.restoreAway(e.side, e.slot); // a flinch or paralysis ends a Fly / Dig: the Pokémon is back on the field
        return this.say(e.text);
      case "charge": {
        // Fly / Bounce / Sky Drop: up and out of the screen. Dig: into the ground. Dive: under water. Shadow Force: gone.
        const img = this.sprite(e.side, e.slot);
        const cls = { air: "away-air", underground: "away-ground", underwater: "away-water", vanished: "away-ghost" }[e.state];
        if (img && cls) { img.classList.add(cls); this.hpbox(e.side, e.slot).classList.add("semi"); }
        await sleep(this.speed === "fast" ? 250 : 520);
        return this.say(e.text);
      }
      case "move": {
        // Coming back from a Fly / Dig / Dive: the Pokémon drops back onto the field before it attacks
        this.restoreAway(e.side, e.slot);
        this.hpbox(e.side, e.slot).classList.add("active-turn");
        await this.say(e.text);
        await this.animateSprite(e.side, e.slot, "attack", 300);
        this.hpbox(e.side, e.slot).classList.remove("active-turn");
        return;
      }
      case "damage":
        if (e.indirect) await this.say(e.text);
        else if (e.hit) {
          // Moves that hit several times: every hit gets its own jolt, counter and pause
          this.showHitBadge(e.side, e.slot, e.hit, e.crit);
          this.animateSprite(e.side, e.slot, "hit-multi", 320);
        } else this.animateSprite(e.side, e.slot, "hit", 450);
        await this.animateHp(e.side, e.slot, e.hp, e.maxHp);
        if (!e.indirect) await this.say(e.text);
        if (e.hit) await sleep(this.speed === "fast" ? 120 : 280);
        return;
      case "heal":
        await this.animateHp(e.side, e.slot, e.hp, e.maxHp);
        return this.say(e.text);
      case "faint":
        if (this.party?.[e.side]) { this.party[e.side][e.teamIndex] = true; this.renderParty(); }
        await this.animateSprite(e.side, e.slot, "faint", 500);
        this.hpbox(e.side, e.slot).classList.remove("visible");
        delete this.view[posKey(e.side, e.slot)];
        return this.say(e.text);
      case "status": {
        const v = this.view[posKey(e.side, e.slot)];
        if (v) { v.status = e.status; this.drawHpbox(e.side, e.slot); }
        return this.say(e.text);
      }
      case "cure": {
        const v = this.view[posKey(e.side, e.slot)];
        if (v) { v.status = null; this.drawHpbox(e.side, e.slot); }
        return this.say(e.text);
      }
      case "weather":
        this.scene.dataset.weather = e.weather ?? "";
        return this.say(e.text);
      case "end":
        return this.say(e.text);
      default:
        return this.say(e.text);
    }
  }

  // ===============================
  // MENUS
  // ===============================

  setMenu(html) {
    this.menu.innerHTML = html;
    return this.menu;
  }

  showWaiting() {
    // The Log button appears once the battle has started (not during the trainer intro), like the other buttons of the menu
    const menu = this.setMenu(`<div class="panel result">${this.battleStarted ? `<button class="btn small log-btn" data-cmd="log">Log</button>` : ""}</div>`);
    menu.onclick = (ev) => { if (ev.target.closest("[data-cmd=log]")) this.showLog(); };
  }

  // Everything that was said so far, in a window with a fixed height that scrolls (the newest line at the bottom)
  showLog() {
    if (document.querySelector(".battle-log")) return;
    const byTurn = [];
    for (const l of this.logLines) {
      if (!byTurn.length || byTurn[byTurn.length - 1].turn !== l.turn) byTurn.push({ turn: l.turn, lines: [] });
      byTurn[byTurn.length - 1].lines.push(l.text);
    }
    const esc = (t) => String(t).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop battle-log";
    backdrop.innerHTML = `<div class="modal" role="dialog" aria-label="Battle log">
      <div class="modal-head"><h2>Battle log</h2></div>
      <div class="modal-body log-body">${byTurn.length ? byTurn.map((g) => `<h3>Turn ${g.turn}</h3>${g.lines.map((t) => `<p>${esc(t)}</p>`).join("")}`).join("") : `<p class="empty-note">Nothing yet.</p>`}</div>
      <div class="modal-foot"><button class="btn" data-close>Close</button></div></div>`;
    const close = () => { backdrop.remove(); document.removeEventListener("keydown", onKey); };
    const onKey = (e) => { if (e.key === "Escape") close(); };
    backdrop.onclick = (e) => { if (e.target === backdrop || e.target.closest("[data-close]")) close(); };
    document.addEventListener("keydown", onKey);
    document.body.appendChild(backdrop);
    const body = backdrop.querySelector(".log-body");
    body.scrollTop = body.scrollHeight;
  }

  // Ask each of the player's active Pokémon what to do (with Back between them)
  async collectTurnChoices() {
    const req = this.battle.getRequest(PLAYER);
    const slots = req.slots;
    const choices = [];
    let i = 0;
    while (i < slots.length) {
      const slotReq = slots[i];
      if (slotReq.forced) {
        choices[i] = { slot: slotReq.slot, type: "move", move: 0 };
        i++;
        continue;
      }
      const taken = choices.slice(0, i).filter((c) => c?.type === "switch").map((c) => c.teamIndex);
      // Bag items already chosen this turn by the other slot
      const reserved = {};
      for (const c of choices.slice(0, i)) if (c?.type === "item") reserved[c.item] = (reserved[c.item] ?? 0) + 1;
      const choice = await this.commandMenu(slotReq, i > 0, taken, reserved);
      if (choice === "back") {
        i = Math.max(0, i - 1);
        while (i > 0 && slots[i].forced) i--;
        continue;
      }
      choices[i] = choice;
      i++;
    }
    return choices;
  }

  commandMenu(slotReq, canGoBack, takenSwitches, reserved = {}) {
    this.battleStarted = true; // the first command menu: the battle is on
    const mon = this.monData(PLAYER, slotReq.teamIndex);
    const bag = (slotReq.bag ?? []).filter((b) => b.count - (reserved[b.id] ?? 0) > 0);
    return new Promise((resolve) => {
      const menu = this.setMenu(`
        <div class="menu-title">What will <b>${mon.name}</b> do?</div>
        <div class="cmd-grid">
          <button class="btn fight" data-cmd="fight">FIGHT</button>
          ${(slotReq.bag ?? []).length ? `<button class="btn bag" data-cmd="bag" ${bag.length ? "" : "disabled"}>BAG</button>` : ""}
          <button class="btn party" data-cmd="party" ${slotReq.canSwitch ? "" : "disabled"}>POKéMON</button>
        </div>
        <div class="menu-footer">
          <button class="btn" data-cmd="back" ${canGoBack ? "" : "disabled"}>◀ Back</button>
          <button class="btn" data-cmd="speed">Text: ${this.speed === "fast" ? "Fast" : "Normal"}</button>
          <button class="btn" data-cmd="log">Log</button>
          ${this.onForfeit ? `<button class="btn forfeit" data-cmd="forfeit">Forfeit</button>` : ""}
        </div>`);
      menu.onclick = async (ev) => {
        const cmd = ev.target.closest("button")?.dataset.cmd;
        if (!cmd) return;
        if (cmd === "back") resolve("back");
        if (cmd === "log") { this.showLog(); return; }
        if (cmd === "forfeit") { this.onForfeit(); return; }
        if (cmd === "speed") {
          this.speed = this.speed === "fast" ? "normal" : "fast";
          localStorage.setItem("pd.textSpeed", this.speed);
          resolve(await this.commandMenu(slotReq, canGoBack, takenSwitches, reserved));
        }
        if (cmd === "fight") {
          const r = await this.moveMenu(slotReq, mon, takenSwitches);
          resolve(r === "back" ? await this.commandMenu(slotReq, canGoBack, takenSwitches, reserved) : r);
        }
        if (cmd === "bag") {
          const r = await this.bagMenu(slotReq, bag, reserved);
          resolve(r === null ? await this.commandMenu(slotReq, canGoBack, takenSwitches, reserved) : r);
        }
        if (cmd === "party") {
          const options = slotReq.switchOptions.filter((t) => !takenSwitches.includes(t));
          const teamIndex = await this.partyMenu({ title: `Switch ${mon.name} with…`, options, canCancel: true, summary: true });
          resolve(teamIndex === null ? await this.commandMenu(slotReq, canGoBack, takenSwitches, reserved)
            : { slot: slotReq.slot, type: "switch", teamIndex });
        }
      };
      menu.querySelector(".fight").focus();
    });
  }

  moveMenu(slotReq, mon, takenSwitches) {
    return new Promise((resolve) => {
      if (slotReq.struggle) {
        resolve({ slot: slotReq.slot, type: "move", move: 0 });
        return;
      }
      const buttons = slotReq.moves.map((m) => {
        const data = { ...this.data.moves[m.id], ...(m.power != null ? { power: m.power } : {}) };
        return `
        <button class="btn move-btn" data-move="${m.index}" ${m.disabled ? "disabled" : ""}
          style="--type: var(--t-${m.type === "???" ? "unknown" : m.type})">
          <span class="move-name">${m.name}</span>
          <span class="move-meta">
            <span class="type-pill">${m.type}</span>
            <span class="cat-pill ${data.category}">${categoryIcon(data.category)}</span>
            <span>PP ${m.pp}/${m.maxPp}</span>
          </span>
          <span class="move-power">${data.power ? `Pow ${data.power}` : "—"} · ${data.accuracy ? `Acc ${data.accuracy}` : "Acc —"}${targetIcon(data.target, data)}</span>
        </button>`;
      }).join("");
      const menu = this.setMenu(`
        <div class="move-info" id="moveInfo"></div>
        <div class="move-grid">${buttons}</div>
        <div class="menu-footer"><button class="btn" data-back>◀ Back</button></div>`);
      const info = menu.querySelector("#moveInfo");
      const showInfo = (index) => {
        const m = slotReq.moves[index];
        const data = { ...this.data.moves[m.id], ...(m.power != null ? { power: m.power } : {}) };
        info.innerHTML = `
          <div class="move-info-head"><b>${data.name}</b> <span class="cat-pill ${data.category}">${categoryIcon(data.category)}</span>
            <span class="move-info-stats">${moveStats(data, { withCategory: false })}</span></div>
          <div class="move-info-effect" title="${data.shortEffect}">${data.shortEffect || "No extra effect."}</div>
          <div class="move-info-target">${targetIcon(data.target, data)} Hits: ${TARGET_LABEL[data.target] ?? data.target}</div>`;
      };
      showInfo(slotReq.moves.findIndex((m) => !m.disabled) >= 0 ? slotReq.moves.findIndex((m) => !m.disabled) : 0);
      const onPoint = (ev) => {
        const btn = ev.target.closest(".move-btn");
        if (btn) showInfo(Number(btn.dataset.move));
      };
      menu.addEventListener("mouseover", onPoint);
      menu.addEventListener("focusin", onPoint);
      menu.onclick = async (ev) => {
        const btn = ev.target.closest("button");
        if (!btn) return;
        if (btn.hasAttribute("data-back")) { resolve("back"); return; }
        const index = Number(btn.dataset.move);
        const move = slotReq.moves[index];
        const self = this.battle.monAt(PLAYER, slotReq.slot);
        const targets = this.battle.targetOptions(self, move.id);
        // Pivot moves: the player picks who comes in
        const benchOptions = ["u-turn", "volt-switch", "baton-pass"].includes(move.id)
          ? slotReq.switchOptions.filter((t) => !(takenSwitches ?? []).includes(t)) : [];
        const choice = { slot: slotReq.slot, type: "move", move: index };
        if (targets.length > 1) {
          const target = await this.targetMenu(move, targets);
          if (target === null) { resolve(await this.moveMenu(slotReq, mon, takenSwitches)); return; }
          choice.target = target;
        } else if (targets.length === 1) choice.target = targets[0];
        if (benchOptions.length > 1) {
          const pivot = await this.partyMenu({ title: "Who comes in?", options: benchOptions, canCancel: true });
          if (pivot === null) { resolve(await this.moveMenu(slotReq, mon, takenSwitches)); return; }
          choice.pivot = pivot;
        }
        resolve(choice);
      };
      menu.querySelector(".move-btn:not(:disabled)")?.focus();
    });
  }

  targetMenu(move, targets) {
    return new Promise((resolve) => {
      const cell = (side, slot) => {
        const valid = targets.find((t) => t.side === side && t.slot === slot);
        const mon = this.battle.monAt(side, slot);
        if (!mon || mon.fainted) return `<button class="btn target-btn ${side === FOE ? "foe" : "ally"}" disabled></button>`;
        const shown = this.view[posKey(side, slot)]?.shown ?? mon; // Illusion: what the screen shows, not who it really is
        const img = this.data.pokemonByKey[shown.species].sprites.front;
        return `<button class="btn target-btn ${side === FOE ? "foe" : "ally"}" data-side="${side}" data-slot="${slot}" ${valid ? "" : "disabled"}>
          <img src="${img}" alt="">
          <span><span class="who">${side === FOE ? "Foe" : "Ally"}</span><br><span class="tname">${shown.name}</span></span>
        </button>`;
      };
      const menu = this.setMenu(`
        <div class="menu-title">Use <b>${move.name}</b> on…</div>
        <div class="target-grid">${cell(FOE, 0)}${cell(FOE, 1)}${cell(PLAYER, 0)}${cell(PLAYER, 1)}</div>
        <div class="menu-footer"><button class="btn" data-back>◀ Back</button></div>`);
      menu.onclick = (ev) => {
        const btn = ev.target.closest("button");
        if (!btn) return;
        if (btn.hasAttribute("data-back")) { resolve(null); return; }
        resolve({ side: Number(btn.dataset.side), slot: Number(btn.dataset.slot) });
      };
      menu.querySelector(".target-btn:not(:disabled)")?.focus();
    });
  }

  // Use a bag item (takes this Pokémon's turn)
  async bagMenu(slotReq, bag, reserved) {
    const item = await new Promise((resolve) => {
      const buttons = bag.map((b) => `
        <button class="btn party-card" data-item="${b.id}">
          <img src="images/items/${b.id}.png" alt="" onerror="this.style.visibility='hidden'">
          <span class="pname">${b.name}</span>
          <span class="pinfo">×${b.count - (reserved[b.id] ?? 0)}</span>
        </button>`).join("");
      const menu = this.setMenu(`
        <div class="menu-title">Use an item (uses this Pokémon's turn)</div>
        <div class="party-grid">${buttons}</div>
        <div class="menu-footer"><button class="btn" data-back>◀ Back</button></div>`);
      menu.onclick = (ev) => {
        const btn = ev.target.closest("button");
        if (!btn) return;
        resolve(btn.hasAttribute("data-back") ? null : btn.dataset.item);
      };
    });
    if (!item) return null;
    const side = this.battle.state.sides[PLAYER];
    const options = side.team.filter((m) => !m.fainted).map((m) => m.teamIndex);
    const name = bag.find((b) => b.id === item).name;
    const teamIndex = await this.partyMenu({ title: `Use ${name} on…`, options, canCancel: true });
    if (teamIndex === null) return this.bagMenu(slotReq, bag, reserved);
    return { slot: slotReq.slot, type: "item", item, teamIndex };
  }

  // Pick a team member. Returns teamIndex or null (cancelled). All six fit: 2 columns × 3 rows.
  // summary: tapping a Pokémon first shows everything about it (HP, ability, item, stats, moves
  // with PP) with a "Send out" button, so you can decide before switching. Works for Pokémon
  // that can't be picked too (in battle, fainted): the button then says why.
  partyMenu({ title, options, canCancel, summary = false }) {
    const side = this.battle.state.sides[PLAYER];
    const hpClass = (m) => { const pct = m.hp / m.maxHp; return pct <= 0.2 ? "red" : pct <= 0.5 ? "yellow" : ""; };
    const spriteOf = (m) => this.data.pokemonByKey[m.species].sprites[m.shiny ? "frontShiny" : "front"];
    return new Promise((resolve) => {
      const grid = () => {
        const cards = side.team.map((m) => {
          const active = side.active.includes(m.teamIndex);
          const selectable = options.includes(m.teamIndex);
          const pct = m.hp / m.maxHp;
          return `<button class="btn party-card ${m.fainted ? "fainted" : active ? "active-mon" : ""} ${summary && !selectable ? "unavailable" : ""}" data-team="${m.teamIndex}" ${selectable || summary ? "" : "disabled"}>
            <img src="${spriteOf(m)}" alt="">
            <span class="pname">${m.name} <span class="pinfo">Lv${m.level}</span></span>
            <span class="hpbar"><i class="${hpClass(m)}" style="width:${pct * 100}%"></i></span>
            <span class="pinfo">${m.fainted ? "Fainted" : `${m.hp}/${m.maxHp} HP`}${m.status ? ` · ${m.status.toUpperCase()}` : ""}${active ? " · In battle" : ""}</span>
          </button>`;
        }).join("");
        const menu = this.setMenu(`
          <div class="menu-title">${title}${summary ? ` <small>· tap one for details</small>` : ""}</div>
          <div class="party-grid">${cards}</div>
          ${canCancel ? `<div class="menu-footer"><button class="btn" data-back>◀ Back</button></div>` : ""}`);
        menu.onclick = (ev) => {
          const btn = ev.target.closest("button");
          if (!btn || btn.disabled) return;
          if (btn.hasAttribute("data-back")) { resolve(null); return; }
          const teamIndex = Number(btn.dataset.team);
          if (summary) details(side.team[teamIndex]);
          else resolve(teamIndex);
        };
        menu.querySelector(".party-card:not(:disabled):not(.unavailable)")?.focus();
      };

      const details = (m) => {
        const species = this.data.pokemonByKey[m.species];
        const ability = this.data.abilities[m.ability];
        const [up, down] = NATURES[m.nature] ?? [];
        const active = side.active.includes(m.teamIndex);
        const canSend = options.includes(m.teamIndex);
        const why = m.fainted ? "Fainted" : active ? "Already in battle" : "Can't switch in";
        const gender = m.gender ? `<span class="gender ${m.gender}">${m.gender === "M" ? "♂" : "♀"}</span>` : "";
        const SHORT = { atk: "Atk", def: "Def", spa: "SpA", spd: "SpD", spe: "Spe" };
        const stat = (k) => `<span class="${k === up ? "up" : k === down ? "down" : ""}" title="${STAT_NAMES[k]}"><small>${SHORT[k]}</small>${m.stats[k]}</span>`;
        const moves = m.moves.map((mv) => {
          const info = mv.id === "hidden-power" && m.ivs ? { ...this.data.moves[mv.id], ...hiddenPowerOf(m.ivs) } : this.data.moves[mv.id];
          return `<div class="sum-move" style="--type: var(--t-${info.type})" title="${info.shortEffect ?? ""}">
            <b>${info.name}</b>
            <span>${info.type} · ${CATEGORY_LABEL[info.category]}</span>
            <span>Pow ${info.power ?? "—"} · Acc ${info.accuracy ?? "—"} · PP ${mv.pp}/${mv.maxPp}</span>
          </div>`;
        }).join("");
        const menu = this.setMenu(`
          <div class="sum">
            <div class="sum-top">
              <img src="${spriteOf(m)}" alt="">
              <div class="sum-info">
                <div class="sum-name"><b>${m.name}</b>${gender} <span class="pinfo">Lv${m.level}</span>
                  ${m.types.map((t) => `<span class="sum-type" style="background: var(--t-${t})">${t}</span>`).join("")}</div>
                <div class="sum-hp"><span class="hpbar"><i class="${hpClass(m)}" style="width:${(m.hp / m.maxHp) * 100}%"></i></span>
                  <span class="pinfo">${m.fainted ? "Fainted" : `${m.hp}/${m.maxHp}`}${m.status ? ` ${m.status.toUpperCase()}` : ""}</span></div>
                <div class="pinfo sum-ability"><b>${ability?.name ?? m.ability}</b>${species.abilities.hidden === m.ability ? " (HA)" : ""}: ${ability?.shortEffect ?? ""}</div>
                <div class="pinfo">Item: <b>${m.item ? itemInfo(m.item).name : "none"}</b> · ${m.nature[0].toUpperCase()}${m.nature.slice(1)}</div>
              </div>
            </div>
            <div class="sum-stats">${["atk", "def", "spa", "spd", "spe"].map(stat).join("")}</div>
            <div class="sum-moves">${moves}</div>
          </div>
          <div class="menu-footer">
            <button class="btn" data-back>◀ Back</button>
            <button class="btn primary" data-send ${canSend ? "" : "disabled"}>${canSend ? "Send out" : why}</button>
          </div>`);
        menu.onclick = (ev) => {
          const btn = ev.target.closest("button");
          if (!btn || btn.disabled) return;
          if (btn.hasAttribute("data-back")) { grid(); return; }
          if (btn.hasAttribute("data-send")) resolve(m.teamIndex);
        };
        menu.querySelector("[data-send]:not(:disabled)")?.focus();
      };

      grid();
    });
  }

  async collectReplacements(req) {
    const picks = [];
    for (const { slot } of req.slots) {
      const options = req.options.filter((t) => !picks.some((p) => p.teamIndex === t));
      const teamIndex = await this.partyMenu({ title: "Choose a Pokémon to send out", options, canCancel: false, summary: true });
      picks.push({ slot, teamIndex });
    }
    return picks;
  }
}
