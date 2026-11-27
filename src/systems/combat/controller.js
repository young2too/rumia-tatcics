// 전투 컨트롤러: 전투 상태 생성, 전투 루프, 캐릭터 스킬 실행을 조립합니다.
import { createCombatSeed, createSeededRng } from "../../core/rng.js";
import { tierStatMultiplier } from "../../core/tier.js";
import { makeUnit, poolBackedCopyCount, preservePoolExemptCopies, stockLimit } from "../../core/units.js";
import { applyAugmentStatsToUnit, applyStatPatch, augmentEffects, unitTraits } from "../augmentEffects.js";

import { createSkillTimeline } from "./timeline.js";
import { hasActiveTrait, MAJOR_TRAITS, mechanicValue, resolveTraitMechanics } from "./traitMechanics.js";

export function createCombatController(context) {
  const {
    state,
    balance,
    bossRoster,
    bossPatterns,
    roster,
    traitRules,
    refs,
    sample,
    boardUnits,
    boardLimit,
    addLog,
    activeTraits,
    applySynergy,
    applyAbsorbedStats,
    combatAbsorptions,
    prepareDefeatEffects,
    prepareKillEffects,
    prepareOpeningEffects,
    markPaintTarget,
    consumePaintDetonation,
    triggerFeastEffects,
    triggerKillUtilities,
    triggerExclusiveRescue,
    triggerDefeatEffects,
    triggerKillEffects,
    playSkillVisual,
    clearSkillVisuals,
    setCombatTimeScale,
    render,
    renderCombatFrame = render,
    rollShop,
    addXp,
    grantRoundIncome,
    captureDeathRecord,
    offerAugments,
    offerLumiShop,
    sleep,
    onTraitTrigger = null,
  } = context;

if (!traitRules || !Object.keys(traitRules).length) {
  throw new Error("Combat controller requires active trait rules.");
}

function recordTraitTrigger(trait, event, detail = {}) {
  onTraitTrigger?.({ trait, event, detail, elapsedMs: combatElapsedMs });
}

const skillTimeline = createSkillTimeline();
const cinematicTimeline = createSkillTimeline();
let combatElapsedMs = 0;
let cinematicElapsedMs = 0;
let activeCombatTimeScale = 1;
let augmentTeamRecoveryPulse = 0;
let combatRng = createSeededRng("combat-bootstrap");

function random() {
  return combatRng.random();
}

function randomChoice(items) {
  return combatRng.choice(items);
}

function combatId(prefix) {
  return combatRng.id(prefix);
}

const SUPPORT_ROLE = "\uc9c0\uc6d0";

const statusTurnMs = () => balance.battle.statusTurnMs ?? 500;
const durationFromTurns = (turns) => Math.max(0, Number(turns) || 0) * statusTurnMs();
const attackIntervalMs = (unit) => Math.max(
  balance.battle.minimumAttackIntervalMs ?? 140,
  (balance.battle.baseAttackIntervalMs ?? 500) / Math.max(0.1, unit.speed || 1)
);

const skillOutputMultiplier = (unit) => {
  if (!unit || unit.boss) return 1;
  return attackIntervalMs(unit) / (balance.battle.legacySkillActionIntervalMs ?? 520);
};

const skillOutput = (unit, amount) => amount * skillOutputMultiplier(unit);

function enemyRows() {
  return Math.ceil((balance.battle.enemySlots || 0) / balance.battle.columns);
}

function allyRows() {
  return Math.ceil((state.board?.length || 0) / balance.battle.columns);
}

function totalRows() {
  return enemyRows() + allyRows();
}

function allyStartRow() {
  return enemyRows();
}

function combatGridSize() {
  return (balance.battle.enemySlots || 0) + (state.board?.length || 0);
}

function bossSpawnIndex() {
  const configured = Number(balance.battle.enemyBossSpawnIndex);
  if (Number.isInteger(configured) && configured >= 0 && configured < balance.battle.enemySlots) return configured;
  return balance.battle.enemySpawnOrder?.[0] ?? Math.floor((balance.battle.enemySlots || 1) / 2);
}

function dealSkillDamage(source, target, amount, options = {}) {
  if (options.fixed) return dealDamage(source, target, amount, options);
  const critical = random() < (source?.skillCritChance || 0);
  source._skillCriticalQueue ||= [];
  source._skillCriticalQueue.push(critical);
  return dealDamage(source, target, skillOutput(source, amount) * (critical ? (source.skillCritDamage || 1.5) : 1), { ...options, skill: true });
}

function selectedAugmentEffects(type = "") {
  return augmentEffects(state, type);
}

function traitMechanicsFor(unit, counts, playerState = state) {
  return resolveTraitMechanics(unit, counts, traitRules, playerState || state);
}

function traitUnitById(id) {
  return (state.combatGrid || []).find((unit) => unit?.id === id) || null;
}

function firstActionTarget(action, type = "") {
  const effect = action?.effects?.find((entry) => (!type || entry.type === type) && entry.to && entry.from !== entry.to && (entry.value?.amount || 0) > 0);
  return effect ? traitUnitById(effect.to) : null;
}

function addTimedSpeed(unit, key, ratio, durationMs) {
  if (!unit || ratio <= 0 || durationMs <= 0) return;
  if (unit[key]?.delta) unit.speed = Math.max(0.1, unit.speed - unit[key].delta);
  const delta = unit.speed * ratio;
  unit.speed += delta;
  unit[key] = { delta, remainingMs: durationMs };
}

function addTimedPower(unit, key, ratio, durationMs, speedRatio = 0) {
  if (!unit || ratio <= 0 || durationMs <= 0 || unit[key]) return;
  const atkDelta = unit.atk * ratio;
  const ampDelta = unit.skillAmp * ratio;
  const speedDelta = unit.speed * Math.max(0, speedRatio);
  unit.atk += atkDelta;
  unit.skillAmp += ampDelta;
  unit.speed += speedDelta;
  unit[key] = { atkDelta, ampDelta, speedDelta, remainingMs: durationMs };
}

function grantTraitShield(target, amount, sourceKey) {
  const shield = Math.max(1, Math.round(amount));
  target.shield = (target.shield || 0) + shield;
  target[sourceKey] = (target[sourceKey] || 0) + shield;
  target.status = "shielded";
  return shield;
}

function triggerSanctuaryRetaliation(source, effects) {
  const ratio = mechanicValue(source, "sanctuaryRetaliationDefenseRatio");
  if (ratio <= 0) return 0;
  const enemy = nearestTarget(source, living(state.combatGrid || []).filter((unit) => unit.side && unit.side !== source.side));
  if (!enemy) return 0;
  const damage = dealDamage(source, enemy, source.defense * ratio, { traitExtra: true });
  if (damage) effects.push(combatEffect(source, enemy, "skill", { amount: damage, extra: true }));
  if (damage) recordTraitTrigger("철벽", "retaliate", { source: source.name, target: enemy.name, damage });
  return damage;
}

function nearestOtherUnit(source, candidates) {
  return living(candidates)
    .filter((unit) => unit !== source)
    .sort((a, b) => distanceBetween(source, a) - distanceBetween(source, b) || (unitSlot(a)?.index || 0) - (unitSlot(b)?.index || 0))[0] || null;
}

function applyOpeningTraitMechanics(units) {
  const effects = [];
  for (const unit of living(units)) {
    const vanguardRatio = mechanicValue(unit, "vanguardShieldRatio");
    if (vanguardRatio > 0) {
      const shield = grantTraitShield(unit, unit.maxHp * vanguardRatio, "traitVanguardShield");
      unit.traitVanguardShieldRemainingMs = 4000;
      effects.push(combatEffect(unit, unit, "shield", { amount: shield }));
      recordTraitTrigger("선봉", "opening-shield", { unit: unit.name, shield });
    }
    const sanctuaryRatio = mechanicValue(unit, "sanctuaryShieldRatio");
    if (sanctuaryRatio > 0) {
      const target = nearestOtherUnit(unit, units.filter((candidate) => (candidate.traitSanctuarySources?.size || 0) < 2));
      if (target) {
        target.traitSanctuarySources ||= new Set();
        target.traitSanctuarySources.add(unit.id);
        unit.traitSanctuaryTargetId = target.id;
        unit.traitSanctuaryRefreshAt = 6000;
        const shield = grantTraitShield(target, target.maxHp * sanctuaryRatio * (Number(unit.traitMechanics?.sanctuaryShieldMultiply) || 1), "traitSanctuaryShield");
        target.traitSanctuaryShieldBySource ||= new Map();
        target.traitSanctuaryShieldBySource.set(unit.id, shield);
        effects.push(combatEffect(unit, target, "shield", { amount: shield }));
        triggerSanctuaryRetaliation(unit, effects);
        recordTraitTrigger("철벽", "protect", { unit: unit.name, target: target.name, shield });
      }
    }
  }

  const bondUnits = living(units).filter((unit) => mechanicValue(unit, "bondPowerAdd") > 0);
  const available = new Set(bondUnits.map((unit) => unit.id));
  for (const unit of bondUnits) {
    if (!available.has(unit.id)) continue;
    const partner = nearestOtherUnit(unit, bondUnits.filter((candidate) => available.has(candidate.id)));
    if (!partner) continue;
    available.delete(unit.id);
    available.delete(partner.id);
    const ratio = Math.max(mechanicValue(unit, "bondPowerAdd"), mechanicValue(partner, "bondPowerAdd"));
    for (const member of [unit, partner]) {
      member.traitBondPartnerId = member === unit ? partner.id : unit.id;
      member.traitBondAtkDelta = member.atk * ratio;
      member.traitBondAmpDelta = member.skillAmp * ratio;
      member.atk += member.traitBondAtkDelta;
      member.skillAmp += member.traitBondAmpDelta;
    }
    recordTraitTrigger("결속", "bond", { units: [unit.name, partner.name], ratio });
  }
  return effects;
}

function chargeTorrent(unit, amount) {
  const requiredBase = mechanicValue(unit, "heatRequired");
  if (!requiredBase || unit.traitOverloadBuff) return false;
  const required = Math.max(3, Math.round(requiredBase + Number(unit.traitMechanics?.heatRequiredAdd || 0)));
  unit.traitHeat = Math.min(required, (unit.traitHeat || 0) + amount);
  if (unit.traitHeat < required) return false;
  unit.traitHeat = 0;
  addTimedSpeed(unit, "traitOverloadBuff", mechanicValue(unit, "overloadSpeedAdd"), mechanicValue(unit, "overloadMs", 3000));
  unit.traitOverloadSkillDamageAdd = mechanicValue(unit, "overloadSkillDamageAdd");
  const healed = applyHeal(unit, unit.maxHp * mechanicValue(unit, "overloadHealRatio"));
  if (healed > 0) {
    state.pendingHiddenEffects ||= [];
    state.pendingHiddenEffects.push(combatEffect(unit, unit, "heal", { amount: healed }));
  }
  recordTraitTrigger("격전", "overload", { unit: unit.name, healed });
  return true;
}

function triggerChain(caster, friends, effects, messages) {
  const required = Math.round(mechanicValue(caster, "chainRequired"));
  if (!required) return;
  state.traitChainState ||= {};
  const side = caster.side || "ally";
  const chain = state.traitChainState[side] ||= { casters: new Set(), readyAt: 0 };
  if (combatElapsedMs < chain.readyAt) return;
  chain.casters.add(caster.id);
  if (chain.casters.size < required) return;
  const cooldown = Math.max(1500, 3000 + Number(caster.traitMechanics?.chainCooldownAddMs || 0));
  chain.casters.clear();
  chain.readyAt = combatElapsedMs + cooldown;
  let healed = 0;
  const livingFriends = living(friends);
  for (const ally of livingFriends) {
    if (hasActiveTrait(ally, "연대")) {
      addTimedSpeed(ally, "traitChainBuff", mechanicValue(caster, "chainSpeedAdd"), mechanicValue(caster, "chainBuffMs", 3000));
    }
    const amount = applyHeal(ally, ally.maxHp * mechanicValue(caster, "chainHealRatio"));
    if (amount) effects.push(combatEffect(caster, ally, "heal", { amount }));
    healed += amount;
  }
  messages.push(`${caster.name} 연대 발동: 아군 ${livingFriends.length}명 ${healed} 회복`);
  recordTraitTrigger("연대", "chain", { caster: caster.name, allies: livingFriends.length, healed });
}

function triggerRupture(attacker, target, effects, messages) {
  const ratio = mechanicValue(attacker, "ruptureAtkRatio") * (Number(attacker.traitMechanics?.ruptureDamageMultiply) || 1);
  if (!target || ratio <= 0) return;
  attacker.traitRuptureHitAt ||= {};
  target.traitRuptureStacks ||= {};
  const side = attacker.side || "ally";
  if ((attacker.traitRuptureHitAt[target.id] || 0) <= combatElapsedMs) {
    attacker.traitRuptureHitAt[target.id] = combatElapsedMs + 500;
    target.traitRuptureStacks[side] = (target.traitRuptureStacks[side] || 0) + 1;
  }
  if (target.traitRuptureStacks[side] < 5 || (target.traitRuptureReadyAt || 0) > combatElapsedMs) return;
  target.traitRuptureStacks[side] = 0;
  target.traitRuptureReadyAt = combatElapsedMs + 1000;
  const damage = dealDamage(attacker, target, attacker.atk * ratio, { traitExtra: true });
  applyStunMs(target, mechanicValue(attacker, "ruptureStunMs"));
  if (damage) effects.push(combatEffect(attacker, target, "attack", { amount: damage, extra: true }));
  messages.push(`${attacker.name} 정조준 균열 폭발 ${damage} 피해`);
  recordTraitTrigger("정조준", "rupture", { attacker: attacker.name, damage });
}

function resolveTraitActionEffects(actor, friends, foes, action, castingSkill) {
  const effects = [];
  const messages = [];
  if (!actor?.traitMechanics) return { effects, messages };
  const movement = !action?.effects?.length && /(이동|사거리 접근|대기)$/.test(action?.message || "");
  if (movement) {
    actor.traitStationaryAttacks = 0;
    if (actor.traitMarksmanReady) actor.rangeBonus = Math.max(0, (actor.rangeBonus || 0) - 1);
    actor.traitMarksmanReady = false;
  }

  if (castingSkill) {
    if (chargeTorrent(actor, 2)) messages.push(`${actor.name} 격전 과부하`);
    if (mechanicValue(actor, "echoSkillAmpRatio") > 0) {
      actor.traitEchoReady = true;
      gainMana(actor, mechanicValue(actor, "echoMana") + Number(actor.traitMechanics?.echoManaAdd || 0));
    }
    triggerChain(actor, friends, effects, messages);

    const target = firstActionTarget(action, "skill");
    for (const targetId of new Set((action.effects || []).filter((entry) => entry.type === "skill" && (entry.value?.amount || 0) > 0).map((entry) => entry.to))) {
      triggerRupture(actor, traitUnitById(targetId), effects, messages);
    }
    if (target && actor.traitVanguardShield > 0 && !actor.traitVanguardConsumed) {
      const bonus = dealDamage(actor, target, actor.traitVanguardShield * mechanicValue(actor, "vanguardDamageRatio"), { skill: true, traitExtra: true });
      actor.shield = Math.max(0, (actor.shield || 0) - actor.traitVanguardShield);
      actor.traitVanguardShield = 0;
      actor.traitVanguardConsumed = true;
      if (bonus) effects.push(combatEffect(actor, target, "skill", { amount: bonus, extra: true }));
    }
    if (target && mechanicValue(actor, "pulseSkillAmpRatio") > 0 && (actor.traitPulseReadyAt || 0) <= combatElapsedMs) {
      let total = 0;
      for (const enemy of living(foes).filter((unit) => distanceBetween(target, unit) <= 1)) {
        const damage = dealSkillDamage(actor, enemy, actor.skillAmp * mechanicValue(actor, "pulseSkillAmpRatio"), { traitExtra: true });
        total += damage;
        if (damage) effects.push(combatEffect(actor, enemy, "skill", { amount: damage, extra: true }));
      }
      actor.traitPulseReadyAt = combatElapsedMs + 2000;
      if (total) messages.push(`${actor.name} 파동 ${total} 피해`);
      if (total) recordTraitTrigger("파동", "pulse", { actor: actor.name, damage: total });
    }
    if (mechanicValue(actor, "cheerAtkRatio") > 0 && (actor.traitCheerReadyAt || 0) <= combatElapsedMs) {
      const targetAlly = living(friends).filter((unit) => unit !== actor)
        .sort((a, b) => a.hp / a.maxHp - b.hp / b.maxHp)[0];
      if (targetAlly) {
        targetAlly.traitCheerCharges = 2;
        targetAlly.traitCheerAtkRatio = mechanicValue(actor, "cheerAtkRatio");
        actor.traitCheerReadyAt = combatElapsedMs + 3000;
        recordTraitTrigger("응원", "cheer", { actor: actor.name, target: targetAlly.name });
      }
    }
    if (target && actor.traitFinaleReady && !actor.traitFinaleUsed) {
      const original = action.effects.find((entry) => entry.type === "skill" && entry.to === target.id)?.value?.amount || 0;
      const bonus = dealDamage(actor, target, original * mechanicValue(actor, "finaleSkillDamageAdd"), { skill: true, traitExtra: true });
      actor.traitFinaleUsed = true;
      actor.traitFinaleReady = false;
      if (bonus) effects.push(combatEffect(actor, target, "skill", { amount: bonus, extra: true }));
      if (bonus) recordTraitTrigger("종막", "finale-skill", { actor: actor.name, damage: bonus });
    }
  } else if (action?.effects?.some((entry) => entry.type === "attack")) {
    const target = firstActionTarget(action, "attack");
    if (!target) return { effects, messages };
    if (chargeTorrent(actor, 1)) messages.push(`${actor.name} 격전 과부하`);

    triggerRupture(actor, target, effects, messages);
    if (actor.traitEchoReady && mechanicValue(actor, "echoSkillAmpRatio") > 0) {
      actor.traitEchoReady = false;
      const damage = dealSkillDamage(actor, target, actor.skillAmp * mechanicValue(actor, "echoSkillAmpRatio"), { traitExtra: true });
      if (damage) effects.push(combatEffect(actor, target, "skill", { amount: damage, extra: true }));
      if (damage) recordTraitTrigger("술식", "echo", { actor: actor.name, damage });
    }
    actor.traitStationaryAttacks = (actor.traitStationaryAttacks || 0) + 1;
    if (mechanicValue(actor, "marksmanDamageAdd") > 0 && actor.traitMarksmanReady) {
      actor.traitStationaryAttacks = 0;
      actor.traitMarksmanReady = false;
      actor.rangeBonus = Math.max(0, (actor.rangeBonus || 0) - 1);
      const original = action.effects.find((entry) => entry.type === "attack" && entry.to === target.id)?.value?.amount || 0;
      const damage = dealDamage(actor, target, original * mechanicValue(actor, "marksmanDamageAdd"), { basicAttack: true, traitExtra: true });
      if (damage) effects.push(combatEffect(actor, target, "attack", { amount: damage, extra: true }));
      if (damage) recordTraitTrigger("사수", "aimed-shot", { actor: actor.name, damage });
    } else if (mechanicValue(actor, "marksmanDamageAdd") > 0 && actor.traitStationaryAttacks >= 3) {
      actor.traitMarksmanReady = true;
      actor.rangeBonus = (actor.rangeBonus || 0) + 1;
    }
    if (actor.traitCheerCharges > 0) {
      actor.traitCheerCharges -= 1;
      const damage = dealDamage(actor, target, actor.atk * (actor.traitCheerAtkRatio || 0), { basicAttack: true, traitExtra: true });
      if (damage) effects.push(combatEffect(actor, target, "attack", { amount: damage, extra: true }));
    }
    if (actor.traitCounterReady) {
      actor.traitCounterReady = false;
      const damage = dealDamage(actor, target, actor.defense * mechanicValue(actor, "counterDefenseRatio"), { basicAttack: true, traitExtra: true });
      if (damage) effects.push(combatEffect(actor, target, "attack", { amount: damage, extra: true }));
      if (damage) recordTraitTrigger("응수", "counter", { actor: actor.name, damage });
    }
    if (actor.traitFinaleAttackCharges > 0) {
      actor.traitFinaleAttackCharges -= 1;
      const original = action.effects.find((entry) => entry.type === "attack" && entry.to === target.id)?.value?.amount || 0;
      const damage = dealDamage(actor, target, original * mechanicValue(actor, "finaleAttackDamageAdd"), { basicAttack: true, traitExtra: true });
      if (damage) effects.push(combatEffect(actor, target, "attack", { amount: damage, extra: true }));
      if (damage) recordTraitTrigger("종막", "finale-attack", { actor: actor.name, damage });
    }
    const splashRatio = mechanicValue(actor, "backSplashRatio") * (Number(actor.traitMechanics?.orbitEffectMultiply) || 1);
    if (actor.traitOrbitMode === "back" && splashRatio > 0 && actor.basicAttackCount % 4 === 0) {
      const original = action.effects.find((entry) => entry.type === "attack" && entry.to === target.id)?.value?.amount || 0;
      let splashDamage = 0;
      for (const enemy of living(foes).filter((unit) => unit !== target && distanceBetween(target, unit) <= 1)) {
        const damage = dealDamage(actor, enemy, original * splashRatio, { basicAttack: true, traitExtra: true });
        splashDamage += damage;
        if (damage) effects.push(combatEffect(actor, enemy, "attack", { amount: damage, extra: true }));
      }
      if (splashDamage) recordTraitTrigger("진형", "barrage", { actor: actor.name, damage: splashDamage });
    }
    if (actor.traitLastTargetId && actor.traitLastTargetId !== target.id) {
      addTimedSpeed(actor, "traitMobilityBuff", mechanicValue(actor, "mobilityAttackSpeedAdd"), 2000);
      recordTraitTrigger("기동", "retarget", { actor: actor.name, target: target.name });
    }
    actor.traitLastTargetId = target.id;
  }

  for (const entry of action?.effects || []) {
    const target = traitUnitById(entry.to);
    if (!target || target.side === actor.side) continue;
    if ((target.stunRemainingMs > 0 || target.rootRemainingMs > 0 || target.actionLockRemainingMs > 0) && mechanicValue(actor, "lockdownDamageTakenAdd") > 0) {
      target.traitLockdownDamageTakenAdd = Math.max(target.traitLockdownDamageTakenAdd || 0, mechanicValue(actor, "lockdownDamageTakenAdd"));
      target.healReduction = Math.max(target.healReduction || 0, mechanicValue(actor, "lockdownHealReduction"));
      target.traitLockdownRemainingMs = 3000;
      target.healReductionRemainingMs = Math.max(target.healReductionRemainingMs || 0, 3000);
      target.healReductionDurationMs = Math.max(target.healReductionDurationMs || 0, 3000);
      recordTraitTrigger("봉쇄", "lockdown", { actor: actor.name, target: target.name });
    }
  }
  return { effects, messages };
}

function resolveDelayedSkillTraitEffects(actor, eventEffects) {
  const effects = [];
  const messages = [];
  if (!actor?.traitMechanics || !eventEffects?.length) return { effects, messages };
  const friends = living(state.combatGrid || []).filter((unit) => unit.side === actor.side);
  const foes = living(state.combatGrid || []).filter((unit) => unit.side !== actor.side);
  const targets = [...new Set(eventEffects
    .filter((entry) => entry.type === "skill" && entry.to && (entry.value?.amount || 0) > 0)
    .map((entry) => entry.to))]
    .map((id) => traitUnitById(id))
    .filter(Boolean);
  const target = targets[0];
  if (!target) return { effects, messages };

  for (const hitTarget of targets) triggerRupture(actor, hitTarget, effects, messages);
  if (actor.traitVanguardShield > 0 && !actor.traitVanguardConsumed) {
    const bonus = dealDamage(actor, target, actor.traitVanguardShield * mechanicValue(actor, "vanguardDamageRatio"), { skill: true, traitExtra: true });
    actor.shield = Math.max(0, (actor.shield || 0) - actor.traitVanguardShield);
    actor.traitVanguardShield = 0;
    actor.traitVanguardConsumed = true;
    if (bonus) effects.push(combatEffect(actor, target, "skill", { amount: bonus, extra: true }));
  }
  if (mechanicValue(actor, "pulseSkillAmpRatio") > 0 && (actor.traitPulseReadyAt || 0) <= combatElapsedMs) {
    let total = 0;
    for (const enemy of foes.filter((unit) => distanceBetween(target, unit) <= 1)) {
      const damage = dealSkillDamage(actor, enemy, actor.skillAmp * mechanicValue(actor, "pulseSkillAmpRatio"), { traitExtra: true });
      total += damage;
      if (damage) effects.push(combatEffect(actor, enemy, "skill", { amount: damage, extra: true }));
    }
    actor.traitPulseReadyAt = combatElapsedMs + 2000;
    if (total) {
      messages.push(`${actor.name} 파동 ${total} 피해`);
      recordTraitTrigger("파동", "pulse", { actor: actor.name, damage: total, delayed: true });
    }
  }
  if (actor.traitFinaleReady && !actor.traitFinaleUsed) {
    const original = eventEffects.find((entry) => entry.type === "skill" && entry.to === target.id)?.value?.amount || 0;
    const bonus = dealDamage(actor, target, original * mechanicValue(actor, "finaleSkillDamageAdd"), { skill: true, traitExtra: true });
    actor.traitFinaleUsed = true;
    actor.traitFinaleReady = false;
    if (bonus) {
      effects.push(combatEffect(actor, target, "skill", { amount: bonus, extra: true }));
      recordTraitTrigger("종막", "finale-skill", { actor: actor.name, damage: bonus, delayed: true });
    }
  }
  for (const hitTarget of targets) {
    if ((hitTarget.stunRemainingMs > 0 || hitTarget.rootRemainingMs > 0 || hitTarget.actionLockRemainingMs > 0)
      && mechanicValue(actor, "lockdownDamageTakenAdd") > 0) {
      hitTarget.traitLockdownDamageTakenAdd = Math.max(hitTarget.traitLockdownDamageTakenAdd || 0, mechanicValue(actor, "lockdownDamageTakenAdd"));
      hitTarget.healReduction = Math.max(hitTarget.healReduction || 0, mechanicValue(actor, "lockdownHealReduction"));
      hitTarget.traitLockdownRemainingMs = 3000;
      hitTarget.healReductionRemainingMs = Math.max(hitTarget.healReductionRemainingMs || 0, 3000);
      hitTarget.healReductionDurationMs = Math.max(hitTarget.healReductionDurationMs || 0, 3000);
      recordTraitTrigger("봉쇄", "lockdown", { actor: actor.name, target: hitTarget.name, delayed: true });
    }
  }
  return { effects, messages };
}

function unitAugmentEffect(unit, type) {
  if (!unit || unit.side !== "ally") return null;
  return selectedAugmentEffects(type).find((effect) => effect.unit === unit.name) || null;
}

function hasUnitAugment(unit, type) {
  return Boolean(unitAugmentEffect(unit, type));
}

function enemyDifficultyStage() {
  return Math.floor((state.round - 1) / balance.battle.bossInterval);
}

function enemyScale(kind) {
  const interval = balance.battle.bossInterval;
  const earlyEndRound = balance.battle.enemyEarlyGrowthEndRound ?? 0;
  const releaseRound = balance.battle.enemyScaleCapReleaseRound ?? Infinity;
  const cap = kind === "hp" ? balance.battle.enemyHpScaleCap : balance.battle.enemyAtkScaleCap;
  const base = kind === "hp" ? balance.battle.enemyBaseHpScale : balance.battle.enemyBaseAtkScale;
  const earlyRoundGrowth = kind === "hp" ? balance.battle.enemyEarlyHpRoundGrowth : balance.battle.enemyEarlyAtkRoundGrowth;
  const earlyStageGrowth = kind === "hp" ? balance.battle.enemyEarlyStageHpGrowth : balance.battle.enemyEarlyStageAtkGrowth;
  const midRoundGrowth = kind === "hp" ? balance.battle.enemyMidHpRoundGrowth : balance.battle.enemyMidAtkRoundGrowth;
  const midStageGrowth = kind === "hp" ? balance.battle.enemyMidStageHpGrowth : balance.battle.enemyMidStageAtkGrowth;
  const postRoundGrowth = kind === "hp" ? balance.battle.enemyPostCapHpRoundGrowth : balance.battle.enemyPostCapAtkRoundGrowth;
  const postStageGrowth = kind === "hp" ? balance.battle.enemyPostCapHpStageGrowth : balance.battle.enemyPostCapAtkStageGrowth;
  const round = state.round;
  const stage = enemyDifficultyStage();
  const earlyStage = Math.floor((earlyEndRound - 1) / interval);
  const earlyScale = base + earlyEndRound * earlyRoundGrowth + earlyStage * earlyStageGrowth;

  if (round <= earlyEndRound) {
    return Math.min(cap, base + round * earlyRoundGrowth + stage * earlyStageGrowth);
  }
  if (round <= releaseRound) {
    const elapsedRounds = round - earlyEndRound;
    const elapsedStages = Math.max(0, stage - earlyStage);
    return Math.min(cap, earlyScale + elapsedRounds * midRoundGrowth + elapsedStages * midStageGrowth);
  }
  const releaseStage = Math.floor((releaseRound - 1) / interval);
  return cap + (round - releaseRound) * (postRoundGrowth ?? 0) + Math.max(0, stage - releaseStage) * (postStageGrowth ?? 0);
}

function rollEnemyTier(stage) {
  const oddsTable = balance.battle.enemyTierOddsByStage || [[100, 0, 0]];
  const odds = oddsTable[Math.min(stage, oddsTable.length - 1)] || oddsTable[0];
  const roll = random() * 100;
  let sum = 0;
  const minimumTier = state.round > (balance.battle.enemyMinimumTierAfterRound ?? Infinity) ? 2 : 1;
  for (let i = 0; i < odds.length; i++) {
    sum += odds[i];
    if (roll < sum) return Math.max(minimumTier, i + 1);
  }
  return minimumTier;
}

function enemyBaseStats(unit) {
  const table = balance.battle.enemyBaseStatsByCost || {};
  return table[unit.cost] || table[String(unit.cost)] || table["1"] || {
    hp: 82,
    atk: 18,
    skillAmp: 12,
    defense: 4,
    speed: 0.94,
  };
}
function makeEnemyUnit(base, tier, stage, hpScale, atkScale) {
  const stats = enemyBaseStats(base);
  const hpMultiplier = tierStatMultiplier(balance, base.cost, tier, "hp");
  const atkMultiplier = tierStatMultiplier(balance, base.cost, tier, "atk");
  const skillAmpMultiplier = tierStatMultiplier(balance, base.cost, tier, "skillAmp");
  const defenseMultiplier = tierStatMultiplier(balance, base.cost, tier, "defense");
  const unit = {
    ...base,
    id: combatId("enemy"),
    tier,
    cost: base.cost,
    maxHp: Math.round(stats.hp * hpMultiplier),
    hp: Math.round(stats.hp * hpMultiplier),
    atk: Math.round(stats.atk * atkMultiplier),
    speed: stats.speed,
    skillAmp: Math.round(stats.skillAmp * skillAmpMultiplier),
    defense: Math.round(stats.defense * defenseMultiplier),
  };
  unit.maxHp = Math.round((unit.maxHp + stage * 14) * hpScale);
  unit.hp = unit.maxHp;
  unit.atk = Math.max(3, Math.round((unit.atk + stage * 2) * atkScale));
  unit.skillAmp = Math.max(2, Math.round((unit.skillAmp + stage * 2) * atkScale));
  unit.defense = Math.max(0, Math.round((unit.defense + stage) * hpScale));
  applyEnemyRoleStatMultipliers(unit);
  return unit;
}

function applyEnemyRoleStatMultipliers(unit) {
  const multipliers = balance.battle.enemyRoleStatMultipliers?.[unit.role];
  if (!multipliers) return;
  if (Number.isFinite(multipliers.hp)) {
    unit.maxHp = Math.max(1, Math.round(unit.maxHp * multipliers.hp));
    unit.hp = unit.maxHp;
  }
  if (Number.isFinite(multipliers.atk)) unit.atk = Math.max(1, Math.round(unit.atk * multipliers.atk));
  if (Number.isFinite(multipliers.skillAmp)) unit.skillAmp = Math.max(1, Math.round(unit.skillAmp * multipliers.skillAmp));
  if (Number.isFinite(multipliers.defense)) unit.defense = Math.max(0, Math.round(unit.defense * multipliers.defense));
}

function baseCritStats(unit) {
  const base = roster.find((entry) => entry.name === unit.name);
  return {
    critChance: base?.critChance ?? 0,
    critDamage: base?.critDamage ?? 1.5,
    openingCritMultiplier: base?.openingCritMultiplier ?? 1,
  };
}

function isBossRound() {
  return state.gameMode !== "pvp" && state.round % balance.battle.bossInterval === 0;
}

function currentBossInfo() {
  if (!isBossRound()) return null;
  const stage = Math.max(1, state.round / balance.battle.bossInterval);
  return bossRoster[(stage - 1) % bossRoster.length];
}

function makeBossUnit(stage) {
  const base = bossRoster[(stage - 1) % bossRoster.length];
  const bossIndex = Math.max(0, stage - 1);
  const bossCycle = Math.floor(bossIndex / bossRoster.length);
  const hpScale = (balance.battle.bossBaseHpMultiplier ?? 1)
    * (1 + bossIndex * balance.battle.bossHpGrowth)
    * (1 + bossCycle * (balance.battle.bossCycleHpGrowth ?? 0));
  const powerScale = (balance.battle.bossBasePowerMultiplier ?? 1)
    * (1 + bossIndex * balance.battle.bossPowerGrowth)
    * (1 + bossCycle * (balance.battle.bossCyclePowerGrowth ?? 0));
  const defenseScale = (balance.battle.bossBaseDefenseMultiplier ?? 1)
    * (1 + bossIndex * balance.battle.bossDefenseGrowth)
    * (1 + bossCycle * (balance.battle.bossCycleDefenseGrowth ?? 0));
  return {
    ...base,
    id: combatId("boss"),
    tier: Math.min(3, 1 + Math.floor(stage / 2)),
    cost: 5,
    boss: true,
    maxHp: Math.round(base.maxHp * hpScale),
    hp: Math.round(base.maxHp * hpScale),
    atk: Math.round(base.atk * powerScale),
    skillAmp: Math.round(base.skillAmp * powerScale),
    defense: Math.round(base.defense * defenseScale),
    summonCount: 0,
    immuneUsed: false,
    immuneRemainingMs: 0,
  };
}

function weightedSample(items, weightKey = "weight") {
  const total = items.reduce((sum, item) => sum + Math.max(0, item[weightKey] ?? 1), 0);
  if (total <= 0) return randomChoice(items);
  let roll = random() * total;
  for (const item of items) {
    roll -= Math.max(0, item[weightKey] ?? 1);
    if (roll <= 0) return item;
  }
  return items.at(-1);
}

function enemyCompositionConfig() {
  return balance.battle.enemyComposition || {};
}

function pickEnemyCompositionTemplate() {
  const config = enemyCompositionConfig();
  const templates = config.templates?.length ? config.templates : [
    { id: "random", weight: 1, roles: { dealer: 1 } },
  ];
  return weightedSample(templates);
}

function minDealersForCount(count) {
  const rules = enemyCompositionConfig().minDealersByEnemyCount || [];
  return rules
    .filter((rule) => count >= rule.count)
    .reduce((max, rule) => Math.max(max, rule.min), 0);
}

function targetGroupCounts(count, template) {
  const roles = template.roles || { dealer: 1 };
  const entries = Object.entries(roles).filter(([, ratio]) => ratio > 0);
  const raw = entries.map(([group, ratio]) => {
    const value = ratio * count;
    return { group, count: Math.floor(value), remainder: value % 1 };
  });
  let assigned = raw.reduce((sum, item) => sum + item.count, 0);
  for (const item of raw.sort((a, b) => b.remainder - a.remainder)) {
    if (assigned >= count) break;
    item.count += 1;
    assigned += 1;
  }
  const counts = Object.fromEntries(raw.map((item) => [item.group, item.count]));
  const config = enemyCompositionConfig();
  const supportMax = Math.floor(count * (config.maxSupportRatio ?? 1));
  if (counts.support > supportMax) {
    const overflow = counts.support - supportMax;
    counts.support = supportMax;
    counts.dealer = (counts.dealer || 0) + overflow;
  }
  const minDealers = minDealersForCount(count);
  if ((counts.dealer || 0) < minDealers) {
    const need = minDealers - (counts.dealer || 0);
    const fromSupport = Math.min(need, counts.support || 0);
    counts.support = (counts.support || 0) - fromSupport;
    counts.dealer = (counts.dealer || 0) + fromSupport;
    const remaining = need - fromSupport;
    if (remaining > 0) {
      counts.frontline = Math.max(0, (counts.frontline || 0) - remaining);
      counts.dealer = (counts.dealer || 0) + remaining;
    }
  }
  return counts;
}

function roleMatchesGroup(unit, group) {
  const groups = enemyCompositionConfig().roleGroups || {};
  return (groups[group] || []).includes(unit.role);
}

function countRoles(units, roles) {
  return units.filter((unit) => roles.includes(unit.role)).length;
}

function canAddEnemy(picked, candidate, countByName, count) {
  const config = enemyCompositionConfig();
  const maxSameUnit = config.maxSameUnit ?? Infinity;
  if ((countByName[candidate.name] || 0) >= maxSameUnit) return false;

  const next = [...picked, candidate];
  const supportRoles = config.supportRoles || [];
  const defensiveRoles = config.defensiveRoles || [];
  const maxSupport = Math.floor(count * (config.maxSupportRatio ?? 1));
  const maxDefensive = Math.ceil(count * (config.maxDefensiveRatio ?? 1));
  if (supportRoles.length && countRoles(next, supportRoles) > maxSupport) return false;
  if (defensiveRoles.length && countRoles(next, defensiveRoles) > maxDefensive) return false;
  return true;
}

function chooseEnemyBase(candidates, group, picked, countByName, count) {
  const groupCandidates = candidates.filter((unit) => roleMatchesGroup(unit, group));
  const pools = [groupCandidates, candidates];
  for (const pool of pools) {
    const available = pool.filter((unit) => canAddEnemy(picked, unit, countByName, count));
    if (available.length) return randomChoice(available);
  }
  return randomChoice(candidates);
}

function enemyGroupsForCount(count) {
  const template = pickEnemyCompositionTemplate();
  const counts = targetGroupCounts(count, template);
  const groups = [];
  for (const [group, groupCount] of Object.entries(counts)) {
    for (let i = 0; i < groupCount; i++) groups.push(group);
  }
  return groups.sort((a, b) => {
    const priority = { frontline: 0, dealer: 1, support: 2 };
    return (priority[a] ?? 9) - (priority[b] ?? 9) || random() - 0.5;
  });
}

function enemySlotRow(index) {
  return Math.floor(index / balance.battle.columns);
}

function enemySlotPoolForGroup(group) {
  const rows = enemyRows();
  const frontlineStart = Math.max(0, rows - 2);
  const order = balance.battle.enemySpawnOrder?.length
    ? balance.battle.enemySpawnOrder
    : Array.from({ length: balance.battle.enemySlots }, (_, index) => index);
  const pools = {
    frontline: order.filter((index) => enemySlotRow(index) >= frontlineStart),
    dealer: order.filter((index) => enemySlotRow(index) < frontlineStart),
    support: order.filter((index) => enemySlotRow(index) < frontlineStart),
  };
  return pools[group] || pools.dealer;
}

function placeEnemyUnit(slots, unit, group) {
  const preferred = enemySlotPoolForGroup(group);
  const fallback = balance.battle.enemySpawnOrder?.length
    ? balance.battle.enemySpawnOrder
    : Array.from({ length: balance.battle.enemySlots }, (_, index) => index);
  const index = [...preferred, ...fallback].find((slotIndex) => slotIndex >= 0 && slotIndex < slots.length && !slots[slotIndex]);
  if (index !== undefined) slots[index] = unit;
}

function makeEnemies() {
  const stage = enemyDifficultyStage();
  const slots = Array(balance.battle.enemySlots).fill(null);
  if (state.debugMode && state.debugDummies?.some(Boolean)) {
    return state.debugDummies.map((dummy) => dummy ? {
      ...dummy,
      id: combatId("dummy"),
      hp: dummy.maxHp,
      side: "enemy",
    } : null);
  }
  if (isBossRound()) {
    slots[bossSpawnIndex()] = makeBossUnit(Math.max(1, state.round / balance.battle.bossInterval));
    return slots;
  }

  const segmentRound = ((state.round - 1) % balance.battle.bossInterval) + 1;
  const allyCount = Math.max(1, boardUnits().length);
  const baselineCount = balance.battle.enemySegmentCounts[segmentRound - 1] || 4;
  const segmentPressure = (segmentRound >= 8 ? 1 : 0) + (segmentRound >= 12 ? 1 : 0);
  const stagePressure = Math.floor(stage / 2);
  const count = Math.min(balance.battle.maxFieldEnemies, Math.max(baselineCount, allyCount) + segmentPressure + stagePressure);
  const maxCost = Math.min(5, 1 + stage + (segmentRound >= 5 ? 1 : 0));
  const candidates = roster.filter((unit) => unit.cost <= maxCost);
  const hpScale = enemyScale("hp");
  const atkScale = enemyScale("atk");
  const groups = enemyGroupsForCount(count);
  const picked = [];
  const countByName = {};
  Array.from({ length: count }, (_, i) => {
    const base = chooseEnemyBase(candidates, groups[i] || "dealer", picked, countByName, count);
    const unit = makeEnemyUnit(base, rollEnemyTier(stage), stage, hpScale, atkScale);
    picked.push(base);
    countByName[base.name] = (countByName[base.name] || 0) + 1;
    placeEnemyUnit(slots, unit, groups[i] || "dealer");
  });
  return slots;
}

function previewBossEnemies() {
  const slots = Array(balance.battle.enemySlots).fill(null);
  if (isBossRound()) {
    const index = bossSpawnIndex();
    slots[index] = makeBossUnit(Math.max(1, state.round / balance.battle.bossInterval));
    slots[index].side = "enemy";
  }
  return slots;
}

function living(units) {
  return units.filter((unit) => unit && unit.hp > 0);
}

function survivorStarDamage(units) {
  return living(units).reduce((total, unit) => total + (unit.tier || 1), 0);
}

function unitAttackRange(unit) {
  const baseRange = Number.isFinite(unit.attackRange)
    ? unit.attackRange
    : ["사격", "술법", "지원"].includes(unit.role)
      ? balance.battle.rangedRange
      : balance.battle.meleeRange;
  return Math.max(1, baseRange + Math.round(unit.rangeBonus || 0));
}

function unitMaxMana(unit) {
  return Math.max(40, Math.round(unit.maxMana || 100) - Math.round(unit.maxManaReduction || 0));
}

function gainMana(unit, amount) {
  if (!unit || amount <= 0) return;
  if (unit.shieldDefenseRemainingMs > 0) return;
  if (unit.peaceRemainingMs > 0) return;
  if (unit.lifeShareRemainingMs > 0) return;
  if (unit.manaLockRemainingMs > 0) return;
  unit.mana = Math.min(unitMaxMana(unit), (unit.mana || 0) + Math.round(amount * (unit.manaGain || 1)));
}

function grantTimedShield(target, field, amount, durationMs) {
  const previous = Math.max(0, Number(target[field]) || 0);
  if (previous > 0) target.shield = Math.max(0, (target.shield || 0) - previous);
  const shield = Math.max(1, Math.round(amount));
  target[field] = shield;
  target[`${field}RemainingMs`] = durationMs;
  target[`${field}DurationMs`] = durationMs;
  target.shield = (target.shield || 0) + shield;
  return shield;
}

function applyHeal(target, amount) {
  if (!target || amount <= 0 || target.hp <= 0) return 0;
  const reduction = Math.max(0, Math.min(0.9, target.healReduction || 0));
  const heal = Math.max(0, Math.round(amount * (1 - reduction)));
  if (!heal) return 0;
  target.hp = Math.min(target.maxHp, target.hp + heal);
  target.status = "healed";
  return heal;
}

function unitSlot(unit) {
  const cols = balance.battle.columns;
  if (state.combatGrid) {
    const index = state.combatGrid.indexOf(unit);
    if (index < 0) return null;
    return { arr: state.combatGrid, index, x: index % cols, y: Math.floor(index / cols) };
  }
  const arr = unit.side === "enemy" ? state.enemies : state.board;
  const index = arr.indexOf(unit);
  if (index < 0) return null;
  const yOffset = unit.side === "enemy" ? 0 : allyStartRow();
  return { arr, index, x: index % cols, y: yOffset + Math.floor(index / cols) };
}

function hexCell(x, y) {
  return { q: x, r: y - Math.floor(x / 2) };
}

function hexDistanceSlots(a, b) {
  const ah = hexCell(a.x, a.y);
  const bh = hexCell(b.x, b.y);
  const dq = ah.q - bh.q;
  const dr = ah.r - bh.r;
  return (Math.abs(dq) + Math.abs(dq + dr) + Math.abs(dr)) / 2;
}

function slotIndexFor(side, x, y, allowCross = false) {
  const cols = balance.battle.columns;
  if (allowCross) {
    if (x < 0 || x >= cols || y < 0 || y >= totalRows()) return -1;
    return y * cols + x;
  }
  if (side === "enemy") {
    if (x < 0 || x >= cols || y < 0 || y >= enemyRows()) return -1;
    return y * cols + x;
  }
  if (x < 0 || x >= cols || y < allyStartRow() || y >= totalRows()) return -1;
  return (y - allyStartRow()) * cols + x;
}

function distanceBetween(a, b) {
  const from = unitSlot(a);
  const to = unitSlot(b);
  if (!from || !to) return 99;
  return hexDistanceSlots(from, to);
}

function canMeleeAttackCrowdedBoss(attacker, target) {
  if (!target?.boss || unitAttackRange(attacker) !== 1 || distanceBetween(attacker, target) !== 2) return false;
  const targetSlot = unitSlot(target);
  if (!targetSlot || !state.combatGrid) return false;
  return hexNeighborSteps(targetSlot.x, targetSlot.y).every((step) => {
    const index = slotIndexFor(attacker.side, targetSlot.x + step.x, targetSlot.y + step.y, true);
    return index < 0 || Boolean(state.combatGrid[index]);
  });
}

function isBacklineUnit(unit) {
  const slot = unitSlot(unit);
  if (!slot) return false;
  if (unit.side === "enemy") return slot.y <= Math.max(0, enemyRows() - 2);
  return slot.y >= allyStartRow() + Math.max(0, allyRows() - 2);
}

function compareHuntMarkCandidates(a, b) {
  const slotA = unitSlot(a);
  const slotB = unitSlot(b);
  const backlineDelta = Number(isBacklineUnit(b)) - Number(isBacklineUnit(a));
  if (backlineDelta) return backlineDelta;
  if (slotA && slotB) {
    const rowDelta = a.side === "enemy" ? slotA.y - slotB.y : slotB.y - slotA.y;
    if (rowDelta) return rowDelta;
  }
  const threatDelta = ((b.atk || 0) + (b.skillAmp || 0)) - ((a.atk || 0) + (a.skillAmp || 0));
  if (threatDelta) return threatDelta;
  return (a.hp / a.maxHp) - (b.hp / b.maxHp);
}

function activeHuntConfig(allies) {
  const hunters = living(allies).filter((unit) => unit.huntMarkTargets > 0);
  if (!hunters.length) return null;
  return {
    targets: Math.max(...hunters.map((unit) => unit.huntMarkTargets || 0)),
    damageAdd: Math.max(...hunters.map((unit) => unit.huntMarkedDamageAdd || 0)),
    defenseApplyRatio: Math.min(...hunters.map((unit) => unit.huntMarkedDefenseApplyRatio || 1)),
    transferStunMs: Math.max(...hunters.map((unit) => unit.huntTransferStunMs || 0)),
  };
}

function clearHuntMarks(enemies) {
  for (const unit of enemies) {
    if (!unit) continue;
    unit.huntMarked = false;
    unit.huntMarkRank = 0;
    unit.huntMarkedDamageAdd = 0;
    unit.huntMarkedDefenseApplyRatio = 1;
  }
}

function assignHuntMarks(allies, enemies, { transfer = false } = {}) {
  const config = activeHuntConfig(allies);
  if (!config?.targets) return [];
  clearHuntMarks(enemies);
  const targets = living(enemies).sort(compareHuntMarkCandidates).slice(0, config.targets);
  targets.forEach((unit, index) => {
    unit.huntMarked = true;
    unit.huntMarkRank = index + 1;
    unit.huntMarkedDamageAdd = config.damageAdd;
    unit.huntMarkedDefenseApplyRatio = config.defenseApplyRatio;
    if (transfer && config.transferStunMs > 0) applyStunMs(unit, config.transferStunMs);
  });
  return targets;
}

function refreshHuntMarksAfterDeath(defeated) {
  if (!defeated?.huntMarked || !state.combatGrid) return [];
  const units = state.combatGrid.filter(Boolean);
  const allies = units.filter((unit) => unit.side !== defeated.side && unit.hp > 0);
  const enemies = units.filter((unit) => unit.side === defeated.side && unit !== defeated && unit.hp > 0);
  return assignHuntMarks(allies, enemies, { transfer: true });
}

function nearestTarget(attacker, enemies) {
  const alive = living(enemies);
  if (!alive.length) return null;
  return alive.reduce((best, unit) => {
    const bestDistance = distanceBetween(attacker, best);
    const unitDistance = distanceBetween(attacker, unit);
    if (unitDistance !== bestDistance) return unitDistance < bestDistance ? unit : best;
    return unit.hp < best.hp ? unit : best;
  }, alive[0]);
}

function isFrontlineTarget(unit) {
  return ["철벽", "돌격", "투혼", "격전"].includes(unit.trait) || ["방패", "돌격", "검객", "난투"].includes(unit.role);
}

function isBacklineDiver(unit) {
  return hasActiveTrait(unit, "암습");
}

function backlineJumpRows(unit) {
  return unit.side === "ally" ? [0, 1] : [totalRows() - 1, totalRows() - 2];
}

function enemyBacklineRows(attacker) {
  return attacker.side === "ally" ? [0, 1] : [totalRows() - 1, totalRows() - 2];
}

function emptyBacklineSlots(unit, preferredTarget = null) {
  const from = unitSlot(unit);
  if (!state.combatGrid || !from) return [];
  const rows = backlineJumpRows(unit);
  const foes = living(state.combatGrid).filter((other) => other.side && other.side !== unit.side);
  const diveTargets = foes
    .filter((target) => unitSlot(target))
    .sort((a, b) => {
      if (a === preferredTarget) return -1;
      if (b === preferredTarget) return 1;
      const backlineDelta = Number(isBacklineUnit(b)) - Number(isBacklineUnit(a));
      if (backlineDelta) return backlineDelta;
      return compareByDistanceThenHp(unit, a, b);
    });
  const slots = [];
  const targetSlots = diveTargets
    .map((target) => ({ target, slot: unitSlot(target) }))
    .filter(({ slot }) => slot);
  for (const { target, slot: targetSlot } of targetSlots) {
    for (const step of hexNeighborSteps(targetSlot.x, targetSlot.y)) {
      const x = targetSlot.x + step.x;
      const y = targetSlot.y + step.y;
      const index = slotIndexFor(unit.side, x, y, true);
      if (index < 0 || state.combatGrid[index]) continue;
      const crossedIntoEnemySide = unit.side === "ally" ? y < allyStartRow() : y >= allyStartRow();
      const slot = {
        index,
        x,
        y,
        distance: Math.abs(x - from.x),
        targetPriority: target === preferredTarget ? 0 : 1,
        backlinePriority: isBacklineUnit(target) ? 0 : 1,
        territoryPriority: crossedIntoEnemySide ? 0 : 1,
        target,
      };
      if (!slots.some((item) => item.index === index)) slots.push(slot);
    }
  }
  if (slots.length) {
    return slots.sort((a, b) => a.targetPriority - b.targetPriority
      || a.backlinePriority - b.backlinePriority
      || a.territoryPriority - b.territoryPriority
      || a.distance - b.distance
      || a.index - b.index);
  }
  for (const y of rows) {
    for (let x = 0; x < balance.battle.columns; x++) {
      const index = slotIndexFor(unit.side, x, y, true);
      if (index < 0 || state.combatGrid[index]) continue;
      slots.push({ index, x, y, distance: Math.abs(x - from.x), rowPriority: rows.indexOf(y) });
    }
  }
  return slots.sort((a, b) => a.rowPriority - b.rowPriority || a.distance - b.distance || a.index - b.index);
}

function placeBacklineDivers(units) {
  let moved = 0;
  const divers = units.filter((unit) =>
    isBacklineDiver(unit)
    && unit.status !== "tactical-pulled"
    && !unit.forcedFocusTargetId
  );
  for (const side of ["ally", "enemy"]) {
    const sideDivers = divers.filter((unit) => unit.side === side);
    if (!sideDivers.length) continue;
    const rows = enemyBacklineRows(sideDivers[0]);
    const foes = living(units).filter((unit) => unit.side && unit.side !== side);
    const backline = foes.filter((unit) => rows.includes(unitSlot(unit)?.y));
    const focusTarget = (backline.length ? backline : foes)
      .slice()
      .sort((a, b) => (a.hp + a.defense * 4) - (b.hp + b.defense * 4) || a.hp - b.hp)[0];

    for (const unit of sideDivers) {
      const from = unitSlot(unit);
      const to = emptyBacklineSlots(unit, focusTarget)[0];
      if (!from || !to) continue;
      state.combatGrid[from.index] = null;
      state.combatGrid[to.index] = unit;
      unit.status = "moving";
      const diveTarget = to.target || focusTarget;
      if (diveTarget?.id) {
        unit.openingDiverTargetId = diveTarget.id;
        unit.focusTargetId = diveTarget.id;
        unit.hasPickedOpeningTarget = true;
      }
      moved += 1;
    }
  }
  return moved;
}

function backlineDepthFor(attacker, target) {
  const slot = unitSlot(target);
  if (!slot) return -1;
  return attacker.side === "enemy" ? slot.y : totalRows() - 1 - slot.y;
}

function compareByDistanceThenHp(attacker, a, b) {
  const distanceA = distanceBetween(attacker, a);
  const distanceB = distanceBetween(attacker, b);
  if (distanceA !== distanceB) return distanceA - distanceB;
  return a.hp - b.hp;
}

function pickOpeningTarget(attacker, alive) {
  if (isBacklineDiver(attacker)) {
    return alive.slice().sort((a, b) => {
      const depthA = backlineDepthFor(attacker, a);
      const depthB = backlineDepthFor(attacker, b);
      if (depthA !== depthB) return depthB - depthA;
      return compareByDistanceThenHp(attacker, a, b);
    })[0];
  }

  const frontline = alive.filter(isFrontlineTarget);
  const candidates = frontline.length ? frontline : alive;
  return candidates.slice().sort((a, b) => compareByDistanceThenHp(attacker, a, b))[0];
}

function moveToward(attacker, target) {
  if (attacker.rootRemainingMs > 0) return false;
  const from = unitSlot(attacker);
  const to = unitSlot(target);
  if (!from || !to) return false;
  if (hexDistanceSlots(from, to) <= unitAttackRange(attacker)) return false;
  const arr = state.combatGrid || (attacker.side === "enemy" ? state.enemies : state.board);
  const range = unitAttackRange(attacker);
  const visited = new Set([from.index]);
  const parents = new Map();
  const queue = [{ x: from.x, y: from.y, index: from.index }];
  let best = { ...from, distance: hexDistanceSlots(from, to) };
  let goal = null;

  for (let cursor = 0; cursor < queue.length; cursor++) {
    const current = queue[cursor];
    const currentDistance = hexDistanceSlots(current, to);
    if (currentDistance < best.distance) best = { ...current, distance: currentDistance };
    if (current.index !== from.index && currentDistance <= range) {
      goal = current;
      break;
    }

    const nextSlots = hexNeighborSteps(current.x, current.y)
      .map((step) => ({ x: current.x + step.x, y: current.y + step.y }))
      .map((slot) => ({ ...slot, index: slotIndexFor(attacker.side, slot.x, slot.y, Boolean(state.combatGrid)) }))
      .filter((slot) => slot.index >= 0 && !visited.has(slot.index) && !arr[slot.index])
      .sort((a, b) => hexDistanceSlots(a, to) - hexDistanceSlots(b, to));

    for (const slot of nextSlots) {
      visited.add(slot.index);
      parents.set(slot.index, current.index);
      queue.push(slot);
    }
  }

  const destination = goal || (best.index !== from.index ? best : null);
  if (!destination) return false;

  let nextIndex = destination.index;
  while (parents.get(nextIndex) !== from.index) {
    nextIndex = parents.get(nextIndex);
    if (nextIndex == null) return false;
  }

  if (arr[nextIndex]) return false;
  arr[from.index] = null;
  arr[nextIndex] = attacker;
  attacker.status = "moving";
  return true;
}

function removeDeadUnits(units) {
  if (!state.combatGrid) return;
  for (const unit of units) {
    if (!unit || unit.hp > 0) continue;
    const index = state.combatGrid.indexOf(unit);
    if (index >= 0) state.combatGrid[index] = null;
  }
}

function triggerFenrirLastStand(unit) {
  if (!unit || unit.skillId !== "fenrir_last_stand" || unit.fenrirLastStandUsed) return null;
  unit.fenrirLastStandUsed = true;
  unit.fenrirLastStandActive = true;
  unit.fenrirLastStandRemainingMs = 800;
  unit.fenrirLastStandDurationMs = 800;
  unit.hp = Math.max(1, Math.round(unit.maxHp * 0.35));
  unit.fenrirLastStandSpeedDelta = unit.speed * 0.15;
  unit.speed += unit.fenrirLastStandSpeedDelta;
  unit.mana = 0;
  unit.status = "last-stand";
  return combatEffect(unit, unit, "heal", { amount: unit.hp });
}

function hexNeighborSteps(x, y) {
  const steps = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      if (dx === 0 && dy === 0) continue;
      if (hexDistanceSlots({ x, y }, { x: x + dx, y: y + dy }) === 1) steps.push({ x: dx, y: dy });
    }
  }
  return steps;
}

function moveNextToUnit(unit, anchor) {
  if (!state.combatGrid || unit.hp <= 0 || anchor.hp <= 0) return false;
  const from = unitSlot(unit);
  const anchorSlot = unitSlot(anchor);
  if (!from || !anchorSlot) return false;
  if (hexDistanceSlots(from, anchorSlot) === 1) return true;
  const destination = hexNeighborSteps(anchorSlot.x, anchorSlot.y)
    .map((step) => ({ x: anchorSlot.x + step.x, y: anchorSlot.y + step.y }))
    .map((slot) => ({ ...slot, index: slotIndexFor(unit.side, slot.x, slot.y, true) }))
    .filter((slot) => slot.index >= 0 && !state.combatGrid[slot.index])
    .sort((a, b) => hexDistanceSlots(from, a) - hexDistanceSlots(from, b) || a.index - b.index)[0];
  if (!destination) return false;
  state.combatGrid[from.index] = null;
  state.combatGrid[destination.index] = unit;
  unit.status = "moving";
  return true;
}

function resolveExclusiveRescue(target) {
  const units = state.combatGrid?.filter(Boolean) || [];
  const rescue = triggerExclusiveRescue(target, units);
  if (!rescue) return;
  moveNextToUnit(rescue.unit, rescue.partner);
  if (rescue.releaseAggro) {
    for (const enemy of units.filter((unit) => unit.side !== rescue.unit.side)) {
      if (enemy.focusTargetId === rescue.unit.id) enemy.focusTargetId = null;
      if (enemy.forcedFocusTargetId === rescue.unit.id) enemy.forcedFocusTargetId = null;
      enemy.hasPickedOpeningTarget = false;
    }
  }
  const heal = applyHeal(rescue.unit, rescue.unit.maxHp * rescue.healRatio);
  state.pendingHiddenEffects ||= [];
  if (heal > 0) state.pendingHiddenEffects.push(combatEffect(rescue.unit, rescue.unit, "heal", { amount: heal }));
  addLog(`${rescue.rule.name} 발동: ${rescue.unit.name}이 ${rescue.partner.name} 옆으로 이동해 체력 ${heal} 회복${rescue.releaseAggro ? " / 어그로 해제" : ""}.`);
}

function summonHiddenClones(allies) {
  if (!state.combatGrid) return [];
  const summoned = [];
  for (const owner of allies.filter((unit) => unit.hiddenCloneSummon)) {
    const ownerSlot = unitSlot(owner);
    if (!ownerSlot) continue;
    const destination = hexNeighborSteps(ownerSlot.x, ownerSlot.y)
      .map((step) => ({ x: ownerSlot.x + step.x, y: ownerSlot.y + step.y }))
      .map((slot) => ({ ...slot, index: slotIndexFor(owner.side, slot.x, slot.y, true) }))
      .filter((slot) => slot.index >= 0 && !state.combatGrid[slot.index])
      .sort((a, b) => b.y - a.y || Math.abs(a.x - ownerSlot.x) - Math.abs(b.x - ownerSlot.x) || a.index - b.index)[0];
    if (!destination) continue;
    const ratio = Math.max(0.1, Number(owner.hiddenCloneSummon.effect.statRatio) || 0.4);
    const clone = {
      ...owner,
      id: `${owner.id}-${combatId("clone")}`,
      name: "분신",
      maxHp: Math.max(1, Math.round(owner.maxHp * ratio)),
      hp: Math.max(1, Math.round(owner.maxHp * ratio)),
      atk: Math.max(1, Math.round(owner.atk * ratio)),
      skillAmp: Math.max(0, Math.round(owner.skillAmp * ratio)),
      defense: Math.max(0, Math.round(owner.defense * ratio)),
      mana: 0,
      hiddenClone: true,
      hiddenCloneOwnerId: owner.id,
      combatBase: null,
      status: "moving",
    };
    delete clone.hiddenCloneSummon;
    delete clone.hiddenDefeatEffects;
    delete clone.hiddenKillEffects;
    delete clone.hiddenFeastEffects;
    delete clone.hiddenKillBlink;
    delete clone.hiddenLenoxPullGrowth;
    delete clone.hiddenKillGrowth;
    state.combatGrid[destination.index] = clone;
    allies.push(clone);
    summoned.push({ owner, clone });
  }
  return summoned;
}

function blinkNextToTarget(unit, enemies) {
  if (!state.combatGrid || unit.hp <= 0) return null;
  const from = unitSlot(unit);
  const target = nearestTarget(unit, enemies);
  const targetSlot = target ? unitSlot(target) : null;
  if (!from || !target || !targetSlot) return null;
  const destinations = hexNeighborSteps(targetSlot.x, targetSlot.y)
    .map((step) => ({ x: targetSlot.x + step.x, y: targetSlot.y + step.y }))
    .map((slot) => ({ ...slot, index: slotIndexFor(unit.side, slot.x, slot.y, true) }))
    .filter((slot) => slot.index >= 0 && !state.combatGrid[slot.index])
    .sort((a, b) => hexDistanceSlots(from, a) - hexDistanceSlots(from, b) || a.index - b.index);
  const destination = destinations[0];
  if (!destination) return null;
  state.combatGrid[from.index] = null;
  state.combatGrid[destination.index] = unit;
  unit.focusTargetId = target.id;
  unit.hasPickedOpeningTarget = true;
  unit.status = "moving";
  return target;
}

function unitsInRange(source, targets, range) {
  return living(targets).filter((unit) => distanceBetween(source, unit) <= range);
}

function unitsInFront(source, targets, range) {
  const from = unitSlot(source);
  if (!from) return [];
  const forward = source.side === "enemy" ? 1 : -1;
  return unitsInRange(source, targets, range).filter((unit) => {
    const to = unitSlot(unit);
    return to && (to.y - from.y) * forward >= 0;
  });
}

function centerSlotFor(unit) {
  if (!state.combatGrid) return null;
  const from = unitSlot(unit);
  if (!from) return null;
  const center = { x: (balance.battle.columns - 1) / 2, y: (totalRows() - 1) / 2 };
  const candidates = [];
  for (let y = 0; y < totalRows(); y += 1) {
    for (let x = 0; x < balance.battle.columns; x += 1) {
      const index = slotIndexFor(unit.side, x, y, true);
      if (index < 0 || state.combatGrid[index]) continue;
      candidates.push({
        x,
        y,
        index,
        centerDistance: Math.abs(x - center.x) + Math.abs(y - center.y),
        travelDistance: hexDistanceSlots(from, { x, y }),
      });
    }
  }
  return candidates.sort((a, b) => a.centerDistance - b.centerDistance || a.travelDistance - b.travelDistance || a.index - b.index)[0] || null;
}

function moveToCenter(unit) {
  const from = unitSlot(unit);
  const destination = centerSlotFor(unit);
  if (!from || !destination) return false;
  state.combatGrid[from.index] = null;
  state.combatGrid[destination.index] = unit;
  unit.status = "moving";
  return true;
}

function applyStun(unit, turns) {
  const duration = Math.max(unit.stunRemainingMs || 0, durationFromTurns(turns));
  unit.stunRemainingMs = duration;
  unit.stunDurationMs = Math.max(unit.stunDurationMs || 0, duration);
  unit.status = "stunned";
}

function applyStunMs(unit, durationMs) {
  const duration = Math.max(unit.stunRemainingMs || 0, Math.max(0, Number(durationMs) || 0));
  unit.stunRemainingMs = duration;
  unit.stunDurationMs = Math.max(unit.stunDurationMs || 0, duration);
  unit.status = "stunned";
}

function knockBack(target, source, steps) {
  if (!state.combatGrid) return 0;
  let moved = 0;
  for (let i = 0; i < steps; i++) {
    const from = unitSlot(target);
    const sourceSlot = unitSlot(source);
    if (!from || !sourceSlot) break;
    const currentDistance = hexDistanceSlots(from, sourceSlot);
    const options = hexNeighborSteps(from.x, from.y)
      .map((step) => ({ x: from.x + step.x, y: from.y + step.y }))
      .filter((slot) => {
        const index = slotIndexFor(target.side, slot.x, slot.y, true);
        if (index < 0 || state.combatGrid[index]) return false;
        return hexDistanceSlots(slot, sourceSlot) > currentDistance;
      })
      .sort((a, b) => hexDistanceSlots(b, sourceSlot) - hexDistanceSlots(a, sourceSlot));
    if (!options.length) break;
    const next = options[0];
    const nextIndex = slotIndexFor(target.side, next.x, next.y, true);
    state.combatGrid[from.index] = null;
    state.combatGrid[nextIndex] = target;
    moved++;
  }
  if (moved) target.status = "moving";
  return moved;
}

function backlineTargets(caster, enemies, count = 3) {
  return living(enemies)
    .slice()
    .sort((a, b) => {
      const slotA = unitSlot(a);
      const slotB = unitSlot(b);
      const depthA = slotA ? (caster.side === "enemy" ? slotA.y : -slotA.y) : 0;
      const depthB = slotB ? (caster.side === "enemy" ? slotB.y : -slotB.y) : 0;
      if (depthA !== depthB) return depthB - depthA;
      return a.hp - b.hp;
    })
    .slice(0, count);
}

function isFrontlineUnit(unit) {
  const slot = unitSlot(unit);
  if (!slot) return false;
  if (unit.side === "enemy") return slot.y >= Math.max(0, enemyRows() - 2);
  return slot.y < allyStartRow() + 2;
}

function frontlineTargets(caster, enemies, count = 1) {
  const frontline = living(enemies).filter(isFrontlineUnit);
  const candidates = frontline.length ? frontline : living(enemies);
  return candidates
    .slice()
    .sort((a, b) => compareByDistanceThenHp(caster, a, b))
    .slice(0, count);
}

function summonOmega(caster) {
  const hanaPattern = bossPatterns.hana;
  const casterSlot = unitSlot(caster);
  if (!state.combatGrid || !casterSlot) return null;
  const range = hanaPattern.summonRange || 1;
  const emptySlots = [];
  for (let y = 0; y < totalRows(); y++) {
    for (let x = 0; x < balance.battle.columns; x++) {
      const index = slotIndexFor(caster.side, x, y, true);
      if (index < 0 || state.combatGrid[index]) continue;
      const distance = hexDistanceSlots({ x, y }, casterSlot);
      if (distance > 0 && distance <= range) emptySlots.push({ index, distance, y });
    }
  }
  emptySlots.sort((a, b) => a.distance - b.distance || a.y - b.y || a.index - b.index);
  const index = emptySlots[0]?.index;
  if (index == null) return null;
  const omega = {
    ...bossRoster.find((boss) => boss.pattern === "omega"),
    id: combatId("omega"),
    tier: 2,
    cost: 5,
    boss: true,
    summoned: true,
    maxHp: Math.round(caster.maxHp * hanaPattern.summonHpRatio),
    hp: Math.round(caster.maxHp * hanaPattern.summonHpRatio),
    atk: Math.round(caster.atk * hanaPattern.summonAtkRatio),
    skillAmp: Math.round(caster.skillAmp * hanaPattern.summonSkillAmpRatio),
    defense: Math.round(caster.defense * hanaPattern.summonDefenseRatio),
    summonCount: 0,
    immuneUsed: false,
    immuneRemainingMs: 0,
  };
  prepareCombatUnit(omega, caster.side);
  state.enemies[index] = omega;
  state.combatGrid[index] = omega;
  caster.summonCount += 1;
  return omega;
}

function applyRoot(unit, turns) {
  const duration = Math.max(unit.rootRemainingMs || 0, durationFromTurns(turns));
  unit.rootRemainingMs = duration;
  unit.rootDurationMs = Math.max(unit.rootDurationMs || 0, duration);
  unit.status = "rooted";
}

function applyActionSlow(unit, turns, ratio = 0.45) {
  const duration = durationFromTurns(turns);
  unit.actionCooldownMs = Math.max(unit.actionCooldownMs || 0, duration * ratio);
  unit.status = "slowed";
}

function clearControlStatuses(unit) {
  unit.stunRemainingMs = 0;
  unit.stunDurationMs = 0;
  unit.actionLockRemainingMs = 0;
  unit.actionLockDurationMs = 0;
  unit.manaLockRemainingMs = 0;
  unit.manaLockDurationMs = 0;
  unit.rootRemainingMs = 0;
  unit.rootDurationMs = 0;
  unit.healReduction = 0;
  unit.healReductionRemainingMs = 0;
  unit.healReductionDurationMs = 0;
}

function unitById(id) {
  return state.combatGrid?.find((unit) => unit?.id === id && unit.hp > 0) || null;
}

function activeLifeSharePartner(unit) {
  if (!unit?.lifeSharePairId || unit.lifeShareRemainingMs <= 0) return null;
  const partner = unitById(unit.lifeSharePartnerId);
  if (!partner || partner.lifeSharePairId !== unit.lifeSharePairId || partner.lifeShareRemainingMs <= 0) return null;
  return partner;
}

function redistributeLifeShare(unit) {
  const partner = activeLifeSharePartner(unit);
  if (!partner) return false;
  const totalMaxHp = Math.max(1, unit.maxHp + partner.maxHp);
  const totalHp = Math.max(2, unit.hp + partner.hp);
  const ratio = Math.min(1, totalHp / totalMaxHp);
  unit.hp = Math.max(1, Math.min(unit.maxHp, Math.round(unit.maxHp * ratio)));
  partner.hp = Math.max(1, Math.min(partner.maxHp, totalHp - unit.hp));
  if (partner.hp > partner.maxHp) {
    const overflow = partner.hp - partner.maxHp;
    partner.hp = partner.maxHp;
    unit.hp = Math.min(unit.maxHp, unit.hp + overflow);
  }
  unit.status = "shielded";
  partner.status = "shielded";
  return true;
}

function knockBackWithCollision(target, source, steps) {
  if (!state.combatGrid) return { moved: 0, collision: null, wall: false };
  let moved = 0;
  for (let step = 0; step < steps; step += 1) {
    const from = unitSlot(target);
    const sourceSlot = unitSlot(source);
    if (!from || !sourceSlot) break;
    const directionX = from.x - sourceSlot.x;
    const directionY = from.y - sourceSlot.y;
    const currentDistance = hexDistanceSlots(from, sourceSlot);
    const destination = hexNeighborSteps(from.x, from.y)
      .map((delta) => ({ x: from.x + delta.x, y: from.y + delta.y, delta }))
      .filter((slot) => hexDistanceSlots(slot, sourceSlot) > currentDistance)
      .sort((a, b) =>
        (b.delta.x * directionX + b.delta.y * directionY)
        - (a.delta.x * directionX + a.delta.y * directionY)
      )[0];
    if (!destination) return { moved, collision: null, wall: true };
    const index = slotIndexFor(target.side, destination.x, destination.y, true);
    if (index < 0) return { moved, collision: null, wall: true };
    const occupant = state.combatGrid[index];
    if (occupant) return { moved, collision: occupant, wall: false };
    state.combatGrid[from.index] = null;
    state.combatGrid[index] = target;
    target.status = "knocked";
    moved += 1;
  }
  return { moved, collision: null, wall: false };
}

function applyOpeningShield(units, targetsKey, ratioKey, preferBackline) {
  const targetCount = Math.max(...units.map((unit) => unit[targetsKey] || 0), 0);
  const shieldRatio = Math.max(...units.map((unit) => unit[ratioKey] || 0), 0);
  if (!targetCount || !shieldRatio) return 0;
  const isTargetRow = (unit, slot) => {
    if (unit.side === "enemy") return preferBackline ? slot.y <= 1 : slot.y >= Math.max(0, enemyRows() - 2);
    return preferBackline ? slot.y >= totalRows() - 2 : slot.y < allyStartRow() + 2;
  };
  const targets = living(units)
    .map((unit) => ({ unit, slot: unitSlot(unit) }))
    .filter(({ unit, slot }) => slot && isTargetRow(unit, slot))
    .sort((a, b) => {
      const rowDelta = preferBackline ? b.slot.y - a.slot.y : a.slot.y - b.slot.y;
      return rowDelta || (a.unit.hp / a.unit.maxHp) - (b.unit.hp / b.unit.maxHp);
    })
    .slice(0, targetCount >= 99 ? undefined : targetCount);
  for (const { unit } of targets) {
    unit.shield = Math.max(unit.shield || 0, Math.round(unit.maxHp * shieldRatio));
    unit.status = "shielded";
  }
  return targets.length;
}

function pullBacklineEnemies(allies, enemies) {
  const targetCount = Math.max(...allies.map((unit) => unit.pullBacklineTargets || 0), 0);
  if (!targetCount || !state.combatGrid) return { units: [] };
  const actingSide = living(allies)[0]?.side || "ally";
  const diverTargetIds = new Set(living(allies).map((unit) => unit.openingDiverTargetId).filter(Boolean));
  const candidates = living(enemies)
    .map((unit) => ({ unit, slot: unitSlot(unit) }))
    .filter(({ slot }) => slot && (actingSide === "ally" ? slot.y <= 1 : slot.y >= totalRows() - 2))
    .sort((a, b) => (actingSide === "ally" ? a.slot.y - b.slot.y : b.slot.y - a.slot.y) || a.unit.hp - b.unit.hp);
  const targets = [
    ...candidates.filter(({ unit }) => !diverTargetIds.has(unit.id)),
    ...candidates.filter(({ unit }) => diverTargetIds.has(unit.id)),
  ].slice(0, targetCount);
  const movedUnits = [];
  for (const { unit } of targets) {
    const from = unitSlot(unit);
    if (!from) continue;
    const destinations = [];
    const startRow = actingSide === "ally" ? allyStartRow() : 0;
    const endRow = actingSide === "ally" ? totalRows() : enemyRows();
    for (let y = startRow; y < endRow; y++) {
      for (let x = 0; x < balance.battle.columns; x++) {
        const index = slotIndexFor(actingSide, x, y, true);
        if (index < 0 || state.combatGrid[index]) continue;
        const slot = { x, y, index };
        const distances = living(allies).map((ally) => ({
          ally,
          distance: hexDistanceSlots(slot, unitSlot(ally)),
        }));
        destinations.push({
          ...slot,
          adjacentAllies: distances.filter(({ distance }) => distance === 1).length,
          readyAttackers: distances.filter(({ ally, distance }) => distance <= unitAttackRange(ally)).length,
          totalDistance: distances.reduce((sum, { distance }) => sum + distance, 0),
        });
      }
    }
    const destination = destinations.sort((a, b) =>
      b.adjacentAllies - a.adjacentAllies
      || b.readyAttackers - a.readyAttackers
      || a.totalDistance - b.totalDistance
      || (actingSide === "ally" ? b.y - a.y : a.y - b.y)
      || Math.abs(a.x - 3.5) - Math.abs(b.x - 3.5)
    )[0];
    if (!destination) continue;
    state.combatGrid[from.index] = null;
    state.combatGrid[destination.index] = unit;
    unit.status = "tactical-pulled";
    unit.tacticalTarget = true;
    movedUnits.push(unit);
  }
  return { units: movedUnits };
}

function applyOpeningTeamUtilities(allies, enemies) {
  const backlineShielded = applyOpeningShield(allies, "backlineShieldTargets", "backlineShieldRatio", true);
  const frontlineShielded = applyOpeningShield(allies, "frontlineShieldTargets", "frontlineShieldRatio", false);
  const pullResult = pullBacklineEnemies(allies, enemies);
  const focusTarget = pullResult.units[0] || null;
  return {
    backlineShielded,
    frontlineShielded,
    pulledUnits: pullResult.units.length,
    focusTarget,
  };
}

function prepareCombatUnit(unit, side, counts = {}, playerState = null, playerUnits = []) {
  unit.side = side;
  const controlledState = playerState || (side === "ally" ? state : null);
  const stats = controlledState ? applySynergy(unit, counts, controlledState) : {
    hp: unit.maxHp,
    atk: unit.atk,
    speed: unit.speed,
    skillAmp: unit.skillAmp,
    defense: unit.defense,
    heal: 1,
    healTargets: unit.healTargets ?? (unit.role === "지원" ? 2 : 1),
    critChance: unit.critChance ?? 0,
    critDamage: unit.critDamage ?? 1.5,
    skillCritChance: unit.skillCritChance ?? 0,
    skillCritDamage: unit.skillCritDamage ?? 1.5,
    openingCritMultiplier: unit.openingCritMultiplier ?? 1,
    lifeSteal: unit.lifeSteal ?? 0,
    damageReduction: unit.damageReduction ?? 0,
    manaGain: unit.manaGain ?? 1,
    skillTargets: unit.skillTargets ?? (unit.role === "술법" ? 3 : 1),
    rangeBonus: unit.rangeBonus ?? 0,
    maxMana: unit.maxMana ?? 100,
    maxManaReduction: unit.maxManaReduction ?? 0,
    extraAttackEvery: unit.extraAttackEvery ?? 0,
    extraAttackDamageRatio: unit.extraAttackDamageRatio ?? 1,
    basicAttackExtraTargets: unit.basicAttackExtraTargets ?? 0,
    healReductionOnHit: unit.healReductionOnHit ?? 0,
    healReductionTicks: unit.healReductionTicks ?? 0,
    backlineShieldTargets: unit.backlineShieldTargets ?? 0,
    backlineShieldRatio: unit.backlineShieldRatio ?? 0,
    frontlineShieldTargets: unit.frontlineShieldTargets ?? 0,
    frontlineShieldRatio: unit.frontlineShieldRatio ?? 0,
    pullBacklineTargets: unit.pullBacklineTargets ?? 0,
    openingMana: unit.openingMana ?? 0,
    manaOnHitBonus: unit.manaOnHitBonus ?? 0,
    supportAidHpRatio: unit.supportAidHpRatio ?? 0,
    supportAidDefense: unit.supportAidDefense ?? 0,
    supportAidDamageReduction: unit.supportAidDamageReduction ?? 0,
    duelSameTargetDamageAdd: unit.duelSameTargetDamageAdd ?? 0,
    duelSameTargetLifeStealAdd: unit.duelSameTargetLifeStealAdd ?? 0,
    duelSameTargetMaxStacks: unit.duelSameTargetMaxStacks ?? 0,
    huntMarkTargets: unit.huntMarkTargets ?? 0,
    huntMarkedDamageAdd: unit.huntMarkedDamageAdd ?? 0,
    huntFocusMarked: unit.huntFocusMarked ?? 0,
    huntMarkedDefenseApplyRatio: unit.huntMarkedDefenseApplyRatio ?? 1,
    huntTransferStunMs: unit.huntTransferStunMs ?? 0,
    precisionCritRequired: unit.precisionCritRequired ?? 0,
    precisionStunMs: unit.precisionStunMs ?? 0,
    precisionStunCooldownMs: unit.precisionStunCooldownMs ?? 0,
    spellCastShieldRatio: unit.spellCastShieldRatio ?? 0,
    spellCastShieldDurationMs: unit.spellCastShieldDurationMs ?? 0,
    guardianStrikeEvery: unit.guardianStrikeEvery ?? 0,
    guardianStrikeHpRatio: unit.guardianStrikeHpRatio ?? 0,
    assassinOpeningDamageReduction: unit.assassinOpeningDamageReduction ?? 0,
    assassinOpeningProtectionMs: unit.assassinOpeningProtectionMs ?? 0,
    assassinRearmCritMultiplier: unit.assassinRearmCritMultiplier ?? 0,
    assassinRearmCooldownMs: unit.assassinRearmCooldownMs ?? 0,
  };
  unit.traitMechanics = traitMechanicsFor(unit, counts, controlledState);
  const slot = unitSlot(unit);
  if (slot && mechanicValue(unit, "frontHpMultiply", 1) > 1) {
    const front = side === "ally" ? slot.y <= allyStartRow() + 1 : slot.y >= enemyRows() - 2;
    unit.traitOrbitMode = front ? "front" : "back";
    const formationEffect = Number(unit.traitMechanics?.orbitEffectMultiply) || 1;
    if (front) {
      const hpMultiplier = mechanicValue(unit, "frontHpMultiply", 1);
      const defenseMultiplier = mechanicValue(unit, "frontDefenseMultiply", 1);
      stats.hp *= 1 + (hpMultiplier - 1) * formationEffect;
      stats.defense *= 1 + (defenseMultiplier - 1) * formationEffect;
    } else {
      const powerMultiplier = mechanicValue(unit, "backPowerMultiply", 1);
      stats.atk *= 1 + (powerMultiplier - 1) * formationEffect;
      stats.skillAmp *= 1 + (powerMultiplier - 1) * formationEffect;
    }
  } else if (slot && mechanicValue(unit, "backSplashRatio") > 0) {
    unit.traitOrbitMode = side === "ally"
      ? (slot.y >= allyStartRow() + 2 ? "back" : "front")
      : (slot.y < enemyRows() - 2 ? "back" : "front");
  }
  if (controlledState) {
    const boosts = controlledState.temporaryBoosts || {};
    stats.hp *= 1 + (boosts.hp || 0);
    stats.atk *= 1 + (boosts.atk || 0);
    stats.skillAmp *= 1 + (boosts.skillAmp || 0);
    applyAugmentStatsToUnit(controlledState, unit, stats, {
      playerControlled: true,
      slotOf: unitSlot,
      allyStartRow: side === "ally" ? allyStartRow() : 0,
      traitCounts: counts,
      traitRules,
      adjacentAllyCount: (target, range = 1) => (playerUnits.length ? playerUnits : boardUnits())
        .filter((candidate) => candidate && candidate !== target)
        .filter((candidate) => {
          candidate.side ||= "ally";
          return distanceBetween(target, candidate) <= range;
        }).length,
    });
  }
  unit.mana = 0;
  unit.maxHp = Math.round(stats.hp);
  unit.hp = unit.maxHp;
  unit.atk = Math.round(stats.atk);
  unit.speed = stats.speed;
  unit.skillAmp = Math.round(stats.skillAmp);
  unit.defense = Math.round(stats.defense);
  unit.healPower = stats.heal;
  unit.healTargets = Math.max(1, Math.round(stats.healTargets ?? 1));
  unit.critChance = Math.max(0, Math.min(1, stats.critChance ?? 0));
  unit.critDamage = Math.max(1, stats.critDamage ?? 1.5);
  unit.skillCritChance = Math.max(0, Math.min(1, stats.skillCritChance ?? 0));
  unit.skillCritDamage = Math.max(1, stats.skillCritDamage ?? 1.5);
  unit.openingCritMultiplier = Math.max(1, stats.openingCritMultiplier ?? 1);
  unit.lifeSteal = Math.max(0, stats.lifeSteal ?? 0);
  unit.damageReduction = Math.max(0, Math.min(0.8, stats.damageReduction ?? 0));
  unit.manaGain = Math.max(0.1, stats.manaGain ?? 1);
  unit.skillTargets = Math.max(1, Math.round(stats.skillTargets ?? 1));
  unit.rangeBonus = Math.max(0, Math.round(stats.rangeBonus ?? 0));
  unit.maxMana = Math.max(40, Math.round(stats.maxMana ?? 100));
  unit.maxManaReduction = Math.max(0, Math.round(stats.maxManaReduction ?? 0));
  unit.extraAttackEvery = Math.max(0, Math.round(stats.extraAttackEvery ?? 0));
  unit.extraAttackDamageRatio = Math.max(0.1, stats.extraAttackDamageRatio ?? 1);
  unit.basicAttackExtraTargets = Math.max(0, Math.round(stats.basicAttackExtraTargets ?? 0));
  unit.healReductionOnHit = Math.max(0, Math.min(0.9, stats.healReductionOnHit ?? 0));
  unit.healReductionTicks = Math.max(0, Math.round(stats.healReductionTicks ?? 0));
  unit.backlineShieldTargets = Math.max(0, Math.round(stats.backlineShieldTargets ?? 0));
  unit.backlineShieldRatio = Math.max(0, stats.backlineShieldRatio ?? 0);
  unit.frontlineShieldTargets = Math.max(0, Math.round(stats.frontlineShieldTargets ?? 0));
  unit.frontlineShieldRatio = Math.max(0, stats.frontlineShieldRatio ?? 0);
  unit.pullBacklineTargets = Math.max(0, Math.round(stats.pullBacklineTargets ?? 0));
  unit.openingMana = Math.max(0, Math.round(stats.openingMana ?? 0));
  unit.manaOnHitBonus = Math.max(0, stats.manaOnHitBonus ?? 0);
  unit.supportAidHpRatio = Math.max(0, stats.supportAidHpRatio ?? 0);
  unit.supportAidDefense = Math.max(0, Math.round(stats.supportAidDefense ?? 0));
  unit.supportAidDamageReduction = Math.max(0, Math.min(0.5, stats.supportAidDamageReduction ?? 0));
  unit.duelSameTargetDamageAdd = Math.max(0, stats.duelSameTargetDamageAdd ?? 0);
  unit.duelSameTargetLifeStealAdd = Math.max(0, stats.duelSameTargetLifeStealAdd ?? 0);
  unit.duelSameTargetMaxStacks = Math.max(0, Math.round(stats.duelSameTargetMaxStacks ?? 0));
  unit.huntMarkTargets = Math.max(0, Math.round(stats.huntMarkTargets ?? 0));
  unit.huntMarkedDamageAdd = Math.max(0, stats.huntMarkedDamageAdd ?? 0);
  unit.huntFocusMarked = Math.max(0, Math.round(stats.huntFocusMarked ?? 0));
  unit.huntMarkedDefenseApplyRatio = Math.max(0, Math.min(1, stats.huntMarkedDefenseApplyRatio ?? 1));
  unit.huntTransferStunMs = Math.max(0, Math.round(stats.huntTransferStunMs ?? 0));
  unit.precisionCritRequired = Math.max(0, Math.round(stats.precisionCritRequired ?? 0));
  unit.precisionStunMs = Math.max(0, Math.round(stats.precisionStunMs ?? 0));
  unit.precisionStunCooldownMs = Math.max(0, Math.round(stats.precisionStunCooldownMs ?? 0));
  unit.spellCastShieldRatio = Math.max(0, stats.spellCastShieldRatio ?? 0);
  unit.spellCastShieldDurationMs = Math.max(0, Math.round(stats.spellCastShieldDurationMs ?? 0));
  unit.guardianStrikeEvery = Math.max(0, Math.round(stats.guardianStrikeEvery ?? 0));
  unit.guardianStrikeHpRatio = Math.max(0, stats.guardianStrikeHpRatio ?? 0);
  unit.assassinOpeningDamageReduction = Math.max(0, Math.min(0.8, stats.assassinOpeningDamageReduction ?? 0));
  unit.assassinOpeningProtectionMs = Math.max(0, Math.round(stats.assassinOpeningProtectionMs ?? 0));
  unit.assassinRearmCritMultiplier = Math.max(0, stats.assassinRearmCritMultiplier ?? 0);
  unit.assassinRearmCooldownMs = Math.max(0, Math.round(stats.assassinRearmCooldownMs ?? 0));
  unit.supportAidBuff = null;
  unit.range = unitAttackRange(unit);
  unit.status = "";
  unit.stunRemainingMs = 0;
  unit.stunDurationMs = 0;
  unit.actionLockRemainingMs = 0;
  unit.actionLockDurationMs = 0;
  unit.manaLockRemainingMs = 0;
  unit.manaLockDurationMs = 0;
  unit.rootRemainingMs = 0;
  unit.rootDurationMs = 0;
  unit.peaceRemainingMs = 0;
  unit.peaceDurationMs = 0;
  unit.lifeShareRemainingMs = 0;
  unit.lifeShareDurationMs = 0;
  unit.lifeSharePairId = null;
  unit.lifeSharePartnerId = null;
  unit.shawlCurtainRemainingMs = 0;
  unit.shawlCurtainDurationMs = 0;
  unit.shieldDefenseRemainingMs = 0;
  unit.shieldDefenseDurationMs = 0;
  unit.shield = 0;
  unit.leniShield = 0;
  unit.witchShield = 0;
  unit.witchShieldRemainingMs = 0;
  unit.witchShieldDurationMs = 0;
  unit.healReduction = 0;
  unit.healReductionRemainingMs = 0;
  unit.healReductionDurationMs = 0;
  unit.basicAttackCount = 0;
  delete unit.luciaCrystalTargets;
  unit.seresShield = 0;
  unit.seresShieldRemainingMs = 0;
  unit.seresShieldDurationMs = 0;
  unit.samjaeMarks = 0;
  unit.flameAttacks = 0;
  unit.mealTimeCasts = 0;
  unit.bihyungEnhancedAttacks = 0;
  unit.duelSameTargetId = null;
  unit.duelSameTargetStacks = 0;
  unit.fenrirLastStandUsed = false;
  unit.fenrirLastStandActive = false;
  unit.fenrirLastStandRemainingMs = 0;
  unit.fenrirLastStandDurationMs = 0;
  unit.fenrirLastStandSpeedDelta = 0;
  unit.garnetIronMaiden = null;
  unit.semtexGrenade = null;
  unit.biancaReignUsed = false;
  unit.immuneRemainingMs = unit.immuneRemainingMs || 0;
  unit.immuneDurationMs = unit.immuneRemainingMs || 0;
  unit.actionCooldownMs = 0;
  unit.focusTargetId = null;
  unit.forcedFocusTargetId = null;
  unit.tacticalTarget = false;
  unit.lenoxPulledTarget = false;
  unit.huntMarked = false;
  unit.huntMarkRank = 0;
  unit.hasPickedOpeningTarget = false;
  unit.hasUsedOpeningCrit = false;
  unit.assassinRearmReady = false;
  unit.traitHeat = 0;
  unit.traitEchoReady = false;
  unit.traitAmbushTargets = new Set();
  unit.traitAmbushDodgeCharges = Math.max(0, Math.round(mechanicValue(unit, "ambushDodgeCharges")));
  unit.traitAmbushFocusTargetId = null;
  unit.traitAmbushFocusStacks = 0;
  unit.traitAmbushFocusReadyAt = 0;
  unit.traitFinaleReady = false;
  unit.traitFinaleUsed = false;
  unit.traitFinaleAttackCharges = 0;
  unit.traitComebackUsed = false;
  unit.traitStationaryAttacks = 0;
  unit.traitMarksmanReady = false;
  unit.traitLastTargetId = null;
  unit.traitCounterReady = false;
  unit.traitVanguardConsumed = false;
  delete unit.traitOverloadBuff;
  delete unit.traitChainBuff;
  delete unit.traitMobilityBuff;
  delete unit.traitComebackBuff;
  unit.traitOverloadSkillDamageAdd = 0;
  unit.traitVanguardShield = 0;
  unit.traitVanguardShieldRemainingMs = 0;
  unit.traitSanctuaryShield = 0;
  unit.traitSanctuarySources = new Set();
  unit.traitSanctuaryShieldBySource = new Map();
  unit.traitSanctuaryTargetId = null;
  unit.traitSanctuaryRefreshAt = 0;
  unit.traitBondPartnerId = null;
  unit.traitBondBroken = false;
  unit.traitBondAtkDelta = 0;
  unit.traitBondAmpDelta = 0;
  unit.traitLockdownDamageTakenAdd = 0;
  unit.traitLockdownRemainingMs = 0;
  unit.assassinRearmReadyAt = 0;
  unit.assassinOpeningProtectionRemainingMs = unit.assassinOpeningProtectionMs;
  unit.precisionStunReadyAt = 0;
  unit.openingDiverTargetId = null;
  unit.mana = Math.min(unitMaxMana(unit), unit.openingMana || 0);
  return unit;
}

function pickTarget(attacker, enemies) {
  const alive = living(enemies);
  if (!alive.length) return null;

  if (attacker.forcedFocusTargetId) {
    const forced = alive.find((unit) => unit.id === attacker.forcedFocusTargetId);
    if (forced) {
      attacker.focusTargetId = forced.id;
      attacker.hasPickedOpeningTarget = true;
      return forced;
    }
    attacker.forcedFocusTargetId = null;
    attacker.focusTargetId = null;
  }

  if (mechanicValue(attacker, "lowHpDamageAdd") > 0) {
    const threshold = Number(attacker.traitMechanics?.lowHpThresholdSet) || 0.35;
    const weakened = alive.filter((unit) => unit.hp / unit.maxHp <= threshold);
    if (weakened.length) {
      const reachable = weakened.filter((unit) => distanceBetween(attacker, unit) <= unitAttackRange(attacker));
      const candidates = reachable.length ? reachable : weakened;
      const target = candidates.slice().sort((a, b) => a.hp / a.maxHp - b.hp / b.maxHp || compareByDistanceThenHp(attacker, a, b))[0];
      attacker.focusTargetId = target.id;
      attacker.hasPickedOpeningTarget = true;
      return target;
    }
  }

  if (attacker.huntFocusMarked) {
    const marked = alive.filter((unit) => unit.huntMarked);
    const reachableMarked = marked.filter((unit) => distanceBetween(attacker, unit) <= unitAttackRange(attacker));
    const candidates = reachableMarked.length ? reachableMarked : marked;
    if (candidates.length) {
      const target = candidates.slice().sort((a, b) => compareByDistanceThenHp(attacker, a, b))[0];
      attacker.focusTargetId = target.id;
      attacker.hasPickedOpeningTarget = true;
      return target;
    }
  }

  if (isBacklineDiver(attacker)) {
    const rows = enemyBacklineRows(attacker);
    const reachable = alive.filter((unit) => distanceBetween(attacker, unit) <= unitAttackRange(attacker));
    const reachableBackline = reachable.filter((unit) => {
      const slot = unitSlot(unit);
      return slot && rows.includes(slot.y);
    });
    const candidates = reachableBackline.length ? reachableBackline : reachable;
    if (candidates.length) {
      const target = candidates.slice().sort((a, b) => compareByDistanceThenHp(attacker, a, b))[0];
      attacker.focusTargetId = target.id;
      attacker.hasPickedOpeningTarget = true;
      return target;
    }

    const backline = alive.filter((unit) => {
      const slot = unitSlot(unit);
      return slot && rows.includes(slot.y);
    });
    const target = (backline.length ? backline : alive)
      .slice()
      .sort((a, b) => {
        const slotA = unitSlot(a);
        const slotB = unitSlot(b);
        const rowA = slotA ? rows.indexOf(slotA.y) : 99;
        const rowB = slotB ? rows.indexOf(slotB.y) : 99;
        if (rowA !== rowB) return rowA - rowB;
        return compareByDistanceThenHp(attacker, a, b);
      })[0];
    attacker.focusTargetId = target.id;
    attacker.hasPickedOpeningTarget = true;
    return target;
  }

  const reachable = alive.filter((unit) => distanceBetween(attacker, unit) <= unitAttackRange(attacker));
  if (reachable.length) {
    const target = reachable.slice().sort((a, b) => compareByDistanceThenHp(attacker, a, b))[0];
    attacker.focusTargetId = target.id;
    attacker.hasPickedOpeningTarget = true;
    return target;
  }

  if (attacker.focusTargetId) {
    const focused = alive.find((unit) => unit.id === attacker.focusTargetId);
    if (focused) return focused;
  }

  const target = attacker.hasPickedOpeningTarget ? nearestTarget(attacker, enemies) : pickOpeningTarget(attacker, alive);
  if (target) {
    attacker.focusTargetId = target.id;
    attacker.hasPickedOpeningTarget = true;
  }
  return target;
}

function dealDamage(source, target, amount, options = {}) {
  if (target?.fenrirLastStandActive && target.fenrirLastStandRemainingMs > 0) {
    target.status = "immune";
    return 0;
  }
  if (source && target && source.side !== target.side && !options.fixed && target.traitAmbushDodgeCharges > 0) {
    target.traitAmbushDodgeCharges -= 1;
    target.status = "immune";
    recordTraitTrigger("암습", "dodge", { unit: target.name, source: source.name, remaining: target.traitAmbushDodgeCharges });
    return 0;
  }
  const targetWasAlive = (target?.hp || 0) > 0;
  let adjustedAmount = amount;
  if (source && target && source.side !== target.side) {
    if (options.skill && !options.traitExtra) {
      adjustedAmount *= 1 + mechanicValue(source, "spellDamageAdd");
    }
    const ambushBonus = mechanicValue(source, "ambushFirstHitDamageAdd");
    if (ambushBonus > 0 && !options.fixed) {
      source.traitAmbushTargets ||= new Set();
      if (!source.traitAmbushTargets.has(target.id)) {
        source.traitAmbushTargets.add(target.id);
        adjustedAmount *= 1 + ambushBonus;
        recordTraitTrigger("암습", "first-hit", { source: source.name, target: target.name });
      }
    }
    const focusPerStack = mechanicValue(source, "ambushFocusDamageAddPerStack");
    if (focusPerStack > 0 && !options.fixed) {
      if (source.traitAmbushFocusTargetId !== target.id) {
        source.traitAmbushFocusTargetId = target.id;
        source.traitAmbushFocusStacks = 0;
        source.traitAmbushFocusReadyAt = 0;
      }
      if (combatElapsedMs >= (source.traitAmbushFocusReadyAt || 0)) {
        const maxStacks = Math.max(1, Math.round(mechanicValue(source, "ambushFocusMaxStacks", 5)));
        source.traitAmbushFocusStacks = Math.min(maxStacks, (source.traitAmbushFocusStacks || 0) + 1);
        source.traitAmbushFocusReadyAt = combatElapsedMs + Math.max(100, mechanicValue(source, "ambushFocusStackIntervalMs", 400));
        recordTraitTrigger("암습", "focus", { source: source.name, target: target.name, stacks: source.traitAmbushFocusStacks });
      }
      adjustedAmount *= 1 + (source.traitAmbushFocusStacks || 0) * focusPerStack;
    }
    const lowHpThreshold = Number(source.traitMechanics?.lowHpThresholdSet) || 0.35;
    if (mechanicValue(source, "lowHpDamageAdd") > 0 && target.hp / target.maxHp <= lowHpThreshold) {
      adjustedAmount *= 1 + mechanicValue(source, "lowHpDamageAdd");
      recordTraitTrigger("암습", "low-hp-damage", { source: source.name, target: target.name });
    }
    if (options.skill && source.traitOverloadBuff) adjustedAmount *= 1 + (source.traitOverloadSkillDamageAdd || 0);
    adjustedAmount *= 1 + (target.traitLockdownDamageTakenAdd || 0);
  }
  if (source?.side === "ally" && target) {
    for (const effect of selectedAugmentEffects("damageAgainstHighestDefense")) {
      const foes = (state.combatGrid || []).filter((unit) => unit && unit.side !== source.side && unit.hp > 0);
      const highestDefense = Math.max(0, ...foes.map((unit) => unit.defense || 0));
      if ((target.defense || 0) >= highestDefense) adjustedAmount *= Number(effect.damageMultiply) || 1;
    }
    const sameTargetStacks = source.augmentSameTargetStacks?.[target.id] || 0;
    const sameTargetBonus = selectedAugmentEffects("sameTargetVulnerability")
      .reduce((sum, effect) => sum + Math.min(Number(effect.stacks) || 0, sameTargetStacks) * (Number(effect.damageTakenAddPerStack) || 0), 0);
    adjustedAmount *= 1 + sameTargetBonus;
    for (const effect of selectedAugmentEffects("damageBelowHpThreshold")) {
      if (target.hp / target.maxHp <= (Number(effect.thresholdHpRatio) || 0)) {
        adjustedAmount *= Number(effect.damageMultiply) || 1;
      }
    }
    const curseBonus = (target.augmentCurseStacks || 0) * selectedAugmentEffects("skillCurseStack")
      .reduce((sum, effect) => sum + (Number(effect.damageTakenAdd) || 0), 0);
    adjustedAmount *= 1 + curseBonus + (target.augmentDamageTakenAdd || 0);
    const daniel = unitAugmentEffect(source, "danielMoonlightExecution");
    if (daniel && isBacklineUnit(target)) adjustedAmount *= Number(daniel.backlineDamageMultiply) || 1;
  }
  if (target?.huntMarked && source?.huntMarkedDamageAdd > 0 && source.side !== target.side) {
    adjustedAmount *= 1 + source.huntMarkedDamageAdd;
  }
  const damageFloor = Math.max(3, Math.round(adjustedAmount * 0.12));
  const shawlReduction = target.shawlCurtainRemainingMs > 0 && target.shield > 0 ? 0.18 : 0;
  const shieldDefenseReduction = target.shieldDefenseRemainingMs > 0 ? 0.6 : 0;
  const assassinOpeningReduction = target.assassinOpeningProtectionRemainingMs > 0
    ? target.assassinOpeningDamageReduction || 0
    : 0;
  const sanctuaryReduction = target.sanctuaryRemainingMs > 0 ? 0.2 : 0;
  const totalReduction = Math.max(0, Math.min(0.85, (target.damageReduction || 0) + shawlReduction + shieldDefenseReduction + assassinOpeningReduction + sanctuaryReduction));
  const effectiveDefense = target.defense * (target?.huntMarked && source?.huntMarkedDefenseApplyRatio < 1 && source.side !== target.side ? source.huntMarkedDefenseApplyRatio : 1);
  const reducedAmount = adjustedAmount * (1 - totalReduction);
  const damage = options.fixed
    ? Math.max(0, Math.round(adjustedAmount))
    : Math.max(damageFloor, Math.round(reducedAmount - effectiveDefense * 0.45));
  const wickelinePattern = bossPatterns.wickeline;
  if (target.pattern === "wickeline" && target.immuneRemainingMs > 0) {
    target.status = "immune";
    return 0;
  }
  if (target.pattern === "wickeline" && !target.immuneUsed && (target.hp - damage) / target.maxHp <= wickelinePattern.immuneHpRatio) {
    target.immuneUsed = true;
    target.immuneRemainingMs = durationFromTurns(wickelinePattern.immuneTicks);
    target.immuneDurationMs = target.immuneRemainingMs;
    target.status = "immune";
    return 0;
  }
  const absorbed = Math.min(target.shield || 0, damage);
  if (absorbed > 0) {
    target.shield = Math.max(0, (target.shield || 0) - absorbed);
    let trackedAbsorbed = absorbed;
    const witchAbsorbed = Math.min(target.witchShield || 0, trackedAbsorbed);
    target.witchShield = Math.max(0, (target.witchShield || 0) - witchAbsorbed);
    trackedAbsorbed -= witchAbsorbed;
    const sanctuaryAbsorbed = Math.min(target.traitSanctuaryShield || 0, trackedAbsorbed);
    target.traitSanctuaryShield = Math.max(0, (target.traitSanctuaryShield || 0) - sanctuaryAbsorbed);
    trackedAbsorbed -= sanctuaryAbsorbed;
    let sanctuarySourceAbsorbed = sanctuaryAbsorbed;
    for (const [sourceId, sourceShield] of target.traitSanctuaryShieldBySource || []) {
      if (sanctuarySourceAbsorbed <= 0) break;
      const sourceAbsorbed = Math.min(sourceShield, sanctuarySourceAbsorbed);
      target.traitSanctuaryShieldBySource.set(sourceId, Math.max(0, sourceShield - sourceAbsorbed));
      sanctuarySourceAbsorbed -= sourceAbsorbed;
    }
    for (const field of ["leniShield", "mirkaShield", "theodoreShield", "seresShield"]) {
      if (trackedAbsorbed <= 0) break;
      const fieldAbsorbed = Math.min(target[field] || 0, trackedAbsorbed);
      target[field] = Math.max(0, (target[field] || 0) - fieldAbsorbed);
      trackedAbsorbed -= fieldAbsorbed;
    }
  }
  const hpDamage = Math.max(0, damage - absorbed);
  target.hp = Math.max(0, target.hp - hpDamage);
  if (hpDamage > 0 && target.nickyGuardRemainingMs > 0) target.nickyCounterReady = 1;
  if (target.hp <= 0 && target.side === "ally" && !target.augmentTeamDeathGuardUsed) {
    const deathGuard = selectedAugmentEffects("teamDeathGuard")[0];
    if (deathGuard) {
      target.augmentTeamDeathGuardUsed = true;
      target.hp = 1;
      const shield = Math.max(1, Math.round(target.maxHp * (Number(deathGuard.shieldHpRatio) || 0)));
      target.shield = (target.shield || 0) + shield;
      target.status = "shielded";
      state.pendingHiddenEffects ||= [];
      state.pendingHiddenEffects.push(combatEffect(target, target, "shield", { amount: shield }));
    }
  }
  if (options.basicAttack && hpDamage > 0 && mechanicValue(target, "counterDefenseRatio") > 0 && (target.traitCounterReadyAt || 0) <= combatElapsedMs) {
    target.traitCounterReady = true;
    target.traitCounterReadyAt = combatElapsedMs + 1000;
  }
  if (target.hp > 0 && !target.traitComebackUsed && target.hp / target.maxHp <= 0.5 && mechanicValue(target, "comebackShieldRatio") > 0) {
    target.traitComebackUsed = true;
    grantTraitShield(target, target.maxHp * mechanicValue(target, "comebackShieldRatio") * (Number(target.traitMechanics?.comebackEffectMultiply) || 1), "traitComebackShield");
    const comebackEffectMultiply = Number(target.traitMechanics?.comebackEffectMultiply) || 1;
    const comebackSpeedAdd = mechanicValue(target, "comebackSpeedAdd") * comebackEffectMultiply;
    addTimedPower(
      target,
      "traitComebackBuff",
      mechanicValue(target, "comebackPowerAdd") * comebackEffectMultiply,
      4000,
      comebackSpeedAdd,
    );
    recordTraitTrigger("투혼", "comeback", { unit: target.name, speedAdd: comebackSpeedAdd });
  }
  if (hpDamage > 0 && source?.id && source.side !== target.side) {
    target.killContributors ||= new Set();
    target.killContributors.add(source.id);
  }
  if (hpDamage > 0 && target.lifeShareRemainingMs > 0) {
    redistributeLifeShare(target);
  }
  if (target.hp <= 0 && target.peaceRemainingMs > 0) {
    target.hp = 1;
    target.status = "immune";
  }
  if (target.hp > 0 && target.garnetIronMaiden?.remainingMs > 0) {
    const threshold = target.garnetIronMaiden.executeHpRatio ?? 0.22;
    if (target.hp / target.maxHp <= threshold) {
      const maiden = target.garnetIronMaiden;
      target.hp = 0;
      target.status = "dead";
      playSkillVisual?.({ type: "fate-absorb", fromId: maiden.casterId, targetIds: [target.id] });
      addLog(`${maiden.casterName} 아이언메이든: ${target.name} 처형.`);
    }
  }
  resolveExclusiveRescue(target);
  if (source?.healReductionOnHit > 0 && damage > 0 && target.hp > 0) {
    target.healReduction = Math.max(target.healReduction || 0, source.healReductionOnHit);
    const healReductionMs = durationFromTurns(source.healReductionTicks || 1);
    target.healReductionRemainingMs = Math.max(target.healReductionRemainingMs || 0, healReductionMs);
    target.healReductionDurationMs = Math.max(target.healReductionDurationMs || 0, healReductionMs);
  }
  const manaFromHit = Math.min(balance.battle.manaPerHit, Math.max(3, Math.round(damage * 0.32)));
  gainMana(target, manaFromHit * (1 + Math.max(0, target.manaOnHitBonus || 0)));
  target.status = target.hp > 0 ? "hit" : "dead";
  if (source?.side === "ally" && target.hp > 0 && !options.skipAugmentExecution) {
    const daniel = unitAugmentEffect(source, "danielMoonlightExecution");
    if (daniel && target.hp / target.maxHp <= (Number(daniel.executeThresholdHpRatio) || 0)) {
      const executeDamage = dealDamage(source, target, source.atk * (Number(daniel.executeDamageAtkRatio) || 0), { fixed: true, skipAugmentExecution: true });
      state.pendingHiddenEffects ||= [];
      if (executeDamage > 0) state.pendingHiddenEffects.push(combatEffect(source, target, "skill", { amount: executeDamage, fixed: true }));
    }
    for (const effect of selectedAugmentEffects("executeLowHpEnemy")) {
      const threshold = Number(effect.thresholdHpRatio) || 0;
      if (threshold > 0 && target.hp / target.maxHp <= threshold) {
        if (target.boss) {
          const executeDamage = dealDamage(source, target, target.maxHp * (Number(effect.bossDamageMaxHpRatio) || 0), { fixed: true, skipAugmentExecution: true });
          state.pendingHiddenEffects ||= [];
          if (executeDamage > 0) state.pendingHiddenEffects.push(combatEffect(source, target, "skill", { amount: executeDamage, fixed: true }));
        } else {
          target.hp = 0;
          target.status = "dead";
        }
      }
    }
  }
  const lowHpEffects = triggerLowHpAugments(target);
  if (lowHpEffects.length) {
    state.pendingHiddenEffects ||= [];
    state.pendingHiddenEffects.push(...lowHpEffects);
  }
  if (target.hp <= 0) {
    const fenrirEffect = triggerFenrirLastStand(target);
    if (fenrirEffect) {
      state.pendingHiddenEffects ||= [];
      state.pendingHiddenEffects.push(fenrirEffect);
      addLog(`${target.name} 최후의 저항: 체력 35%로 부활하고 0.8초 동안 피해 면역 / 공격속도 +15%.`);
      return damage;
    }
    const reviveEffect = triggerThreeStarRevive(target);
    if (reviveEffect) {
      state.pendingHiddenEffects ||= [];
      state.pendingHiddenEffects.push(reviveEffect);
    }
  }
  if (targetWasAlive && target.hp <= 0 && source && source.side !== target.side && mechanicValue(source, "killHealRatio") > 0) {
    const healed = applyHeal(source, source.maxHp * mechanicValue(source, "killHealRatio"));
    if (healed > 0) {
      state.pendingHiddenEffects ||= [];
      state.pendingHiddenEffects.push(combatEffect(source, source, "heal", { amount: healed }));
    recordTraitTrigger("암습", "kill-heal", { source: source.name, healed });
    }
  }
  if (targetWasAlive && target.hp <= 0 && source && source.side !== target.side) {
    const dodgeOnKill = Math.max(0, Math.round(mechanicValue(source, "ambushDodgeOnKill")));
    if (dodgeOnKill > 0) {
      source.traitAmbushDodgeCharges = Math.max(0, source.traitAmbushDodgeCharges || 0) + dodgeOnKill;
      recordTraitTrigger("암습", "dodge-refresh", {
        source: source.name,
        charges: source.traitAmbushDodgeCharges,
      });
    }
  }
  if (target.hp <= 0) {
    const units = state.combatGrid?.filter(Boolean) || [];
    const semtexResult = explodeSemtexGrenade(target, "death");
    if (semtexResult.effects.length) {
      addLog(semtexResult.message);
      state.pendingHiddenEffects ||= [];
      state.pendingHiddenEffects.push(...semtexResult.effects);
    }
    const rallies = triggerDefeatEffects(target, units);
    if (rallies.length) {
      const names = rallies.map(({ unit }) => unit.name).join(", ");
      addLog(`${rallies[0].rule.name} 발동: ${target.name}의 의지를 이어받아 ${names} 강화.`);
      state.pendingHiddenEffects ||= [];
      for (const { unit, heal } of rallies) {
        if (heal > 0) state.pendingHiddenEffects.push(combatEffect(unit, unit, "heal", { amount: heal }));
      }
    }
    const feastRallies = triggerFeastEffects(target, units);
    if (feastRallies.length) {
      const names = feastRallies.map(({ unit }) => unit.name).join(", ");
      addLog(`${feastRallies[0].rule.name} 발동: ${target.name}의 만찬을 이어받아 ${names} 회복.`);
      state.pendingHiddenEffects ||= [];
      for (const { unit, heal } of feastRallies) {
        if (heal > 0) state.pendingHiddenEffects.push(combatEffect(unit, unit, "heal", { amount: heal }));
      }
    }
    const killRallies = triggerKillEffects(source, units);
    if (killRallies.length) {
      const names = killRallies.map(({ unit }) => unit.name).join(", ");
      addLog(`${killRallies[0].rule.name} 발동: ${source.name}의 처치로 ${names} 체력·마나 회복.`);
      state.pendingHiddenEffects ||= [];
      for (const { unit, heal, fillMana } of killRallies) {
        if (fillMana) unit.mana = unitMaxMana(unit);
        if (heal > 0) state.pendingHiddenEffects.push(combatEffect(unit, unit, "heal", { amount: heal }));
      }
    }
    const contributors = [...(target.killContributors || [])]
      .map((id) => units.find((unit) => unit.id === id))
      .filter(Boolean);
    rearmAssassinsOnTakedown(source, contributors);
    const killUtilities = triggerKillUtilities(source, target, contributors);
    if (source?.side === "ally" && source.hp > 0) {
      for (const effect of selectedAugmentEffects("teamKillCombatStack")) {
        const allies = living(units).filter((unit) => unit.side === source.side);
        const maxStacks = Number(effect.stacks) || 0;
        for (const ally of allies) {
          ally.augmentKillCombatStacks = Math.min(maxStacks, (ally.augmentKillCombatStacks || 0) + 1);
          ally.atk *= 1 + (Number(effect.atkMultiplyAdd) || 0);
          ally.skillAmp *= 1 + (Number(effect.skillAmpMultiplyAdd) || 0);
        }
      }
      if (hasUnitAugment(source, "lukeCleaningService")) {
        source.lukeCleaningBoost = true;
        target.augmentDamageTakenAdd = Math.max(target.augmentDamageTakenAdd || 0, Number(unitAugmentEffect(source, "lukeCleaningService")?.markedDamageTakenAdd) || 0);
      }
      const iremEffect = unitAugmentEffect(source, "iremCatfishMayhem");
      if (iremEffect) {
        const multiply = target.lenoxPulledTarget
          ? Number(iremEffect.lenoxPulledBonusMultiply ?? iremEffect.tacticalTargetBonusMultiply) || 1
          : 1;
        source.atk += (Number(iremEffect.killAtkAdd) || 0) * multiply;
        source.skillAmp += (Number(iremEffect.killSkillAmpAdd) || 0) * multiply;
        addLog(`${source.name} 증강 성장: 공격 +${(Number(iremEffect.killAtkAdd) || 0) * multiply} / 스증 +${(Number(iremEffect.killSkillAmpAdd) || 0) * multiply}.`);
      }
    }
    if (target.side === "ally") {
      for (const effect of selectedAugmentEffects("deadAllyAttackShare")) {
        const share = (target.atk || 0) * (Number(effect.atkShareRatio) || 0);
        for (const ally of living(units).filter((unit) => unit.side === target.side && unit !== target)) ally.atk += share;
      }
      for (const effect of selectedAugmentEffects("inheritFirstDeadThreeStar")) {
        if (state.augmentInheritedThreeStar || target.tier < 3) continue;
        state.augmentInheritedThreeStar = true;
        for (const ally of living(units).filter((unit) => unit.side === target.side && unit !== target)) {
          ally.atk += target.atk * (Number(effect.inheritAtkRatio) || 0);
          ally.skillAmp += target.skillAmp * (Number(effect.inheritSkillAmpRatio) || 0);
          ally.maxHp += Math.round(target.maxHp * (Number(effect.inheritHpRatio) || 0));
          ally.hp += Math.round(target.maxHp * (Number(effect.inheritHpRatio) || 0));
        }
      }
    }
    if (target.augmentLenoxSuppressSeconds > 0) {
      const nearby = living(units).filter((unit) => unit.side === target.side && unit !== target && distanceBetween(target, unit) <= 1);
      for (const unit of nearby) applyStunMs(unit, target.augmentLenoxSuppressSeconds * 1000);
    }
    removeDeadUnits([target]);
    const newHuntMarks = refreshHuntMarksAfterDeath(target);
    if (newHuntMarks.length) addLog(`추적 표식 전이: ${newHuntMarks.map((unit) => unit.name).join(", ")}.`);
    if (source?.skillId === "jackie_assault" && source.hp > 0 && !options.skipKillFollowup) {
      const nextTarget = blinkNextToTarget(source, units.filter((unit) => unit.side !== source.side && unit.hp > 0));
      if (nextTarget) {
        const followDamage = dealSkillDamage(source, nextTarget, source.atk * 0.65 + source.skillAmp * 0.85 + 6, { skipKillFollowup: true });
        state.pendingHiddenEffects ||= [];
        state.pendingHiddenEffects.push(combatEffect(source, nextTarget, "skill", { amount: followDamage }));
        addLog(`${source.name} 습격: ${nextTarget.name} 옆으로 도약해 ${followDamage} 피해.`);
      }
    }
    for (const utility of killUtilities) {
      if (utility.type === "killBlink") {
        const nextTarget = blinkNextToTarget(source, units.filter((unit) => unit.side !== source.side));
        if (nextTarget) addLog(`${utility.rule.name} 발동: ${source.name}이 ${nextTarget.name}의 옆으로 이동.`);
      }
      if (utility.type === "lenoxPullGrowth") {
        addLog(`${utility.rule.name} 발동: ${utility.unit.name} 공격 +${utility.atk} / 스증 +${utility.skillAmp} / 체력 +${utility.maxHp}.`);
      }
      if (utility.type === "killGrowth") {
        addLog(`${utility.rule.name} 발동: ${utility.unit.name} 공격력 영구 +${utility.atk}.`);
      }
    }
  }
  return damage;
}

function weaponEffectKind(unit, type = "attack") {
  if (type === "heal" || type === "shield") return type;
  if (type === "skill" && ["술법", "지원"].includes(unit.role)) return "magic";
  if (["권총", "돌격소총", "저격총"].includes(unit.weapon)) return "bullet";
  if (["활", "석궁"].includes(unit.weapon)) return "arrow";
  if (["투척", "암기", "아르카나"].includes(unit.weapon)) return "magic";
  if (type === "attack" && ["사격", "술법", "지원"].includes(unit.role)) return unit.weapon === "창" ? "arrow" : "magic";
  return "slash";
}

function combatEffect(from, to, type = "attack", value = null) {
  const skillCritical = type === "skill" && value?.amount > 0
    ? Boolean(from._skillCriticalQueue?.shift())
    : false;
  if (skillCritical && value?.amount > 0) {
    value = { ...value, critical: true };
  }
  if (type === "heal" || type === "shield") applySupportAidBuff(from, to);
  recordCombatMetric(from, to, type, value);
  return { from: from.id, to: to.id, type, weapon: from.weapon, kind: weaponEffectKind(from, type), value };
}

function ensureCombatMetric(unit) {
  if (!state.combatMetricsActive || !unit || unit.side !== "ally" || unit.trainingDummy) return null;
  state.currentCombatMetrics ||= {};
  if (!state.currentCombatMetrics[unit.id]) {
    state.currentCombatMetrics[unit.id] = {
      id: unit.id,
      name: unit.name,
      art: unit.art,
      color: unit.color,
      cost: unit.cost,
      tier: unit.tier || 1,
      damageDone: 0,
      damageTaken: 0,
      healingDone: 0,
    };
  }
  return state.currentCombatMetrics[unit.id];
}

function recordCombatMetric(from, to, type, value) {
  const amount = Math.max(0, Math.round(value?.amount || 0));
  if (!amount) return;
  if (type === "heal") {
    const metric = ensureCombatMetric(from);
    if (metric) metric.healingDone += amount;
    return;
  }
  if (type === "shield") return;
  const attackerMetric = ensureCombatMetric(from);
  const targetMetric = ensureCombatMetric(to);
  if (attackerMetric) attackerMetric.damageDone += amount;
  if (targetMetric) targetMetric.damageTaken += amount;
}

function applySupportAidBuff(source, target) {
  if (!source || !target || source.side !== target.side || source.role !== SUPPORT_ROLE || target.hp <= 0) return;
  const next = {
    hpBonus: Math.max(0, Math.round((target.combatBase?.maxHp || target.maxHp) * (source.supportAidHpRatio || 0))),
    defenseBonus: Math.max(0, Math.round(source.supportAidDefense || 0)),
    damageReductionBonus: Math.max(0, Math.min(0.5, source.supportAidDamageReduction || 0)),
  };
  if (!next.hpBonus && !next.defenseBonus && !next.damageReductionBonus) return;
  const current = target.supportAidBuff || { hpBonus: 0, defenseBonus: 0, damageReductionBonus: 0 };
  const hpDelta = Math.max(0, next.hpBonus - current.hpBonus);
  const defenseDelta = Math.max(0, next.defenseBonus - current.defenseBonus);
  const reductionDelta = Math.max(0, next.damageReductionBonus - current.damageReductionBonus);
  if (!hpDelta && !defenseDelta && !reductionDelta) return;
  target.maxHp += hpDelta;
  target.hp = Math.min(target.maxHp, target.hp + hpDelta);
  target.defense += defenseDelta;
  target.damageReduction = Math.max(0, Math.min(0.8, (target.damageReduction || 0) + reductionDelta));
  target.supportAidBuff = {
    hpBonus: Math.max(current.hpBonus, next.hpBonus),
    defenseBonus: Math.max(current.defenseBonus, next.defenseBonus),
    damageReductionBonus: Math.max(current.damageReductionBonus, next.damageReductionBonus),
  };
}

function beginCombatMetrics(units) {
  state.currentCombatMetrics = {};
  state.combatMetricsActive = true;
  units.filter(Boolean).forEach(ensureCombatMetric);
}

function finishCombatMetrics() {
  state.lastCombatMetrics = Object.values(state.currentCombatMetrics || {});
  state.currentCombatMetrics = {};
  state.combatMetricsActive = false;
}

function applyLifeSteal(attacker, damage, bonusLifeSteal = 0) {
  const lifeSteal = (attacker.lifeSteal || 0) + bonusLifeSteal;
  if (!lifeSteal || damage <= 0 || attacker.hp <= 0) return 0;
  const heal = Math.max(1, Math.round(damage * lifeSteal));
  return applyHeal(attacker, heal);
}

function applyOpeningAugments(allies) {
  const effects = [];
  for (const effect of selectedAugmentEffects("frontlineShieldAndDefense")) {
    const targets = living(allies).filter((unit) => {
      const slot = unitSlot(unit);
      return slot && slot.y <= allyStartRow() + 1;
    });
    for (const unit of targets) {
      const shield = Math.max(1, Math.round(unit.maxHp * (Number(effect.shieldHpRatio) || 0)));
      unit.shield = (unit.shield || 0) + shield;
      unit.status = "shielded";
      effects.push(combatEffect(unit, unit, "shield", { amount: shield }));
    }
  }
  return effects;
}

function applyLastSurvivorAugment(allies) {
  const survivor = living(allies)[0];
  if (!survivor || survivor.augmentLastSurvivorApplied || living(allies).length !== 1) return null;
  const effect = selectedAugmentEffects("lastAllyStandingBuff")[0];
  if (!effect) return null;
  survivor.augmentLastSurvivorApplied = true;
  survivor.maxHp = Math.round(survivor.maxHp * (Number(effect.hpMultiply) || 1));
  survivor.hp = Math.min(survivor.maxHp, Math.round(survivor.hp * (Number(effect.hpMultiply) || 1)));
  survivor.atk *= Number(effect.atkMultiply) || 1;
  survivor.skillAmp *= Number(effect.skillAmpMultiply) || 1;
  return combatEffect(survivor, survivor, "shield", { amount: 1 });
}

function applyTimedAugments(allies) {
  const effects = [];
  for (const effect of selectedAugmentEffects("combatTimeScalingStat")) {
    const interval = Math.max(1, Number(effect.intervalSeconds) || 3) * 1000;
    const stack = Math.min(Number(effect.maxStacks) || 0, Math.floor(combatElapsedMs / interval));
    for (const unit of living(allies)) {
      if ((unit.augmentWarmupStacks || 0) >= stack) continue;
      const missing = stack - (unit.augmentWarmupStacks || 0);
      unit.augmentWarmupStacks = stack;
      unit.atk *= 1 + (Number(effect.atkMultiplyAdd) || 0) * missing;
      unit.skillAmp *= 1 + (Number(effect.skillAmpMultiplyAdd) || 0) * missing;
      effects.push(combatEffect(unit, unit, "shield", { amount: 1 }));
    }
  }
  for (const effect of selectedAugmentEffects("teamRecoveryPulse")) {
    const intervalMs = Math.max(0.5, Number(effect.intervalSeconds) || 4) * 1000;
    const pulse = Math.floor(combatElapsedMs / intervalMs);
    if (pulse <= augmentTeamRecoveryPulse) continue;
    augmentTeamRecoveryPulse = pulse;
    for (const unit of living(allies)) {
      const heal = applyHeal(unit, unit.maxHp * (Number(effect.healHpRatio) || 0));
      unit.mana = Math.min(unitMaxMana(unit), unit.mana + (Number(effect.manaAdd) || 0));
      effects.push(combatEffect(unit, unit, heal > 0 ? "heal" : "shield", { amount: Math.max(1, heal) }));
    }
  }
  return effects;
}

function ownedThreeStarNames() {
  return new Set([...(state.board || []), ...(state.bench || [])]
    .filter((unit) => unit?.tier >= 3)
    .map((unit) => unit.name));
}

function pandoraBenchIndexes() {
  const slots = Math.max(0, ...selectedAugmentEffects("pandoraBench").map((effect) => Number(effect.slots) || 3));
  if (!slots) return [];
  const start = Math.max(0, state.bench.length - slots);
  return Array.from({ length: state.bench.length - start }, (_, offset) => start + offset);
}

function combineOwnedUnits(name) {
  let changed = false;
  while (true) {
    const owned = [...state.bench, ...state.board].filter((unit) => unit?.name === name);
    const sameTier = [2, 1].find((tier) => owned.filter((unit) => unit.tier === tier).length >= 3);
    if (!sameTier) return changed;
    let removed = 0;
    let firstRemoved = null;
    const consumedUnits = [];
    for (const arr of [state.bench, state.board]) {
      for (let index = 0; index < arr.length; index += 1) {
        if (arr[index]?.name === name && arr[index].tier === sameTier && removed < 3) {
          firstRemoved ||= { arr, index };
          consumedUnits.push(arr[index]);
          arr[index] = null;
          removed += 1;
        }
      }
    }
    const base = roster.find((unit) => unit.name === name);
    if (base && firstRemoved) {
      firstRemoved.arr[firstRemoved.index] = preservePoolExemptCopies(
        makeUnit(base, balance, sameTier + 1),
        consumedUnits,
      );
      addLog(`${name} ${sameTier + 1}성 합성!`);
    }
    changed = true;
  }
}

function combineAllOwnedUnits() {
  let changed = false;
  do {
    changed = false;
    const names = new Set([...state.bench, ...state.board].filter(Boolean).map((unit) => unit.name));
    for (const name of names) {
      if (combineOwnedUnits(name)) changed = true;
    }
  } while (changed);
}

function applyPandoraBench() {
  const indexes = pandoraBenchIndexes().filter((index) => state.bench[index]);
  if (!indexes.length) return 0;
  let changed = 0;
  for (const index of indexes) {
    const unit = state.bench[index];
    const poolBackedCopies = poolBackedCopyCount(unit);
    const blockedThreeStars = ownedThreeStarNames();
    const candidates = roster.filter((base) => {
      if (!base || base.active === false) return false;
      if (base.name === unit.name) return false;
      if (base.cost !== unit.cost) return false;
      if (blockedThreeStars.has(base.name)) return false;
      return (state.pool?.[base.name] || 0) >= poolBackedCopies;
    });
    const base = randomChoice(candidates);
    if (!base) continue;
    if (state.pool?.[unit.name] !== undefined) {
      state.pool[unit.name] = Math.min(stockLimit(unit, balance), (state.pool[unit.name] || 0) + poolBackedCopies);
    }
    if (state.pool?.[base.name] !== undefined) {
      state.pool[base.name] = Math.max(0, (state.pool[base.name] || 0) - poolBackedCopies);
    }
    const transformed = preservePoolExemptCopies(makeUnit(base, balance, unit.tier || 1), [unit]);
    transformed.fourStarAscended = Boolean(unit.fourStarAscended);
    transformed.fourStarPromotionOrder = Math.max(0, Number(unit.fourStarPromotionOrder) || 0);
    state.bench[index] = transformed;
    addLog(`판도라의 벤치: ${unit.name} -> ${base.name} (${unit.cost}코 ${unit.tier || 1}성).`);
    changed += 1;
  }
  if (changed) combineAllOwnedUnits();
  return changed;
}

function clearAmpRelay(unit) {
  if (!unit?.augmentAmpRelayBonus) return;
  unit.skillAmp = Math.max(0, unit.skillAmp - unit.augmentAmpRelayBonus);
  unit.augmentAmpRelayBonus = 0;
}

function applyHighestSkillAmpRelay(actor, friends) {
  const effects = [];
  const messages = [];
  for (const effect of selectedAugmentEffects("highestSkillAmpRelay")) {
    const allies = living(friends);
    const highestSkillAmp = Math.max(0, ...allies.map((unit) => unit.skillAmp || 0));
    if ((actor.skillAmp || 0) < highestSkillAmp) continue;
    const range = Math.max(0, Number(effect.range) || 2);
    const durationMs = Math.max(0.2, Number(effect.durationSeconds) || 4) * 1000;
    for (const target of allies) {
      if (target === actor || distanceBetween(actor, target) > range) continue;
      clearAmpRelay(target);
      const bonus = Math.round((target.skillAmp || 0) * ((Number(effect.skillAmpMultiply) || 1) - 1));
      if (bonus <= 0) continue;
      target.skillAmp += bonus;
      target.augmentAmpRelayBonus = bonus;
      target.augmentAmpRelayRemainingMs = durationMs;
      target.augmentAmpRelayDurationMs = durationMs;
      effects.push(combatEffect(actor, target, "shield", { amount: 1 }));
    }
    if (effects.length) messages.push(`${actor.name} 증폭 실험: 주변 아군 스증 강화`);
  }
  return { effects, messages };
}

function triggerLowHpAugments(target) {
  if (!target || target.side !== "ally" || target.hp <= 0) return [];
  const effects = [];
  for (const effect of selectedAugmentEffects("lowHpOnceBuff")) {
    const key = `augmentLowHpBuff:${effect.type}:${effect.triggerHpRatio}`;
    if (target[key] || target.hp / target.maxHp > (Number(effect.triggerHpRatio) || 0)) continue;
    target[key] = true;
    applyStatPatch(target, effect.stats);
    target.damageReduction = Math.max(0, Math.min(0.85, target.damageReduction || 0));
    target.status = "shielded";
    effects.push(combatEffect(target, target, "shield", { amount: 1 }));
  }
  for (const effect of selectedAugmentEffects("lowHpHealPulse")) {
    const key = `augmentLowHpHeal:${effect.type}`;
    if (target[key] || target.hp / target.maxHp > (Number(effect.thresholdHpRatio) || 0.35)) continue;
    target[key] = true;
    const allies = living(state.combatGrid || []).filter((unit) => unit.side === target.side && distanceBetween(target, unit) <= (Number(effect.range) || 1));
    for (const ally of allies) {
      const heal = applyHeal(ally, ally.maxHp * (Number(effect.healHpRatio) || 0));
      if (heal > 0) effects.push(combatEffect(target, ally, "heal", { amount: heal }));
    }
  }
  return effects;
}

function triggerThreeStarRevive(target) {
  if (!target || target.side !== "ally" || target.tier < 3 || target.hp > 0) return null;
  const effect = selectedAugmentEffects("threeStarRevive")[0];
  if (!effect || target.augmentThreeStarRevived) return null;
  target.augmentThreeStarRevived = true;
  target.hp = Math.max(1, Math.round(target.maxHp * (Number(effect.hpRatio) || 0.4)));
  target.status = "healed";
  return combatEffect(target, target, "heal", { amount: target.hp });
}

function basicAttackDamage(attacker, baseAmount, target = null) {
  if (!attacker.hasUsedOpeningCrit && attacker.openingCritMultiplier > 1) {
    attacker.hasUsedOpeningCrit = true;
    attacker.assassinRearmReadyAt = combatElapsedMs + (attacker.assassinRearmCooldownMs || 0);
    return { amount: baseAmount * attacker.openingCritMultiplier, critical: true, opening: true };
  }
  if (!attacker.assassinRearmReady
    && attacker.assassinRearmCooldownMs > 0
    && attacker.assassinRearmReadyAt > 0
    && combatElapsedMs >= attacker.assassinRearmReadyAt) {
    attacker.assassinRearmReady = true;
  }
  if (attacker.assassinRearmReady && attacker.assassinRearmCritMultiplier > 1) {
    attacker.assassinRearmReady = false;
    attacker.assassinRearmReadyAt = combatElapsedMs + (attacker.assassinRearmCooldownMs || 0);
    return { amount: baseAmount * attacker.assassinRearmCritMultiplier, critical: true, opening: true, rearmed: true };
  }
  if (random() < (attacker.critChance || 0)) {
    return { amount: baseAmount * (attacker.critDamage || 1.5), critical: true, opening: false };
  }
  return { amount: baseAmount, critical: false, opening: false };
}

function triggerPrecisionCritical(attacker, target) {
  const required = attacker.precisionCritRequired || 0;
  if (!required || !target || target.hp <= 0) return "";
  state.precisionCritCounters ||= {};
  const side = attacker.side || "ally";
  const next = Math.min(required, (state.precisionCritCounters[side] || 0) + 1);
  state.precisionCritCounters[side] = next;
  if (next < required || (target.precisionStunReadyAt || 0) > combatElapsedMs) return ` / 집중 사격 ${next}/${required}`;
  applyStunMs(target, attacker.precisionStunMs || 0);
  target.precisionStunReadyAt = combatElapsedMs + (attacker.precisionStunCooldownMs || 0);
  state.precisionCritCounters[side] = 0;
  return ` / 집중 사격: ${target.name} ${(attacker.precisionStunMs / 1000).toFixed(2)}초 기절`;
}

function applySpellCastShield(caster) {
  const ratio = caster.spellCastShieldRatio || 0;
  const duration = caster.spellCastShieldDurationMs || 0;
  if (!ratio || !duration || caster.hp <= 0) return null;
  const shield = Math.max(1, Math.round(caster.maxHp * ratio));
  caster.shield = Math.max(0, (caster.shield || 0) - (caster.witchShield || 0)) + shield;
  caster.witchShield = shield;
  caster.witchShieldRemainingMs = duration;
  caster.witchShieldDurationMs = duration;
  caster.status = "shielded";
  return combatEffect(caster, caster, "shield", { amount: shield });
}

function rearmAssassinsOnTakedown(source, contributors) {
  const participants = new Map([source, ...(contributors || [])].filter(Boolean).map((unit) => [unit.id, unit]));
  for (const unit of participants.values()) {
    if (unit.hp <= 0 || unit.assassinRearmCritMultiplier <= 1) continue;
    unit.assassinRearmReady = true;
    unit.focusTargetId = null;
    unit.forcedFocusTargetId = null;
    unit.openingDiverTargetId = null;
    unit.hasPickedOpeningTarget = false;
  }
}

function applyTsubameBiyeon(attacker, target, effects) {
  if (attacker.skillId !== "tsubame_biyeon" || !target || target.hp <= 0) return "";
  attacker.tsubameBiyeonHits = (attacker.tsubameBiyeonHits || 0) + 1;
  if (attacker.tsubameBiyeonHits % 4 !== 0) return "";
  const ratio = target.boss ? 0.012 : 0.04;
  const bonus = dealDamage(attacker, target, target.maxHp * ratio, { fixed: true });
  if (bonus <= 0) return "";
  effects.push(combatEffect(attacker, target, "skill", { amount: bonus, fixed: true, extra: true }));
  return ` / 생사 각인 ${bonus} 고정 피해`;
}

function advanceDuelSameTargetStack(attacker, target) {
  const maxStacks = attacker.duelSameTargetMaxStacks || 0;
  if (!maxStacks || !target) return { stacks: 0, damageAdd: 0, lifeStealAdd: 0 };
  if (attacker.duelSameTargetId !== target.id) {
    attacker.duelSameTargetId = target.id;
    attacker.duelSameTargetStacks = 0;
  } else {
    attacker.duelSameTargetStacks = Math.min(maxStacks, (attacker.duelSameTargetStacks || 0) + 1);
  }
  const stacks = attacker.duelSameTargetStacks || 0;
  return {
    stacks,
    damageAdd: stacks * (attacker.duelSameTargetDamageAdd || 0),
    lifeStealAdd: stacks * (attacker.duelSameTargetLifeStealAdd || 0),
  };
}

function basicAttack(attacker, enemies) {
  const target = pickTarget(attacker, enemies);
  if (!target) return { message: "", effects: [] };
  if (distanceBetween(attacker, target) > unitAttackRange(attacker) && !canMeleeAttackCrowdedBoss(attacker, target)) {
    const moved = moveToward(attacker, target);
    return {
      message: moved ? `${attacker.name} 이동` : `${attacker.name} 대기`,
      effects: [],
    };
  }
  const variance = 0.86 + random() * 0.28;
  if (attacker.pattern === "nadja") {
    const nadjaPattern = bossPatterns.nadja;
    const targets = unitsInRange(attacker, enemies, unitAttackRange(attacker))
      .sort((a, b) => distanceBetween(attacker, a) - distanceBetween(attacker, b))
      .slice(0, nadjaPattern.basicTargetCount);
    let total = 0;
    const damages = targets.map((unit) => {
      const hit = basicAttackDamage(attacker, attacker.atk * variance * balance.battle.basicDamageMultiplier, unit);
      const damage = dealDamage(attacker, unit, hit.amount, { basicAttack: true });
      total += damage;
      return { unit, damage, critical: hit.critical };
    });
    gainMana(attacker, balance.battle.manaPerAttack);
    attacker.status = "attacking";
    const anyCritical = damages.some((entry) => entry.critical);
    return {
      message: `${attacker.name} basic cleave ${total}${anyCritical ? " 치명" : ""}`,
      effects: damages.map(({ unit, damage, critical }) => combatEffect(attacker, unit, "attack", { amount: damage, critical })),
    };
  }
  const flameAttack = (attacker.flameAttacks || 0) > 0;
  const guardCounter = (attacker.nickyCounterReady || 0) > 0;
  const bihyungEnhanced = (attacker.bihyungEnhancedAttacks || 0) > 0;
  const bihyungSecondStrike = bihyungEnhanced && attacker.bihyungEnhancedAttacks === 1;
  const hit = basicAttackDamage(attacker, attacker.atk * variance * balance.battle.basicDamageMultiplier, target);
  const duelBonus = advanceDuelSameTargetStack(attacker, target);
  let attackAmount = hit.amount * (bihyungEnhanced ? 1.35 : 1) * (1 + duelBonus.damageAdd);
  if (attacker.lukeCleaningBoost) {
    const effect = unitAugmentEffect(attacker, "lukeCleaningService");
    attackAmount += attacker.atk * (Number(effect?.nextAttackAtkRatioAdd) || 0);
    attacker.lukeCleaningBoost = false;
  }
  const damage = dealDamage(attacker, target, attackAmount, { basicAttack: true });
  const paintMark = damage > 0 ? markPaintTarget(attacker, target) : null;
  const lifeStealHeal = applyLifeSteal(attacker, damage, duelBonus.lifeStealAdd);
  if (!flameAttack && !guardCounter && !bihyungEnhanced) gainMana(attacker, balance.battle.manaPerAttack);
  if (guardCounter) {
    attacker.nickyCounterReady = 0;
    applyStun(target, 1);
  }
  if (bihyungEnhanced) attacker.bihyungEnhancedAttacks = Math.max(0, attacker.bihyungEnhancedAttacks - 1);
  attacker.status = "attacking";
  const effects = [combatEffect(attacker, target, "attack", { amount: damage, critical: hit.critical })];
  let precisionMessage = hit.critical && damage > 0 ? triggerPrecisionCritical(attacker, target) : "";
  if (damage > 0 && target.hp > 0 && attacker.luciaCrystalTargets?.delete(target.id)) {
    const crystalDamage = dealSkillDamage(attacker, target, attacker.skillAmp * 0.55 + 8);
    effects.push({ ...combatEffect(attacker, target, "skill", { amount: crystalDamage, extra: true }), kind: "magic" });
    precisionMessage += ` / 수정 파괴 ${crystalDamage} 피해`;
  }
  if (hit.rearmed) precisionMessage += " / 기습 재장전";
  const theodore = living(state.combatGrid || [])
    .find((unit) => unit.side === attacker.side && unit !== attacker && unitAugmentEffect(unit, "theodoreSniperProtocol"));
  if (theodore && (!theodore.theodoreAssistReadyAt || theodore.theodoreAssistReadyAt <= combatElapsedMs) && target.hp > 0) {
    const effect = unitAugmentEffect(theodore, "theodoreSniperProtocol");
    const assistDamage = dealSkillDamage(theodore, target, theodore.skillAmp * (Number(effect.assistDamageSkillAmpRatio) || 0));
    const shield = Math.max(1, Math.round(attacker.maxHp * (Number(effect.allyShieldHpRatio) || 0)));
    attacker.shield = (attacker.shield || 0) + shield;
    theodore.theodoreAssistReadyAt = combatElapsedMs + (Number(effect.cooldownSeconds) || 2.5) * 1000;
    if (assistDamage > 0) effects.push(combatEffect(theodore, target, "skill", { amount: assistDamage, extra: true }));
    effects.push(combatEffect(theodore, attacker, "shield", { amount: shield }));
  }
  if (attacker.side === "ally") {
    attacker.augmentSameTargetStacks ||= {};
    attacker.augmentSameTargetStacks[target.id] = (attacker.augmentSameTargetStacks[target.id] || 0) + 1;
    if (!attacker.augmentFirstAttackDone) {
      attacker.augmentFirstAttackDone = true;
      for (const effect of selectedAugmentEffects("firstAttackSnare")) {
        applyRoot(target, Math.max(1, (Number(effect.duration) || 0.75) / (balance.battle.statusTurnMs ?? 500) * 1000));
        target.augmentDamageTakenAdd = Math.max(target.augmentDamageTakenAdd || 0, Number(effect.damageTakenAdd) || 0);
      }
    }
    for (const effect of selectedAugmentEffects("basicAttackStack")) {
      const maxStacks = Number(effect.maxStacks) || 0;
      const next = Math.min(maxStacks, (attacker.augmentBasicAttackStacks || 0) + 1);
      if (next > (attacker.augmentBasicAttackStacks || 0)) {
        attacker.augmentBasicAttackStacks = next;
        if (effect.stat === "speed") attacker.speed += Number(effect.addPerStack) || 0;
      }
    }
    for (const effect of selectedAugmentEffects("periodicBasicAttackMaxHpDamage")) {
      const every = Math.max(1, Number(effect.everyHits) || 1);
      if (((attacker.basicAttackCount || 0) + 1) % every === 0 && target.hp > 0) {
        const ratio = target.boss ? Number(effect.bossRatio) || 0 : Number(effect.targetMaxHpRatio) || 0;
        const bonus = dealDamage(attacker, target, target.maxHp * ratio, { fixed: true });
        if (bonus > 0) effects.push(combatEffect(attacker, target, "skill", { amount: bonus, fixed: true, extra: true }));
      }
    }
    const guardianEvery = attacker.guardianStrikeEvery || 0;
    if (guardianEvery > 0 && ((attacker.basicAttackCount || 0) + 1) % guardianEvery === 0 && target.hp > 0) {
      const bonus = dealDamage(attacker, target, attacker.maxHp * (attacker.guardianStrikeHpRatio || 0), { fixed: true });
      if (bonus > 0) {
        effects.push(combatEffect(attacker, target, "skill", { amount: bonus, fixed: true, extra: true }));
        precisionMessage += ` / 수호 압박 ${bonus} 고정 피해`;
      }
    }
  }
  if (guardCounter) effects.push(combatEffect(attacker, target, "skill", { amount: 1 }));
  if (paintMark) effects.push({ ...combatEffect(attacker, target, "paint-mark"), kind: "paint-mark" });
  let extraMessage = "";
  if (lifeStealHeal) effects.push(combatEffect(attacker, attacker, "heal", { amount: lifeStealHeal }));
  if (flameAttack) {
    attacker.flameAttacks = Math.max(0, attacker.flameAttacks - 1);
    const flameTargets = unitsInFront(attacker, enemies, 3).filter((unit) => unit.hp > 0);
    if (flameTargets.length) playSkillVisual?.({ type: "xiukai-flame", fromId: attacker.id, targetIds: flameTargets.map((unit) => unit.id) });
    let flameTotal = 0;
    for (const flameTarget of flameTargets) {
      const flameDamage = dealSkillDamage(attacker, flameTarget, attacker.atk * 0.42 + attacker.skillAmp * 0.55 + 4);
      flameTotal += flameDamage;
      effects.push({ ...combatEffect(attacker, flameTarget, "skill", { amount: flameDamage }), kind: "magic" });
    }
    extraMessage += ` / 뜨거운 맛 ${flameTargets.length}명 ${flameTotal} 피해`;
  }
  if (bihyungSecondStrike) {
    const sweepTargets = unitsInFront(attacker, enemies, 3).filter((unit) => unit.hp > 0 && unit !== target);
    let sweepTotal = 0;
    for (const sweepTarget of sweepTargets) {
      const sweepDamage = dealSkillDamage(attacker, sweepTarget, attacker.atk * 0.55 + attacker.defense * 0.95 + 6);
      sweepTotal += sweepDamage;
      effects.push({ ...combatEffect(attacker, sweepTarget, "skill", { amount: sweepDamage }), kind: "slash" });
    }
    if (sweepTargets.length) {
      playSkillVisual?.({ type: "luke-obsession", fromId: attacker.id, targetIds: sweepTargets.map((unit) => unit.id) });
      extraMessage += ` / 뚝딱! 전방 ${sweepTargets.length}명 ${sweepTotal} 피해`;
    }
  }
  const pierceTargets = unitsInRange(attacker, enemies, unitAttackRange(attacker))
    .filter((unit) => unit !== target)
    .sort((a, b) => distanceBetween(attacker, a) - distanceBetween(attacker, b))
    .slice(0, attacker.basicAttackExtraTargets || 0);
  let pierceTotal = 0;
  for (const pierceTarget of pierceTargets) {
    const pierceDamage = dealDamage(attacker, pierceTarget, hit.amount, { basicAttack: true });
    const piercePaintMark = pierceDamage > 0 ? markPaintTarget(attacker, pierceTarget) : null;
    pierceTotal += pierceDamage;
    const pierceHeal = applyLifeSteal(attacker, pierceDamage);
    effects.push(combatEffect(attacker, pierceTarget, "attack", { amount: pierceDamage, critical: hit.critical, pierce: true }));
    if (piercePaintMark) effects.push({ ...combatEffect(attacker, pierceTarget, "paint-mark"), kind: "paint-mark" });
    if (pierceHeal) effects.push(combatEffect(attacker, attacker, "heal", { amount: pierceHeal }));
  }
  if (pierceTargets.length) extraMessage += ` / 돌파 ${pierceTargets.length}명 ${pierceTotal} 피해`;
  attacker.basicAttackCount = (attacker.basicAttackCount || 0) + 1;
  extraMessage += applyTsubameBiyeon(attacker, target, effects);
  if (attacker.extraAttackEvery > 0 && attacker.basicAttackCount % attacker.extraAttackEvery === 0 && target.hp > 0 && distanceBetween(attacker, target) <= unitAttackRange(attacker)) {
    const extraHit = basicAttackDamage(
      attacker,
      attacker.atk * variance * balance.battle.basicDamageMultiplier * attacker.extraAttackDamageRatio
    );
    const extraDuelBonus = advanceDuelSameTargetStack(attacker, target);
    const extraDamage = dealDamage(attacker, target, extraHit.amount * (1 + extraDuelBonus.damageAdd), { basicAttack: true });
    const extraPaintMark = extraDamage > 0 ? markPaintTarget(attacker, target) : null;
    const extraHeal = applyLifeSteal(attacker, extraDamage, extraDuelBonus.lifeStealAdd);
    effects.push(combatEffect(attacker, target, "attack", { amount: extraDamage, critical: extraHit.critical, extra: true }));
    if (extraPaintMark) effects.push({ ...combatEffect(attacker, target, "paint-mark"), kind: "paint-mark" });
    if (extraHeal) effects.push(combatEffect(attacker, attacker, "heal", { amount: extraHeal }));
    if (extraHit.critical && extraDamage > 0) precisionMessage += triggerPrecisionCritical(attacker, target);
    extraMessage += applyTsubameBiyeon(attacker, target, effects);
    extraMessage += ` / 신속 추가타 ${extraDamage} 피해${extraHit.critical ? " (치명)" : ""}${extraHit.rearmed ? " / 기습 재장전" : ""}`;
  }
  return {
    message: `${attacker.name} → ${target.name} ${damage} 피해${hit.critical ? " (치명)" : ""}${precisionMessage}${extraMessage}`,
    effects,
  };
}

function castBossSkill(caster, allies, enemies) {
  const effects = [];
  if (caster.pattern === "bear") {
    const pattern = bossPatterns.bear;
    const targets = unitsInRange(caster, enemies, pattern.range);
    let total = 0;
    for (const target of targets) {
      const damage = dealDamage(caster, target, caster.skillAmp * pattern.skillAmpMultiplier + caster.atk * pattern.atkMultiplier);
      total += damage;
      applyStun(target, pattern.stunTicks);
      effects.push(combatEffect(caster, target, "skill", { amount: damage }));
    }
    return { message: `${caster.name} roar stun ${targets.length} / ${total}`, effects };
  }

  if (caster.pattern === "alpha" || caster.pattern === "omega") {
    const pattern = bossPatterns[caster.pattern];
    const targets = unitsInFront(caster, enemies, pattern.range);
    let total = 0;
    for (const target of targets) {
      const damage = dealDamage(caster, target, caster.skillAmp * pattern.skillAmpMultiplier + caster.atk * pattern.atkMultiplier);
      total += damage;
      knockBack(target, caster, pattern.knockback);
      applyStun(target, pattern.stunTicks);
      effects.push(combatEffect(caster, target, "skill", { amount: damage }));
    }
    return { message: `${caster.name} shockwave ${targets.length} / ${total}`, effects };
  }

  if (caster.pattern === "wickeline") {
    const pattern = bossPatterns.wickeline;
    const targets = backlineTargets(caster, enemies, pattern.targetCount);
    let total = 0;
    for (const target of targets) {
      const damage = dealDamage(caster, target, caster.skillAmp * pattern.skillAmpMultiplier + caster.atk * pattern.atkMultiplier);
      total += damage;
      effects.push(combatEffect(caster, target, "skill", { amount: damage }));
    }
    return { message: `${caster.name} toxic shots ${targets.length} / ${total}`, effects };
  }

  if (caster.pattern === "hana") {
    const pattern = bossPatterns.hana;
    const omega = summonOmega(caster);
    if (omega) {
      effects.push(combatEffect(caster, omega, "skill"));
      return { message: `${caster.name} summoned Omega`, effects };
    }
    const target = pickTarget(caster, enemies);
    if (!target) return { message: "", effects: [] };
    const damage = dealDamage(caster, target, caster.skillAmp * pattern.fallbackSkillAmpMultiplier + caster.atk * pattern.fallbackAtkMultiplier);
    return { message: `${caster.name} arcane hit ${damage}`, effects: [combatEffect(caster, target, "skill", { amount: damage })] };
  }

  if (caster.pattern === "nadja") {
    const pattern = bossPatterns.nadja;
    const targets = living(enemies);
    let total = 0;
    for (const target of targets) {
      const damage = dealDamage(caster, target, caster.skillAmp * pattern.skillAmpMultiplier + caster.atk * pattern.atkMultiplier);
      total += damage;
      effects.push(combatEffect(caster, target, "skill", { amount: damage }));
    }
    return { message: `${caster.name} full-map strike ${targets.length} / ${total}`, effects };
  }

  return null;
}

function castRoleSkill(caster, role, allies, enemies, restoreManaOnMove = true) {
  const roleSkills = balance.battle.roleSkills || {};

  if (role === "지원") {
    const healLimit = caster.healTargets >= 99 ? Infinity : Math.max(2, caster.healTargets || 2);
    const targets = living(allies)
      .slice()
      .sort((a, b) => (a.hp / a.maxHp) - (b.hp / b.maxHp))
      .slice(0, healLimit);
    const heal = Math.round(skillOutput(caster, (caster.skillAmp * (roleSkills.supportHealSkillAmp ?? 0.72) + (roleSkills.supportHealFlat ?? 10)) * caster.healPower));
    const effects = [];
    for (const target of targets) {
      const appliedHeal = applyHeal(target, heal);
      if (appliedHeal) effects.push(combatEffect(caster, target, "heal", { amount: appliedHeal }));
    }
    return {
      message: `${caster.name} 스킬: ${targets.length}명 ${heal} 회복`,
      effects,
    };
  }

  if (role === "술법") {
    const targetLimit = caster.skillTargets >= 99 ? Infinity : Math.max(2, caster.skillTargets || 2);
    const targets = living(enemies)
      .slice()
      .sort((a, b) => compareByDistanceThenHp(caster, a, b))
      .slice(0, targetLimit);
    let total = 0;
    const effects = [];
    for (const target of targets) {
      const damage = dealSkillDamage(caster, target, caster.skillAmp * 0.75 + 10);
      total += damage;
      effects.push(combatEffect(caster, target, "skill", { amount: damage }));
    }
    return {
      message: `${caster.name} 스킬: 광역 ${total} 피해`,
      effects,
    };
  }

  if (role === "방패") {
    const rawHeal = Math.round(
      caster.skillAmp * (roleSkills.shieldHealSkillAmp ?? 0.35) +
      caster.defense * (roleSkills.shieldHealDefense ?? 0.55) +
      (roleSkills.shieldHealFlat ?? 5)
    );
    const heal = applyHeal(caster, skillOutput(caster, rawHeal));
    return {
      message: `${caster.name} 스킬: ${heal} 보호막`,
      effects: [combatEffect(caster, caster, "shield", { amount: heal })],
    };
  }

  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  if (distanceBetween(caster, target) > Math.max(unitAttackRange(caster), 2)) {
    const moved = moveToward(caster, target);
    if (restoreManaOnMove) caster.mana = unitMaxMana(caster);
    return {
      message: moved ? `${caster.name} 스킬 사거리 접근` : `${caster.name} 대기`,
      effects: [],
    };
  }
  const scale = role === "암살"
    ? (roleSkills.assassinSkillScale ?? 2.2)
    : role === "검객"
    ? (roleSkills.swordsmanSkillScale ?? 1.85)
    : role === "사격"
    ? (roleSkills.rangedSkillScale ?? 1.75)
    : (roleSkills.defaultSkillScale ?? 1.6);
  const damage = dealSkillDamage(caster, target, caster.atk * 0.75 + caster.skillAmp * scale + 10);
  return {
    message: `${caster.name} 스킬: ${target.name} ${damage} 피해`,
    effects: [combatEffect(caster, target, "skill", { amount: damage })],
  };
}

function castYukiSkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  if (distanceBetween(caster, target) > 2) {
    const moved = moveToward(caster, target);
    caster.mana = unitMaxMana(caster);
    return { message: moved ? `${caster.name} 화무십일홍 사거리 접근` : `${caster.name} 대기`, effects: [] };
  }
  const targets = unitsInFront(caster, enemies, 2);
  if (!targets.includes(target) && distanceBetween(caster, target) <= 2) targets.push(target);
  const firstAmount = caster.skillAmp * 2;
  const effects = [];
  let total = 0;
  for (const victim of targets) {
    const damage = dealSkillDamage(caster, victim, firstAmount);
    total += damage;
    effects.push(combatEffect(caster, victim, "skill", { amount: damage, timeline: "yuki-cast" }));
  }
  caster.actionLockRemainingMs = durationFromTurns(2);
  caster.actionLockDurationMs = caster.actionLockRemainingMs;
  caster.status = "channeling";
  skillTimeline.schedule(combatElapsedMs, durationFromTurns(2), {
    type: "yuki-final-bloom",
    caster,
    targets: targets.slice(),
    fixedDamage: Math.round(caster.skillAmp * 2),
  });
  playSkillVisual?.({ type: "yuki-cast", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return {
    message: `${caster.name} 화무십일홍: 전방 ${targets.length}명 ${total} 피해 / 2턴 납도`,
    effects,
  };
}

function castCathySkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  if (distanceBetween(caster, target) > 3) {
    const moved = moveToward(caster, target);
    caster.mana = unitMaxMana(caster);
    return { message: moved ? `${caster.name} 수처 사거리 접근` : `${caster.name} 대기`, effects: [] };
  }
  const damage = dealSkillDamage(caster, target, caster.atk * 0.35 + caster.skillAmp + 6);
  let collision = { moved: 0, collision: null, wall: false };
  if (target.hp > 0) collision = knockBackWithCollision(target, caster, 2);
  const augment = unitAugmentEffect(caster, "cathyUnsealableSuture");
  const collisionHappened = collision.wall || collision.collision;
  let augmentDamage = 0;
  const bound = [];
  if (target.hp > 0 && collisionHappened) {
    applyRoot(target, 2 + (Number(augment?.collisionBindAddSeconds) || 0) / ((balance.battle.statusTurnMs ?? 500) / 1000));
    if (augment) augmentDamage = dealDamage(caster, target, caster.atk * (Number(augment.collisionTrueDamageAtkRatio) || 0), { fixed: true });
    bound.push(target);
    if (collision.collision?.hp > 0 && collision.collision.side === target.side) {
      applyRoot(collision.collision, 2 + (Number(augment?.collisionBindAddSeconds) || 0) / ((balance.battle.statusTurnMs ?? 500) / 1000));
      bound.push(collision.collision);
    }
  }
  playSkillVisual?.({ type: "cathy-needle", fromId: caster.id, targetIds: [target.id] });
  const effects = [combatEffect(caster, target, "skill", { amount: damage, timeline: "cathy-needle" })];
  if (augmentDamage > 0) effects.push(combatEffect(caster, target, "skill", { amount: augmentDamage, fixed: true, extra: true }));
  return {
    message: `${caster.name} 수처: ${target.name} ${damage + augmentDamage} 피해 / ${collision.moved}칸 넉백${bound.length ? ` / ${bound.map((unit) => unit.name).join(", ")} 속박` : ""}`,
    effects,
  };
}

function castRozziSkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  if (distanceBetween(caster, target) > unitAttackRange(caster)) {
    const moved = moveToward(caster, target);
    caster.mana = unitMaxMana(caster);
    return { message: moved ? `${caster.name} 더블샷 사거리 접근` : `${caster.name} 대기`, effects: [] };
  }
  const shotAmount = caster.atk * 0.5 + caster.skillAmp * 0.75 + 4;
  const firstDamage = dealSkillDamage(caster, target, shotAmount);
  const secondDamage = target.hp > 0 ? dealSkillDamage(caster, target, shotAmount) : 0;
  playSkillVisual?.({ type: "rozzi-double-shot", fromId: caster.id, targetIds: [target.id] });
  const effects = [
    { ...combatEffect(caster, target, "skill", { amount: firstDamage, timeline: "rozzi-shot-1" }), kind: "bullet" },
    { ...combatEffect(caster, target, "skill", { amount: secondDamage, timeline: "rozzi-shot-2" }), kind: "bullet", delayMs: 160 },
  ];
  return {
    message: `${caster.name} 더블샷: ${target.name} ${firstDamage} + ${secondDamage} 피해`,
    effects,
  };
}

function castAyaSkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  if (distanceBetween(caster, target) > unitAttackRange(caster)) {
    const moved = moveToward(caster, target);
    caster.mana = unitMaxMana(caster);
    return { message: moved ? `${caster.name} 2연발 사격 사거리 접근` : `${caster.name} 대기`, effects: [] };
  }
  const shotAmount = caster.atk * 0.375 + caster.skillAmp + 5;
  const firstDamage = dealSkillDamage(caster, target, shotAmount);
  const secondDamage = target.hp > 0 ? dealSkillDamage(caster, target, shotAmount) : 0;
  playSkillVisual?.({ type: "aya-double-burst", fromId: caster.id, targetIds: [target.id] });
  return {
    message: `${caster.name} 2연발 사격: ${target.name} ${firstDamage} + ${secondDamage} 피해`,
    effects: [
      { ...combatEffect(caster, target, "skill", { amount: firstDamage, timeline: "aya-shot-1" }), kind: "bullet" },
      { ...combatEffect(caster, target, "skill", { amount: secondDamage, timeline: "aya-shot-2" }), kind: "bullet", delayMs: 120 },
    ],
  };
}

function shoichiPathTargets(caster, enemies, farthest) {
  const start = unitSlot(caster);
  const targetSlot = unitSlot(farthest);
  if (!start || !targetSlot) return { targets: [farthest], destination: targetSlot };
  const directionX = targetSlot.x - start.x;
  const directionY = targetSlot.y - start.y;
  const destination = hexNeighborSteps(targetSlot.x, targetSlot.y)
    .map((delta) => ({ x: targetSlot.x + delta.x, y: targetSlot.y + delta.y, delta }))
    .filter((slot) => hexDistanceSlots(slot, start) > hexDistanceSlots(targetSlot, start))
    .sort((a, b) =>
      (b.delta.x * directionX + b.delta.y * directionY)
      - (a.delta.x * directionX + a.delta.y * directionY)
    )
    .find((slot) => {
      const index = slotIndexFor(caster.side, slot.x, slot.y, true);
      return index >= 0 && !state.combatGrid?.[index];
    }) || targetSlot;
  const pathLength = hexDistanceSlots(start, destination);
  const targets = living(enemies).filter((unit) => {
    const slot = unitSlot(unit);
    if (!slot) return false;
    return hexDistanceSlots(start, slot) + hexDistanceSlots(slot, destination) <= pathLength + 0.01;
  });
  if (!targets.includes(farthest)) targets.push(farthest);
  return { targets, destination };
}

function castShoichiSevenElixir(caster, enemies, augment) {
  const targets = living(enemies);
  if (!targets.length) return { message: "", effects: [] };
  const dashCount = Math.max(1, Number(augment.dashCount) || 7);
  const startDelayMs = Math.max(0, Number(augment.startDelayMs) || 180);
  const hitIntervalMs = Math.max(100, Number(augment.hitIntervalMs) || 150);
  const finishDelayMs = Math.max(120, Number(augment.finishDelayMs) || 260);
  const durationMs = startDelayMs + Math.max(0, dashCount - 1) * hitIntervalMs + finishDelayMs;

  for (const unit of living(state.combatGrid || [])) {
    unit.timeStopRemainingMs = Math.max(unit.timeStopRemainingMs || 0, durationMs);
    unit.timeStopDurationMs = Math.max(unit.timeStopDurationMs || 0, durationMs);
  }
  caster.warpVisualRemainingMs = Math.max(caster.warpVisualRemainingMs || 0, durationMs);

  for (let hitIndex = 0; hitIndex < dashCount; hitIndex += 1) {
    cinematicTimeline.schedule(cinematicElapsedMs, startDelayMs + hitIndex * hitIntervalMs, {
      type: "shoichi-seven-elixir-hit",
      caster,
      targets: targets.slice(),
      augment,
      hitIndex,
      hitCount: dashCount,
    });
  }
  playSkillVisual?.({
    type: "shoichi-seven-elixir",
    fromId: caster.id,
    targetIds: targets.map((unit) => unit.id),
    durationMs,
  });
  return {
    skillName: "7단비약",
    message: `${caster.name} 7단비약: 시간 정지 / 전장 전체 ${dashCount}회 타격`,
    effects: [{
      from: caster.id,
      to: targets[0].id,
      type: "shoichi-seven-ride",
      kind: "shoichi-seven-ride",
      value: { duration: durationMs },
    }],
  };
}

function castShoichiSkill(caster, enemies) {
  const alive = living(enemies);
  if (!alive.length) return { message: "", effects: [] };
  const augment = unitAugmentEffect(caster, "shoichiSevenElixir");
  if (augment) return castShoichiSevenElixir(caster, enemies, augment);
  const farthest = alive.slice().sort((a, b) => distanceBetween(caster, b) - distanceBetween(caster, a) || a.hp - b.hp)[0];
  const casterNode = document.querySelector(`[data-unit-id="${caster.id}"]`);
  const targetNode = document.querySelector(`[data-unit-id="${farthest.id}"]`);
  const casterRect = casterNode?.getBoundingClientRect();
  const targetRect = targetNode?.getBoundingClientRect();
  const rideOffset = casterRect && targetRect ? {
    x: (targetRect.left + targetRect.width / 2 - (casterRect.left + casterRect.width / 2)) * 1.16,
    y: (targetRect.top + targetRect.height / 2 - (casterRect.top + casterRect.height / 2)) * 1.16,
  } : { x: 0, y: 0 };
  const { targets } = shoichiPathTargets(caster, enemies, farthest);
  const hitAmount = caster.atk * 0.3 + caster.skillAmp * 0.65 + 4;
  const effects = [];
  let outboundTotal = 0;
  let returnTotal = 0;
  for (const target of targets) {
    const damage = dealSkillDamage(caster, target, hitAmount);
    outboundTotal += damage;
    effects.push({ ...combatEffect(caster, target, "skill", { amount: damage, timeline: "shoichi-outbound" }), kind: "slash", delayMs: 180 });
  }
  for (const target of targets) {
    const damage = target.hp > 0 ? dealSkillDamage(caster, target, hitAmount) : 0;
    returnTotal += damage;
    effects.push({ ...combatEffect(caster, target, "skill", { amount: damage, timeline: "shoichi-return" }), kind: "slash", delayMs: 650 });
  }
  playSkillVisual?.({ type: "shoichi-dagger-ride", fromId: caster.id, targetIds: [farthest.id] });
  effects.unshift({
    from: caster.id,
    to: farthest.id,
    type: "shoichi-ride",
    kind: "shoichi-ride",
    value: { duration: 800, extension: 1.16, dx: rideOffset.x, dy: rideOffset.y },
  });
  return {
    skillName: "무자비",
    message: `${caster.name} 단검 타기: 경로 ${targets.length}명 / 전진 ${outboundTotal} + 복귀 ${returnTotal} 피해`,
    effects,
  };
}

function castLeniSkill(caster, allies) {
  const target = living(allies)
    .slice()
    .sort((a, b) => {
      const ratioDiff = (a.hp / a.maxHp) - (b.hp / b.maxHp);
      if (Math.abs(ratioDiff) > 0.001) return ratioDiff;
      if (a === caster && b !== caster) return 1;
      if (b === caster && a !== caster) return -1;
      return (b.maxHp - b.hp) - (a.maxHp - a.hp);
    })[0];
  if (!target) return { message: "", effects: [] };
  const roleSkills = balance.battle.roleSkills || {};
  const rawHeal = Math.round(skillOutput(
    caster,
    (caster.skillAmp * (roleSkills.supportHealSkillAmp ?? 0.72) + (roleSkills.supportHealFlat ?? 10)) * caster.healPower
  ) * 0.75);
  const heal = applyHeal(target, rawHeal);
  const shield = Math.max(1, Math.round(rawHeal * 0.25));
  target.shield = Math.max(0, (target.shield || 0) - (target.leniShield || 0));
  target.leniShield = shield;
  target.shield = (target.shield || 0) + shield;
  target.status = "shielded";
  playSkillVisual?.({ type: "leni-carrot-bazooka", fromId: caster.id, targetIds: [target.id] });
  return {
    message: `${caster.name} 바주카!: ${target.name} 체력 ${heal} 회복 / 보호막 ${shield}`,
    effects: [
      combatEffect(caster, target, "heal", { amount: heal, timeline: "leni-carrot-impact" }),
      combatEffect(caster, target, "shield", { amount: shield, timeline: "leni-carrot-shield" }),
    ],
  };
}

function castHyunwooSkill(caster) {
  clearControlStatuses(caster);
  const heal = applyHeal(caster, skillOutput(caster, caster.skillAmp * 2));
  caster.shield = (caster.shield || 0) + Math.max(1, Math.round(heal * 0.35));
  return {
    message: `${caster.name} 도그파이트: 상태이상 해제 / 체력 ${heal} 회복`,
    effects: [
      combatEffect(caster, caster, "heal", { amount: heal }),
      combatEffect(caster, caster, "shield", { amount: Math.round(heal * 0.35) }),
    ],
  };
}

function castHyejinSkill(caster, enemies) {
  const targetLimit = 3;
  const targets = living(enemies)
    .slice()
    .sort((a, b) => compareByDistanceThenHp(caster, a, b))
    .slice(0, targetLimit);
  let total = 0;
  let stunned = 0;
  const effects = [];
  for (const target of targets) {
    const damage = dealSkillDamage(caster, target, caster.skillAmp * 0.68 + 8);
    total += damage;
    if (target.hp > 0) {
      target.samjaeMarks = Math.min(3, (target.samjaeMarks || 0) + 1);
      if (target.samjaeMarks >= 3) {
        applyStun(target, 2);
        target.samjaeMarks = 0;
        stunned += 1;
      }
    }
    effects.push(combatEffect(caster, target, "skill", { amount: damage }));
  }
  return {
    message: `${caster.name} 삼재: ${targets.length}명 ${total} 피해${stunned ? ` / ${stunned}명 기절` : ""}`,
    effects,
  };
}

function castHartSkill(caster, allies) {
  const targets = unitsInRange(caster, allies, 1);
  if (!targets.includes(caster)) targets.unshift(caster);
  const augment = unitAugmentEffect(caster, "hartPeacemakerWorldTour");
  const duration = augment ? (Number(augment.durationSeconds) || 5) * 1000 : 1200;
  const healAmount = Math.round((augment ? caster.maxHp * (Number(augment.teamHealHpRatio) || 0) : skillOutput(caster, caster.skillAmp * 0.95 + 12)) * caster.healPower);
  for (const target of targets) {
    target.peaceRemainingMs = Math.max(target.peaceRemainingMs || 0, duration);
    target.peaceDurationMs = Math.max(target.peaceDurationMs || 0, duration);
    if (augment) {
      gainMana(target, Number(augment.teamManaAdd) || 0);
      target.speed *= Number(augment.speedMultiply) || 1;
    }
  }
  skillTimeline.schedule(combatElapsedMs, duration, {
    type: "hart-peacemaker-heal",
    caster,
    targets: targets.slice(),
    healAmount,
  });
  playSkillVisual?.({ type: "hart-peacemaker", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return {
    message: `${caster.name} 피스메이커: ${targets.length}명 생존 보정 / 이후 ${healAmount} 회복`,
    effects: targets.map((target) => combatEffect(caster, target, "shield", { amount: 1 })),
  };
}

function castLiDailinSkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  if (distanceBetween(caster, target) > unitAttackRange(caster)) {
    const moved = moveToward(caster, target);
    caster.mana = unitMaxMana(caster);
    return { message: moved ? `${caster.name} 취호격파산 사거리 접근` : `${caster.name} 대기`, effects: [] };
  }
  applyStun(target, 2);
  const damage = dealSkillDamage(caster, target, caster.atk * 0.8 + caster.skillAmp * 0.9 + 7);
  return {
    message: `${caster.name} 취호격파산: ${target.name} 제압 / ${damage} 피해`,
    effects: [combatEffect(caster, target, "skill", { amount: damage })],
  };
}

function castSisselaSkill(caster, enemies) {
  caster.actionLockRemainingMs = 700;
  caster.actionLockDurationMs = 700;
  caster.status = "channeling";
  skillTimeline.schedule(combatElapsedMs, 700, {
    type: "sissela-liberation",
    caster,
    enemies: enemies.slice(),
    lostHp: Math.max(0, caster.maxHp - caster.hp),
  });
  playSkillVisual?.({ type: "sissela-channel", fromId: caster.id, targetIds: living(enemies).map((unit) => unit.id) });
  return {
    message: `${caster.name} 모두 해방이에요: 0.7초 정신집중`,
    effects: [{ from: caster.id, to: caster.id, type: "shield", kind: "magic", value: { amount: 1 } }],
  };
}

function resolveSisselaSkill(caster, enemies, storedLostHp = 0) {
  const lostHp = Math.max(0, storedLostHp, caster.maxHp - caster.hp);
  const targets = living(enemies);
  let total = 0;
  const effects = [];
  for (const target of targets) {
    const damage = dealSkillDamage(caster, target, caster.skillAmp * 0.58 + lostHp * 0.11 + 8);
    total += damage;
    effects.push(combatEffect(caster, target, "skill", { amount: damage }));
  }
  return {
    message: `${caster.name} 모두 해방이에요: 전체 ${targets.length}명 ${total} 피해`,
    effects,
  };
}

function castLenoxSkill(caster, enemies) {
  const target = living(enemies).slice().sort((a, b) => distanceBetween(caster, b) - distanceBetween(caster, a) || a.hp - b.hp)[0];
  if (!target) return { message: "", effects: [] };
  const augment = unitAugmentEffect(caster, "lenoxChainSentence");
  const moved = moveNextToUnit(target, caster);
  target.lenoxPulledTarget = true;
  applyStun(target, 2 + (Number(augment?.bindSeconds) || 0) / ((balance.battle.statusTurnMs ?? 500) / 1000));
  if (augment) {
    target.augmentDamageTakenAdd = Math.max(target.augmentDamageTakenAdd || 0, Number(augment.damageTakenAdd) || 0);
    target.augmentLenoxSuppressSeconds = Number(augment.onDeathNearbySuppressSeconds) || 0;
  }
  const damage = dealSkillDamage(caster, target, caster.atk * 0.35 + caster.skillAmp * 1.15 + 6);
  return {
    message: `${caster.name} 날카로운 독니: ${target.name} 끌어오기${moved ? "" : " 실패"} / 기절 / ${damage} 피해`,
    effects: [combatEffect(caster, target, "skill", { amount: damage })],
  };
}

function castMaiSkill(caster) {
  const shield = Math.round(skillOutput(caster, caster.skillAmp * 1.1 + caster.defense * 1.35 + 15));
  caster.shield = (caster.shield || 0) + shield;
  caster.shawlCurtainRemainingMs = Math.max(caster.shawlCurtainRemainingMs || 0, 1800);
  caster.shawlCurtainDurationMs = Math.max(caster.shawlCurtainDurationMs || 0, 1800);
  caster.status = "shielded";
  return {
    message: `${caster.name} 숄 장막: 보호막 ${shield} / 피해 감소`,
    effects: [combatEffect(caster, caster, "shield", { amount: shield })],
  };
}

function castElenaSkill(caster, enemies) {
  const center = pickTarget(caster, enemies);
  if (!center) return { message: "", effects: [] };
  if (distanceBetween(caster, center) > Math.max(unitAttackRange(caster), 2)) {
    const moved = moveToward(caster, center);
    caster.mana = unitMaxMana(caster);
    return { message: moved ? `${caster.name} 죽음의 무도 사거리 접근` : `${caster.name} 대기`, effects: [] };
  }
  const targets = living(enemies).filter((unit) => distanceBetween(center, unit) <= 1);
  let total = 0;
  const effects = [];
  for (const target of targets) {
    const central = target === center;
    const damage = dealSkillDamage(caster, target, caster.atk * 0.35 + caster.skillAmp * (central ? 1.55 : 0.8) + 6);
    total += damage;
    if (central && target.hp > 0) applyStun(target, 2);
    else if (target.hp > 0) applyActionSlow(target, 2);
    effects.push(combatEffect(caster, target, "skill", { amount: damage }));
  }
  playSkillVisual?.({ type: "elena-danse-macabre", fromId: caster.id, targetIds: [center.id, ...targets.filter((unit) => unit !== center).map((unit) => unit.id)] });
  return {
    message: `${caster.name} 죽음의 무도: ${targets.length}명 ${total} 피해 / 중앙 기절`,
    effects,
  };
}

function castPriyaSkill(caster, allies, enemies) {
  caster.actionLockRemainingMs = 800;
  caster.actionLockDurationMs = 800;
  caster.status = "channeling";
  const supportTargets = living(allies);
  const effects = [];
  const augment = unitAugmentEffect(caster, "priyaGrandFinale");
  if (augment) {
    const nearbyAllies = supportTargets.filter((unit) => distanceBetween(caster, unit) <= 2);
    for (const ally of nearbyAllies) {
      const shield = Math.max(1, Math.round(ally.maxHp * (Number(augment.allyShieldHpRatio) || 0)));
      ally.shield = (ally.shield || 0) + shield;
      effects.push(combatEffect(caster, ally, "shield", { amount: shield }));
    }
  }
  skillTimeline.schedule(combatElapsedMs, 800, {
    type: "priya-earth-echo",
    caster,
    enemies: enemies.slice(),
  });
  return {
    message: `${caster.name} 대지의메아리: 0.8초 정신집중`,
    effects,
  };
}

function lineTargetsBetween(caster, target, enemies) {
  const { targets } = shoichiPathTargets(caster, enemies, target);
  return targets.slice().sort((a, b) => distanceBetween(caster, a) - distanceBetween(caster, b));
}

function wideLineTargetsBetween(caster, target, units, radius = 1.05) {
  const start = projectileSlotPoint(unitSlot(caster));
  const end = projectileSlotPoint(unitSlot(target));
  if (!start || !end) return lineTargetsBetween(caster, target, units);
  return living(units)
    .filter((unit) => {
      const point = projectileSlotPoint(unitSlot(unit));
      if (!point) return false;
      const hit = pointSegmentDistance(point, start, end);
      return hit.t >= 0 && hit.t <= 1 && hit.distance <= radius;
    })
    .sort((a, b) => distanceBetween(caster, a) - distanceBetween(caster, b));
}

function firstProjectileHit(caster, intendedTarget, enemies) {
  const pathTargets = lineTargetsBetween(caster, intendedTarget, enemies)
    .filter((unit) => unit.hp > 0)
    .sort((a, b) => distanceBetween(caster, a) - distanceBetween(caster, b));
  return pathTargets[0] || intendedTarget;
}

function projectileSlotPoint(slot) {
  if (!slot) return null;
  return {
    x: slot.x,
    y: slot.y + (slot.x % 2 ? 0.5 : 0),
  };
}

function pointSegmentDistance(point, start, end) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq <= 0.0001) {
    return { distance: Math.hypot(point.x - start.x, point.y - start.y), t: 0 };
  }
  const t = Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSq));
  const closest = {
    x: start.x + dx * t,
    y: start.y + dy * t,
  };
  return {
    distance: Math.hypot(point.x - closest.x, point.y - closest.y),
    t,
  };
}

function firstNarrowProjectileHit(caster, intendedTarget, enemies, radius = 0.24) {
  const startSlot = unitSlot(caster);
  const targetSlot = unitSlot(intendedTarget);
  const start = projectileSlotPoint(startSlot);
  const end = projectileSlotPoint(targetSlot);
  if (!start || !end) return intendedTarget;

  const blockers = living(enemies)
    .filter((unit) => unit !== intendedTarget)
    .map((unit) => {
      const point = projectileSlotPoint(unitSlot(unit));
      if (!point) return null;
      const hit = pointSegmentDistance(point, start, end);
      if (hit.t <= 0.04 || hit.t >= 0.96 || hit.distance > radius) return null;
      return { unit, ...hit };
    })
    .filter(Boolean)
    .sort((a, b) => a.t - b.t || a.distance - b.distance);

  return blockers[0]?.unit || intendedTarget;
}

function pickMarkedOrCurrentTarget(caster, enemies) {
  const marked = living(enemies)
    .filter((unit) => unit.huntMarked)
    .sort((a, b) => compareByDistanceThenHp(caster, a, b))[0];
  return marked || pickTarget(caster, enemies);
}

function castJustynaSkill(caster, enemies) {
  const target = pickMarkedOrCurrentTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  if (distanceBetween(caster, target) > unitAttackRange(caster)) {
    const moved = moveToward(caster, target);
    caster.mana = unitMaxMana(caster);
    return { message: moved ? `${caster.name} 연속 포격 사거리 접근` : `${caster.name} 대기`, effects: [] };
  }
  const targets = lineTargetsBetween(caster, target, enemies);
  const effects = [];
  let total = 0;
  for (let shot = 0; shot < 2; shot += 1) {
    for (const victim of targets.filter((unit) => unit.hp > 0)) {
      const damage = dealSkillDamage(caster, victim, caster.atk * 0.38 + caster.skillAmp * 0.7 + 5);
      total += damage;
      effects.push({ ...combatEffect(caster, victim, "skill", { amount: damage }), kind: "magic", delayMs: shot * 160 });
    }
  }
  playSkillVisual?.({ type: "justyna-laser-barrage", fromId: caster.id, targetIds: [target.id, target.id] });
  return {
    message: `${caster.name} 연속 포격: 교전 대상 ${target.name} 경로 ${targets.length}명 ${total} 피해`,
    effects,
  };
}

function castKatjaSkill(caster, enemies) {
  const targets = backlineTargets(caster, enemies, 3);
  if (!targets.length) return { message: "", effects: [] };
  caster.actionLockRemainingMs = 1000;
  caster.actionLockDurationMs = 1000;
  caster.status = "channeling";
  skillTimeline.schedule(combatElapsedMs, 1000, {
    type: "katja-sniping-start",
    caster,
    targetIds: targets.map((unit) => unit.id),
    enemies: enemies.slice(),
  });
  playSkillVisual?.({ type: "katja-sniping-aim", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return {
    message: `${caster.name} 정밀 조준: 후열 ${targets.length}명 조준 / 1초 정신집중`,
    effects: [{ from: caster.id, to: targets[0].id, type: "skill", kind: "bullet", value: { amount: 0 } }],
  };
}

function emptyVirtualSlot(x, y, movingUnits = []) {
  const index = slotIndexFor("ally", x, y, true);
  if (index < 0) return null;
  const occupant = state.combatGrid?.[index];
  if (occupant && !movingUnits.includes(occupant)) return null;
  return { x, y, index };
}

function escortSlots(caster, target, anchor) {
  const casterFrom = unitSlot(caster);
  const targetFrom = unitSlot(target);
  const anchorSlot = unitSlot(anchor);
  if (!state.combatGrid || !casterFrom || !targetFrom || !anchorSlot) return null;
  const movingUnits = [caster, target];
  const targetDestinations = hexNeighborSteps(anchorSlot.x, anchorSlot.y)
    .map((step) => emptyVirtualSlot(anchorSlot.x + step.x, anchorSlot.y + step.y, movingUnits))
    .filter(Boolean)
    .sort((a, b) => hexDistanceSlots(targetFrom, a) - hexDistanceSlots(targetFrom, b) || b.y - a.y || a.index - b.index);
  for (const targetDestination of targetDestinations) {
    const casterDestination = hexNeighborSteps(targetDestination.x, targetDestination.y)
      .map((step) => emptyVirtualSlot(targetDestination.x + step.x, targetDestination.y + step.y, movingUnits))
      .filter((slot) => slot && slot.index !== targetDestination.index && slot.index !== anchorSlot.index)
      .sort((a, b) => hexDistanceSlots(casterFrom, a) - hexDistanceSlots(casterFrom, b) || b.y - a.y || a.index - b.index)[0];
    if (casterDestination) return { casterFrom, targetFrom, casterDestination, targetDestination };
  }
  return null;
}

function resolveDarkoSkill(caster, grabbedTarget, anchor, enemies, plannedSlots = null) {
  if (!caster || caster.hp <= 0 || !grabbedTarget || grabbedTarget.hp <= 0 || !anchor || anchor.hp <= 0) {
    return { message: "", effects: [] };
  }
  const plannedStillValid = plannedSlots
    && state.combatGrid?.[plannedSlots.casterFrom.index] === caster
    && state.combatGrid?.[plannedSlots.targetFrom.index] === grabbedTarget
    && (!state.combatGrid[plannedSlots.casterDestination.index] || state.combatGrid[plannedSlots.casterDestination.index] === caster)
    && (!state.combatGrid[plannedSlots.targetDestination.index] || state.combatGrid[plannedSlots.targetDestination.index] === grabbedTarget);
  const slots = plannedStillValid ? plannedSlots : escortSlots(caster, grabbedTarget, anchor);
  if (!slots) return { message: `${caster.name} 강제 집행: 이동 공간 없음`, effects: [] };
  state.combatGrid[slots.casterFrom.index] = null;
  state.combatGrid[slots.targetFrom.index] = null;
  state.combatGrid[slots.targetDestination.index] = grabbedTarget;
  state.combatGrid[slots.casterDestination.index] = caster;
  caster.status = "moving";
  grabbedTarget.status = "moving";
  grabbedTarget.focusTargetId = caster.id;
  grabbedTarget.hasPickedOpeningTarget = true;
  renderCombatFrame();
  const targets = living(enemies).filter((unit) => distanceBetween(grabbedTarget, unit) <= 1);
  let total = 0;
  const effects = [];
  for (const target of targets) {
    const damage = dealSkillDamage(caster, target, caster.atk * 0.7 + caster.skillAmp * 0.9 + 10);
    total += damage;
    effects.push({ ...combatEffect(caster, target, "skill", { amount: damage }), kind: "slash" });
  }
  playSkillVisual?.({ type: "darko-forced-impact", fromId: caster.id, targetIds: [grabbedTarget.id, ...targets.filter((unit) => unit !== grabbedTarget).map((unit) => unit.id)] });
  return {
    message: `${caster.name} 강제 집행: ${grabbedTarget.name}을 ${anchor.name} 옆으로 이동 / 주변 ${targets.length}명 ${total} 피해`,
    effects,
  };
}

function explodeSemtexGrenade(target, reason = "timer", grenadeId = null) {
  const grenade = target?.semtexGrenade;
  if (!grenade || grenade.exploded || !state.combatGrid) return { message: "", effects: [] };
  if (grenadeId && grenade.id !== grenadeId) return { message: "", effects: [] };
  grenade.exploded = true;
  target.semtexGrenade = null;
  const caster = grenade.caster;
  const targets = living(state.combatGrid)
    .filter((unit) => unit.side !== caster.side && distanceBetween(target, unit) <= 1);
  const effects = [];
  let total = 0;
  for (const victim of targets) {
    const damage = dealSkillDamage(caster, victim, caster.atk * 0.35 + caster.skillAmp * 0.85 + 8);
    total += damage;
    if (victim.hp > 0) applyRoot(victim, 1);
    effects.push({ ...combatEffect(caster, victim, "skill", { amount: damage }), kind: "explosion" });
  }
  playSkillVisual?.({
    type: "isol-semtex-explosion",
    fromId: caster.id,
    targetIds: [target.id, ...targets.filter((unit) => unit !== target).map((unit) => unit.id)],
  });
  return {
    message: `${caster.name} 셈텍스 유탄 ${reason === "death" ? "사망 폭발" : "폭발"}: ${targets.length}명 ${total} 피해 / 속박`,
    effects,
  };
}

function castIsolSkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  if (distanceBetween(caster, target) > unitAttackRange(caster)) {
    const moved = moveToward(caster, target);
    caster.mana = unitMaxMana(caster);
    return { message: moved ? `${caster.name} 셈텍스 유탄 사거리 접근` : `${caster.name} 대기`, effects: [] };
  }
  const grenadeId = combatId("semtex");
  target.semtexGrenade = {
    id: grenadeId,
    caster,
    attachedAt: combatElapsedMs,
    remainingMs: 2000,
    durationMs: 2000,
    exploded: false,
  };
  playSkillVisual?.({ type: "isol-semtex-throw", fromId: caster.id, targetIds: [target.id] });
  skillTimeline.schedule(combatElapsedMs, 2000, {
    type: "isol-semtex-grenade",
    caster,
    target,
    grenadeId,
  });
  return {
    message: `${caster.name} 셈텍스 유탄: ${target.name}에게 부착 / 2초 뒤 폭발`,
    effects: [],
  };
}

function martinaFastForwardTargets(caster, enemies, impactTarget) {
  const casterSlot = unitSlot(caster);
  const impactSlot = unitSlot(impactTarget);
  if (!casterSlot || !impactSlot) return impactTarget ? [impactTarget] : [];
  const forward = { x: impactSlot.x - casterSlot.x, y: impactSlot.y - casterSlot.y };
  const targets = living(enemies).filter((unit) => {
    if (unit === impactTarget) return true;
    const slot = unitSlot(unit);
    if (!slot || hexDistanceSlots(impactSlot, slot) > 1) return false;
    const away = { x: slot.x - impactSlot.x, y: slot.y - impactSlot.y };
    return away.x * forward.x + away.y * forward.y >= 0;
  });
  return targets
    .sort((a, b) => (a === impactTarget ? -1 : b === impactTarget ? 1 : distanceBetween(impactTarget, a) - distanceBetween(impactTarget, b)))
    .slice(0, 4);
}

function castMartinaSkill(caster, enemies) {
  const intendedTarget = pickTarget(caster, enemies);
  if (!intendedTarget) return { message: "", effects: [] };
  if (distanceBetween(caster, intendedTarget) > unitAttackRange(caster)) {
    const moved = moveToward(caster, intendedTarget);
    caster.mana = unitMaxMana(caster);
    return { message: moved ? `${caster.name} 빨리감기 사거리 접근` : `${caster.name} 대기`, effects: [] };
  }
  const impactTarget = firstProjectileHit(caster, intendedTarget, enemies);
  const targets = martinaFastForwardTargets(caster, enemies, impactTarget);
  const effects = [];
  let total = 0;
  for (const target of targets) {
    const damage = dealSkillDamage(caster, target, caster.atk * 0.55 + caster.skillAmp * 0.9 + 8);
    total += damage;
    effects.push({
      ...combatEffect(caster, target, "skill", { amount: damage, noProjectile: true }),
      kind: "impact",
    });
  }
  playSkillVisual?.({ type: "martina-fast-forward", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return {
    message: `${caster.name} 빨리감기: ${impactTarget.name} 기준 후방 ${targets.length}명 ${total} 피해`,
    effects,
  };
}

function castDarkoSkill(caster, enemies) {
  const grabbedTarget = frontlineTargets(caster, enemies, 1)[0];
  const anchor = backlineTargets(caster, enemies, 1).find((unit) => unit !== grabbedTarget) || grabbedTarget;
  if (!grabbedTarget || !anchor) return { message: "", effects: [] };
  const slots = escortSlots(caster, grabbedTarget, anchor);
  if (!slots) return { message: `${caster.name} 강제 집행: 이동 공간 없음`, effects: [] };
  caster.actionLockRemainingMs = 500;
  caster.actionLockDurationMs = 500;
  caster.status = "channeling";
  skillTimeline.schedule(combatElapsedMs, 500, {
    type: "darko-forced-escort",
    caster,
    grabbedTarget,
    anchor,
    enemies: enemies.slice(),
    slots,
  });
  playSkillVisual?.({ type: "darko-forced-capture", fromId: caster.id, targetIds: [grabbedTarget.id] });
  return {
    message: `${caster.name} 강제 집행: ${grabbedTarget.name} 포획 / 0.5초 후 ${anchor.name} 옆으로 이동`,
    effects: [{
      from: caster.id,
      to: anchor.id,
      type: "darko-escort",
      value: {
        grabbedId: grabbedTarget.id,
        duration: 500,
        casterDestinationIndex: slots.casterDestination.index,
        targetDestinationIndex: slots.targetDestination.index,
      },
    }],
  };
}

function castHazeSkill(caster, enemies) {
  const alive = living(enemies);
  if (!alive.length) return { message: "", effects: [] };
  const farthest = alive.slice().sort((a, b) => distanceBetween(caster, b) - distanceBetween(caster, a) || a.hp - b.hp)[0];
  const targets = lineTargetsBetween(caster, farthest, enemies);
  const effects = [];
  let total = 0;
  for (let shot = 0; shot < 4; shot += 1) {
    for (const target of targets.filter((unit) => unit.hp > 0)) {
      const damage = dealSkillDamage(caster, target, caster.atk * 0.42 + caster.skillAmp * 0.58 + 5);
      total += damage;
      effects.push({ ...combatEffect(caster, target, "skill", { amount: damage }), kind: "bullet", delayMs: shot * 150 });
    }
  }
  playSkillVisual?.({ type: "haze-rocket-launcher", fromId: caster.id, targetIds: [farthest.id] });
  return {
    message: `${caster.name} 로켓 런쳐: ${farthest.name} 조준 / 경로 ${targets.length}명 ${total} 피해`,
    effects,
  };
}

function castChloeSkill(caster, allies) {
  const partner = living(allies)
    .filter((unit) => unit !== caster)
    .sort((a, b) => b.hp - a.hp || b.maxHp - a.maxHp)[0];
  if (!partner) return { message: `${caster.name} 생명 공유: 대상 없음`, effects: [] };
  const duration = 3000;
  const pairId = `${caster.id}-${partner.id}-${combatElapsedMs}`;
  caster.lifeSharePairId = pairId;
  caster.lifeSharePartnerId = partner.id;
  caster.lifeShareRemainingMs = duration;
  caster.lifeShareDurationMs = duration;
  partner.lifeSharePairId = pairId;
  partner.lifeSharePartnerId = caster.id;
  partner.lifeShareRemainingMs = duration;
  partner.lifeShareDurationMs = duration;
  redistributeLifeShare(caster);
  return {
    message: `${caster.name} 생명 공유: ${partner.name}과 3초간 체력 공유`,
    effects: [
      combatEffect(caster, caster, "shield", { amount: 1 }),
      combatEffect(caster, partner, "shield", { amount: 1 }),
    ],
  };
}

function castFioraSkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  if (distanceBetween(caster, target) > unitAttackRange(caster)) {
    const moved = moveToward(caster, target);
    caster.mana = unitMaxMana(caster);
    return { message: moved ? `${caster.name} 찌르기 연계 사거리 접근` : `${caster.name} 대기`, effects: [] };
  }
  let total = 0;
  const effects = [];
  for (let hit = 0; hit < 3 && target.hp > 0; hit += 1) {
    const damage = dealSkillDamage(caster, target, caster.atk * 0.55 + caster.skillAmp * 0.25 + 3);
    total += damage;
    effects.push({ ...combatEffect(caster, target, "skill", { amount: damage }), delayMs: hit * 120 });
  }
  return { message: `${caster.name} 찌르기 연계: ${target.name} ${total} 피해`, effects };
}

function castBerniceSkill(caster, enemies) {
  const target = living(enemies).slice().sort((a, b) => distanceBetween(caster, b) - distanceBetween(caster, a) || a.hp - b.hp)[0];
  if (!target) return { message: "", effects: [] };
  const damage = dealSkillDamage(caster, target, caster.atk * 0.45 + caster.skillAmp * 0.9 + 8);
  if (target.hp > 0) applyRoot(target, 4);
  playSkillVisual?.({ type: "bernice-snare-trap", fromId: caster.id, targetIds: [target.id] });
  return {
    message: `${caster.name} 올가미 덫: ${target.name} ${damage} 피해 / 속박`,
    effects: [combatEffect(caster, target, "skill", { amount: damage })],
  };
}

function castRioSkill(caster, enemies) {
  const target = living(enemies).slice().sort((a, b) => distanceBetween(caster, b) - distanceBetween(caster, a) || a.hp - b.hp)[0];
  if (!target) return { message: "", effects: [] };
  let total = 0;
  const effects = [];
  for (let shot = 0; shot < 2 && target.hp > 0; shot += 1) {
    const damage = dealSkillDamage(caster, target, caster.atk * 0.75 + caster.skillAmp * 0.45);
    total += damage;
    effects.push({ ...combatEffect(caster, target, "skill", { amount: damage }), kind: "arrow", delayMs: shot * 140 });
  }
  playSkillVisual?.({ type: "rio-kaeyumi", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 카에유미: ${target.name} ${total} 피해`, effects };
}

function castCelineSkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  if (distanceBetween(caster, target) > Math.max(unitAttackRange(caster), 2)) {
    const moved = moveToward(caster, target);
    caster.mana = unitMaxMana(caster);
    return { message: moved ? `${caster.name} 플라즈마 폭발 사거리 접근` : `${caster.name} 대기`, effects: [] };
  }
  skillTimeline.schedule(combatElapsedMs, 450, {
    type: "celine-plasma-bomb",
    caster,
    target,
    enemies: enemies.slice(),
  });
  playSkillVisual?.({ type: "celine-plasma-arm", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 플라즈마 폭발: ${target.name}에게 폭탄 설치`, effects: [] };
}

function castTiaSkill(caster, allies, enemies) {
  const center = pickTarget(caster, enemies);
  if (!center) return { message: "", effects: [] };
  const targets = unitsInRange(center, enemies, 1);
  const healTarget = living(allies)
    .slice()
    .sort((a, b) => (a.hp / a.maxHp) - (b.hp / b.maxHp) || (b.maxHp - b.hp) - (a.maxHp - a.hp))[0];
  const effects = [];
  let total = 0;
  for (const target of targets) {
    const damage = dealSkillDamage(caster, target, caster.skillAmp * 0.75 + 8);
    total += damage;
    effects.push({ ...combatEffect(caster, target, "skill", { amount: damage, paintExplosion: true }), kind: "paint-explosion" });
  }
  let heal = 0;
  if (healTarget) {
    heal = applyHeal(healTarget, skillOutput(caster, (caster.skillAmp * 0.9 + 10) * caster.healPower));
    if (heal > 0) effects.push(combatEffect(caster, healTarget, "heal", { amount: heal }));
  }
  playSkillVisual?.({ type: "tia-perfect-drawing", fromId: caster.id, targetIds: [center.id, ...(healTarget ? [healTarget.id] : [])] });
  return { message: `${caster.name} 퍼펙트드로잉: ${targets.length}명 ${total} 피해 / ${heal} 회복`, effects };
}

function castXiukaiSkill(caster, allies) {
  return castShouMealTimeSkill(caster, allies);
}

function castShouMealTimeSkill(caster, allies) {
  const target = lowestHpAllies(allies, 1)[0];
  if (!target) return { message: `${caster.name} 식사시간: 대상 없음`, effects: [] };
  const augment = unitAugmentEffect(caster, "shouBattlefieldChef");
  const castCount = caster.mealTimeCasts || 0;
  const rampAdd = augment ? Number(augment.healStackMultiplyAdd) || 0.08 : 0.25;
  const maxStacks = augment ? Number(augment.maxStacks) || 8 : 99;
  const ramp = 1 + Math.min(castCount, maxStacks) * rampAdd;
  const rawHeal = skillOutput(caster, (caster.skillAmp * 0.9 + 18) * caster.healPower * ramp);
  const beforeMissing = Math.max(0, target.maxHp - target.hp);
  const heal = applyHeal(target, rawHeal);
  let shield = 0;
  if (augment && rawHeal > beforeMissing) {
    shield = Math.max(0, Math.round((rawHeal - beforeMissing) * (Number(augment.overhealShieldRatio) || 0)));
    target.shield = (target.shield || 0) + shield;
  }
  caster.mealTimeCasts = castCount + 1;
  playSkillVisual?.({ type: "xiukai-hot-taste", fromId: caster.id, targetIds: [target.id] });
  const effects = [];
  if (heal > 0) effects.push(combatEffect(caster, target, "heal", { amount: heal }));
  if (shield > 0) effects.push(combatEffect(caster, target, "shield", { amount: shield }));
  return {
    message: `${caster.name} 식사시간: ${target.name} ${heal} 회복${shield ? ` / 보호막 ${shield}` : ""}`,
    effects,
  };
}

function castZahirVayvayastraSkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  const targets = lineTargetsBetween(caster, target, enemies);
  skillTimeline.schedule(combatElapsedMs, 730, {
    type: "zahir-vayvayastra-hit",
    caster,
    targets: targets.slice(),
  });
  playSkillVisual?.({ type: "zahir-vayvayastra", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 바이바야스트라: 회오리 소환`, effects: [] };
}

function resolveZahirVayvayastraSkill(caster, targets) {
  const victims = targets.filter((unit) => unit.hp > 0);
  let total = 0;
  const effects = [];
  for (const unit of victims) {
    const damage = dealSkillDamage(caster, unit, caster.skillAmp * 0.58 + caster.atk * 0.25 + 5);
    total += damage;
    if (unit.hp > 0) applyStunMs(unit, 500);
    effects.push(combatEffect(caster, unit, "skill", { amount: damage }));
  }
  return { message: `${caster.name} 바이바야스트라 적중: ${victims.length}명 ${total} 피해 / 기절`, effects };
}

function castLukeSkill(caster, enemies) {
  const targets = unitsInRange(caster, enemies, 1);
  let total = 0;
  const effects = [];
  for (const target of targets) {
    const damage = dealSkillDamage(caster, target, caster.atk * 0.65 + caster.skillAmp * 0.35 + 5);
    total += damage;
    effects.push(combatEffect(caster, target, "skill", { amount: damage }));
  }
  const missingHp = Math.max(0, caster.maxHp - caster.hp);
  const healCap = caster.maxHp * 0.4;
  const heal = targets.length ? applyHeal(caster, Math.min(healCap, missingHp * Math.min(1, 0.28 * targets.length))) : 0;
  if (heal > 0) effects.push(combatEffect(caster, caster, "heal", { amount: heal }));
  playSkillVisual?.({ type: "luke-obsession", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 강박증: ${targets.length}명 ${total} 피해 / ${heal} 회복`, effects };
}

function castSilviaSkill(caster, allies, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  const enemyTargets = lineTargetsBetween(caster, target, enemies);
  const allyTargets = lineTargetsBetween(caster, target, allies).filter((unit) => unit !== caster);
  const effects = [];
  let total = 0;
  let healTotal = 0;
  for (const unit of enemyTargets) {
    const damage = dealSkillDamage(caster, unit, caster.atk * 0.48 + caster.skillAmp * 0.7 + 5);
    total += damage;
    effects.push({ ...combatEffect(caster, unit, "skill", { amount: damage }), kind: "bullet" });
  }
  for (const ally of allyTargets) {
    const heal = applyHeal(ally, skillOutput(caster, caster.skillAmp * 0.55 + 8));
    healTotal += heal;
    if (heal > 0) effects.push(combatEffect(caster, ally, "heal", { amount: heal }));
  }
  playSkillVisual?.({ type: "silvia-speed-gun", fromId: caster.id, targetIds: [target.id, ...allyTargets.map((unit) => unit.id)] });
  return { message: `${caster.name} 스피드건: 경로 ${enemyTargets.length}명 ${total} 피해 / 아군 ${allyTargets.length}명 ${healTotal} 회복`, effects };
}

function castBiancaSkill(caster, enemies) {
  if (caster.biancaReignUsed) {
    return castRoleSkill(caster, caster.role, [], enemies);
  }
  caster.biancaReignUsed = true;
  moveToCenter(caster);
  const targets = living(enemies);
  let total = 0;
  const effects = [];
  for (const target of targets) {
    const damage = dealSkillDamage(caster, target, caster.skillAmp * 0.72 + 8);
    total += damage;
    effects.push(combatEffect(caster, target, "skill", { amount: damage }));
  }
  skillTimeline.schedule(combatElapsedMs, 2500, {
    type: "bianca-reign-second",
    caster,
    enemies: enemies.slice(),
  });
  playSkillVisual?.({ type: "bianca-reign", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 진조의 군림: 중앙 이동 / 전체 ${targets.length}명 ${total} 피해`, effects };
}

function farthestEnemy(caster, enemies) {
  return living(enemies).slice().sort((a, b) => distanceBetween(caster, b) - distanceBetween(caster, a) || a.hp - b.hp)[0] || null;
}

function lowestHpEnemy(enemies) {
  return living(enemies).slice().sort((a, b) => (a.hp / a.maxHp) - (b.hp / b.maxHp) || a.hp - b.hp)[0] || null;
}

function lowestHpAllies(allies, count) {
  return living(allies)
    .slice()
    .sort((a, b) => (a.hp / a.maxHp) - (b.hp / b.maxHp) || (b.maxHp - b.hp) - (a.maxHp - a.hp))
    .slice(0, count);
}

function targetsAroundUnit(center, enemies, range = 1) {
  return living(enemies).filter((unit) => distanceBetween(center, unit) <= range);
}

function hitTargets(caster, targets, amount, kind = "skill", delayStep = 0) {
  const effects = [];
  let total = 0;
  targets.forEach((target, index) => {
    if (!target || target.hp <= 0) return;
    const damage = dealSkillDamage(caster, target, amount);
    total += damage;
    effects.push({ ...combatEffect(caster, target, "skill", { amount: damage }), kind, delayMs: delayStep * index });
  });
  return { effects, total };
}

function castAlexSkill(caster, enemies) {
  const target = farthestEnemy(caster, enemies);
  if (!target) return { message: "", effects: [] };
  const augment = unitAugmentEffect(caster, "alexFocusedBarrage");
  const targets = targetsAroundUnit(target, enemies, 1);
  const impact = hitTargets(caster, targets, caster.atk * 0.25 + caster.skillAmp * 0.52 + 5, "magic", 45);
  if (augment) {
    const repeat = hitTargets(caster, targets, caster.skillAmp * (Number(augment.repeatHitDamageSkillAmpRatio) || 0), "magic", 45);
    impact.effects.push(...repeat.effects.map((effect) => ({ ...effect, delayMs: (effect.delayMs || 0) + 180 })));
    impact.total += repeat.total;
  }
  for (let tick = 1; tick <= 3; tick += 1) {
    skillTimeline.schedule(combatElapsedMs, tick * 450, {
      type: "alex-precision-bombardment-dot",
      caster,
      center: target,
      enemies: enemies.slice(),
      tick,
    });
  }
  for (let extra = 0; extra < (Number(augment?.extraStrike) || 0); extra += 1) {
    skillTimeline.schedule(combatElapsedMs, 650 + extra * 220, {
      type: "alex-precision-bombardment-dot",
      caster,
      center: target,
      enemies: enemies.slice(),
      tick: 4 + extra,
    });
  }
  playSkillVisual?.({ type: "celine-plasma-bomb", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 정밀폭격: ${targets.length}명 ${impact.total} 피해 / 장판 생성`, effects: impact.effects };
  moveNextToUnit(target, caster);
  target.forcedFocusTargetId = caster.id;
  target.focusTargetId = caster.id;
  const damage = dealSkillDamage(caster, target, caster.atk * 0.35 + caster.skillAmp * 0.9 + 6);
  applyRoot(target, 1);
  playSkillVisual?.({ type: "fate-absorb", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 유인: ${target.name} 끌어오기 / ${damage} 피해`, effects: [combatEffect(caster, target, "skill", { amount: damage })] };
}

function castSuaSkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  const targets = targetsAroundUnit(target, enemies, 1);
  const { effects, total } = hitTargets(caster, targets, caster.atk * 0.55 + caster.skillAmp * 0.75 + 6, "magic", 80);
  for (const unit of targets) applyActionSlow(unit, 1, 0.5);
  playSkillVisual?.({ type: "luke-obsession", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 오딧세이: ${targets.length}명 ${total} 피해 / 지연`, effects };
}

function castLeonSkill(caster, enemies) {
  const target = farthestEnemy(caster, enemies);
  if (!target) return { message: "", effects: [] };
  moveNextToUnit(caster, target);
  const submergeDamage = dealSkillDamage(caster, target, caster.atk * 0.55 + caster.skillAmp * 0.8 + 6);
  if (target.hp > 0) applyStun(target, 1);
  playSkillVisual?.({ type: "cathy-needle", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 잠영: ${target.name} 기습 / ${submergeDamage} 피해 / 기절`, effects: [combatEffect(caster, target, "skill", { amount: submergeDamage })] };
  moveNextToUnit(caster, target);
  const damage = dealSkillDamage(caster, target, caster.atk * 0.55 + caster.skillAmp * 0.8 + 6);
  playSkillVisual?.({ type: "cathy-needle", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 잠영: ${target.name} 기습 / ${damage} 피해`, effects: [combatEffect(caster, target, "skill", { amount: damage })] };
}

function castElevenSkill(caster, enemies) {
  const targets = unitsInRange(caster, enemies, 2);
  for (const target of targets) {
    target.forcedFocusTargetId = caster.id;
    target.focusTargetId = caster.id;
  }
  const shield = Math.max(1, Math.round(skillOutput(caster, caster.skillAmp * 0.85 + caster.defense * 1.2 + 12)));
  caster.shield = (caster.shield || 0) + shield;
  playSkillVisual?.({ type: "hart-peacemaker", fromId: caster.id, targetIds: [caster.id, ...targets.map((unit) => unit.id)] });
  return { message: `${caster.name} 나 불렀어?: ${targets.length}명 도발 / 보호막 ${shield}`, effects: [combatEffect(caster, caster, "shield", { amount: shield })] };
}

function castNickySkill(caster, enemies) {
  caster.nickyCounterReady = 0;
  caster.nickyGuardRemainingMs = 750;
  caster.actionLockRemainingMs = Math.max(caster.actionLockRemainingMs || 0, 750);
  caster.actionLockDurationMs = Math.max(caster.actionLockDurationMs || 0, 750);
  const target = pickTarget(caster, enemies);
  playSkillVisual?.({ type: "sissela-channel", fromId: caster.id, targetIds: target ? [target.id] : [caster.id] });
  return { message: `${caster.name} 가드 카운터: 0.75초 가드`, effects: [] };
}

function castCamiloSkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  const targets = lineTargetsBetween(caster, target, enemies).slice(0, 4);
  const effects = [];
  let total = 0;
  for (const unit of targets) {
    const first = dealSkillDamage(caster, unit, caster.atk * 0.45 + caster.skillAmp * 0.55 + 5);
    const second = unit.hp > 0 ? dealSkillDamage(caster, unit, caster.atk * 0.45 + caster.skillAmp * 0.55 + 5) : 0;
    total += first + second;
    if (unit.hp > 0) applyStun(unit, 1);
    effects.push(combatEffect(caster, unit, "skill", { amount: first }));
    effects.push({ ...combatEffect(caster, unit, "skill", { amount: second }), delayMs: 300 });
  }
  playSkillVisual?.({ type: "shoichi-dagger-ride", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 두엔데: 왕복 ${targets.length}명 ${total} 피해`, effects };
}

function castArdaSkill(caster, allies, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  const enemyTargets = wideLineTargetsBetween(caster, target, enemies);
  const allyTargets = wideLineTargetsBetween(caster, target, allies).filter((unit) => unit !== caster);
  const effects = [];
  let total = 0;
  let healTotal = 0;
  for (const unit of enemyTargets) {
    const damage = dealSkillDamage(caster, unit, caster.skillAmp * 0.78 + 9);
    total += damage;
    effects.push(combatEffect(caster, unit, "skill", { amount: damage }));
  }
  for (const ally of allyTargets) {
    const heal = applyHeal(ally, skillOutput(caster, caster.skillAmp * 0.62 + 10) * caster.healPower);
    healTotal += heal;
    if (heal > 0) effects.push(combatEffect(caster, ally, "heal", { amount: heal }));
  }
  playSkillVisual?.({ type: "silvia-speed-gun", fromId: caster.id, targetIds: [target.id, ...allyTargets.map((unit) => unit.id)] });
  return { message: `${caster.name} 샤마쉬의 두루마리: ${enemyTargets.length}명 ${total} 피해 / ${healTotal} 회복`, effects };
}

function castEchionSkill(caster, enemies) {
  const targets = unitsInFront(caster, enemies, 3);
  const { effects, total } = hitTargets(caster, targets, caster.atk * 0.55 + caster.skillAmp * 0.75 + 7, "magic", 60);
  skillTimeline.schedule(combatElapsedMs, 1000, { type: "echion-viper-stun", caster, targets: targets.slice() });
  playSkillVisual?.({ type: "zahir-vayvayastra", fromId: caster.id, targetIds: targets.map((unit) => unit.id).slice(0, 1) });
  return { message: `${caster.name} 독사의 진노: 전방 ${targets.length}명 ${total} 피해 / 지연 기절`, effects };
}

function castAdinaSkill(caster, enemies) {
  const targets = living(enemies).slice().sort((a, b) => compareByDistanceThenHp(caster, a, b)).slice(0, 3);
  const effects = [];
  let total = 0;
  targets.forEach((target, index) => {
    const damage = dealSkillDamage(caster, target, caster.skillAmp * 0.7 + 8);
    total += damage;
    effects.push({ ...combatEffect(caster, target, "skill", { amount: damage }), kind: "magic", delayMs: index * 90 });
  });
  gainMana(caster, 20);
  return { message: `${caster.name} 트라인 에스펙트: ${targets.length}명 ${total} 피해 / 마나 회복`, effects };
}

function castKarlaSkill(caster, enemies) {
  const target = farthestEnemy(caster, enemies);
  if (!target) return { message: "", effects: [] };
  caster.karlaHarpoonCasts = (caster.karlaHarpoonCasts || 0) + 1;
  const recall = caster.karlaHarpoonCasts % 4 === 0;
  const targets = recall ? lineTargetsBetween(caster, target, enemies) : [target];
  const { effects, total } = hitTargets(caster, targets, caster.atk * (recall ? 0.62 : 0.42) + caster.skillAmp * (recall ? 0.62 : 0.48) + 6, "arrow", 70);
  playSkillVisual?.({ type: "rio-kaeyumi", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 관통 작살: 경로 ${targets.length}명 ${total} 피해${recall ? " / 작살 회수" : ""}`, effects };
}

function castAbigailSkill(caster, enemies) {
  const augment = unitAugmentEffect(caster, "abigailWarpSlash");
  if (augment) {
    const targets = living(enemies)
      .slice()
      .sort((a, b) => {
        const aSlot = unitSlot(a);
        const bSlot = unitSlot(b);
        return (aSlot?.row || 0) - (bSlot?.row || 0) || (aSlot?.col || 0) - (bSlot?.col || 0);
      });
    if (!targets.length) return { message: "", effects: [] };
    const startDelayMs = Math.max(0, Number(augment.startDelayMs) || 180);
    const hitIntervalMs = Math.max(100, Number(augment.hitIntervalMs) || 160);
    const finishDelayMs = Math.max(120, Number(augment.finishDelayMs) || 260);
    const durationMs = startDelayMs + Math.max(0, targets.length - 1) * hitIntervalMs + finishDelayMs;

    for (const unit of living(state.combatGrid || [])) {
      unit.timeStopRemainingMs = Math.max(unit.timeStopRemainingMs || 0, durationMs);
      unit.timeStopDurationMs = Math.max(unit.timeStopDurationMs || 0, durationMs);
    }
    caster.warpVisualRemainingMs = Math.max(caster.warpVisualRemainingMs || 0, durationMs);

    targets.forEach((target, index) => {
      cinematicTimeline.schedule(cinematicElapsedMs, startDelayMs + index * hitIntervalMs, {
        type: "abigail-warp-slash-hit",
        caster,
        target,
        augment,
        hitIndex: index,
        hitCount: targets.length,
      });
    });
    playSkillVisual?.({
      type: "abigail-warp-slash",
      fromId: caster.id,
      targetIds: targets.map((unit) => unit.id),
      durationMs,
    });
    return {
      skillName: "워프 슬래시",
      message: `${caster.name} 워프 슬래시: 시간 정지 / ${targets.length}명 추적`,
      effects: [{
        from: caster.id,
        to: targets[0].id,
        type: "abigail-warp",
        kind: "abigail-warp",
        value: { duration: durationMs, targetIds: targets.map((unit) => unit.id) },
      }],
    };
  }
  const targets = unitsInRange(caster, enemies, 3);
  const effects = [];
  let total = 0;
  for (let hit = 0; hit < 2; hit += 1) {
    for (const target of targets.filter((unit) => unit.hp > 0)) {
      const damage = dealSkillDamage(caster, target, caster.atk * 0.52 + caster.skillAmp * 0.35 + 5);
      total += damage;
      effects.push({ ...combatEffect(caster, target, "skill", { amount: damage }), kind: "slash", delayMs: hit * 160 });
    }
  }
  playSkillVisual?.({ type: "luke-obsession", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 호라이즌 클리브: 주변 3칸 ${targets.length}명 2회 ${total} 피해`, effects };
}

function castKennethSkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  const targets = targetsAroundUnit(target, enemies, 1);
  const { effects, total } = hitTargets(caster, targets, caster.atk * 0.7 + caster.skillAmp * 0.85 + 8, "magic", 60);
  const heal = applyHeal(caster, total * 0.2);
  if (heal > 0) effects.push(combatEffect(caster, caster, "heal", { amount: heal }));
  playSkillVisual?.({ type: "xiukai-flame", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 화염 분쇄: ${targets.length}명 ${total} 피해 / ${heal} 회복`, effects };
}

function castCharlotteSkill(caster, allies) {
  const targets = unitsInRange(caster, allies, 1);
  if (!targets.includes(caster)) targets.unshift(caster);
  for (const target of targets) {
    target.immuneRemainingMs = Math.max(target.immuneRemainingMs || 0, 2000);
    target.immuneDurationMs = Math.max(target.immuneDurationMs || 0, 2000);
    target.status = "immune";
  }
  caster.manaLockRemainingMs = Math.max(caster.manaLockRemainingMs || 0, 2000);
  caster.manaLockDurationMs = Math.max(caster.manaLockDurationMs || 0, 2000);
  playSkillVisual?.({ type: "hart-peacemaker", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 기적 실현: ${targets.length}명 2초 무적`, effects: targets.map((unit) => combatEffect(caster, unit, "shield", { amount: 1 })) };
}

function castEstelleSkill(caster, enemies) {
  caster.shieldDefenseRemainingMs = 3000;
  caster.shieldDefenseDurationMs = 3000;
  caster.status = "shielded";
  const targets = unitsInFront(caster, enemies, 4);
  for (const target of targets) {
    target.forcedFocusTargetId = caster.id;
    target.focusTargetId = caster.id;
  }
  playSkillVisual?.({ type: "hart-peacemaker", fromId: caster.id, targetIds: [caster.id, ...targets.map((unit) => unit.id)] });
  return {
    message: `${caster.name} 방패방어: 3초간 전방 공격 유도 / 받는 피해 60% 감소 / 마나 회복 중지`,
    effects: [combatEffect(caster, caster, "shield", { amount: 1 })],
  };
}

function castAlonsoSkill(caster, enemies) {
  const waveTargets = unitsInFront(caster, enemies, 3);
  const waveEffects = [];
  let waveTotal = 0;
  const hitCounts = new Map();
  for (let wave = 0; wave < 5; wave += 1) {
    for (const target of waveTargets.filter((unit) => unit.hp > 0)) {
      const damage = dealSkillDamage(caster, target, caster.atk * 0.16 + caster.defense * 0.42 + 3);
      waveTotal += damage;
      hitCounts.set(target.id, (hitCounts.get(target.id) || 0) + 1);
      waveEffects.push({ ...combatEffect(caster, target, "skill", { amount: damage, wave: wave + 1 }), kind: "magic", delayMs: wave * 95 });
    }
  }
  const stunned = waveTargets.filter((target) => target.hp > 0 && (hitCounts.get(target.id) || 0) >= 3);
  for (const target of stunned) applyStun(target, 1);
  playSkillVisual?.({ type: "rio-kaeyumi", fromId: caster.id, targetIds: waveTargets.map((unit) => unit.id) });
  return { message: `${caster.name} 바운싱실드: 전방 ${waveTargets.length}명 5파동 ${waveTotal} 피해 / ${stunned.length}명 기절`, effects: waveEffects };
  const targets = living(enemies).slice().sort((a, b) => compareByDistanceThenHp(caster, a, b)).slice(0, 3);
  const effects = [];
  let total = 0;
  for (const target of targets) {
    const damage = dealSkillDamage(caster, target, caster.atk * 0.35 + caster.defense * 1.1 + 6);
    total += damage;
    applyStun(target, 1);
    effects.push(combatEffect(caster, target, "skill", { amount: damage }));
  }
  playSkillVisual?.({ type: "rio-kaeyumi", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 바운싱실드: ${targets.length}명 ${total} 피해 / 기절`, effects };
}

function castMirkaSkill(caster, enemies) {
  const targets = unitsInRange(caster, enemies, 1);
  const effects = [];
  let total = 0;
  for (const target of targets) {
    const damage = dealSkillDamage(caster, target, caster.skillAmp * 0.8 + caster.defense * 1.2 + 8);
    total += damage;
    knockBack(target, caster, 1);
    effects.push(combatEffect(caster, target, "skill", { amount: damage }));
  }
  const shield = grantTimedShield(caster, "mirkaShield", skillOutput(caster, caster.skillAmp + caster.defense * 1.5), 1500);
  effects.push(combatEffect(caster, caster, "shield", { amount: shield }));
  playSkillVisual?.({ type: "sissela-liberation", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 리펄스배리어: ${targets.length}명 ${total} 피해 / 보호막 ${shield}`, effects };
}

function castBihyungSkill(caster, allies) {
  caster.bihyungEnhancedAttacks = 2;
  playSkillVisual?.({ type: "luke-obsession", fromId: caster.id, targetIds: [caster.id] });
  return {
    message: `${caster.name} 뚝딱!: 다음 평타 2회 강화 / 2회째 전방 180도 타격`,
    effects: [combatEffect(caster, caster, "shield", { amount: 1 })],
  };
  const targets = lowestHpAllies(allies, 2);
  const effects = [];
  let total = 0;
  for (const target of targets) {
    const amount = Math.round(skillOutput(caster, caster.skillAmp * 0.8 + caster.defense * 0.8 + 12) * caster.healPower);
    const heal = applyHeal(target, amount * 0.45);
    const shield = Math.max(1, amount);
    target.shield = (target.shield || 0) + shield;
    total += heal + shield;
    if (heal > 0) effects.push(combatEffect(caster, target, "heal", { amount: heal }));
    effects.push(combatEffect(caster, target, "shield", { amount: shield }));
  }
  playSkillVisual?.({ type: "leni-carrot-bazooka", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 뚝딱!: ${targets.length}명 회복/보호 ${total}`, effects };
}

function castGarnetSkill(caster, enemies) {
  const target = lowestHpEnemy(enemies);
  if (!target) return { message: "", effects: [] };
  target.garnetIronMaiden = {
    casterId: caster.id,
    casterName: caster.name,
    remainingMs: 1500,
    durationMs: 1500,
    executeHpRatio: 0.22,
  };
  const ironDamage = dealSkillDamage(caster, target, caster.atk * 0.25 + caster.skillAmp * 1.05 + caster.defense * 0.75);
  playSkillVisual?.({ type: "fate-absorb", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 아이언메이든: ${target.name} 표식 1.5초 / ${ironDamage} 피해 / 저체력 처형`, effects: [combatEffect(caster, target, "skill", { amount: ironDamage })] };
  applyStun(target, 2);
  const damage = dealSkillDamage(caster, target, caster.atk * 0.35 + caster.skillAmp * 1.2 + caster.defense * 0.8);
  playSkillVisual?.({ type: "fate-absorb", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 아이언메이든: ${target.name} 제압 / ${damage} 피해`, effects: [combatEffect(caster, target, "skill", { amount: damage })] };
}

function castAidenSkill(caster, enemies) {
  const target = farthestEnemy(caster, enemies);
  if (!target) return { message: "", effects: [] };
  const targets = lineTargetsBetween(caster, target, enemies);
  const { effects, total } = hitTargets(caster, targets, caster.atk * 0.6 + caster.skillAmp * 0.85 + 7, "magic", 50);
  moveNextToUnit(caster, target);
  playSkillVisual?.({ type: "shoichi-dagger-ride", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 라이드더라이트닝!: 경로 ${targets.length}명 ${total} 피해`, effects };
}

function castHisuiSkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  if (distanceBetween(caster, target) > 2) {
    const moved = moveToward(caster, target);
    caster.mana = unitMaxMana(caster);
    return { message: moved ? `${caster.name} 츠바메가에시 사거리 접근` : `${caster.name} 대기`, effects: [] };
  }
  const targets = unitsInFront(caster, enemies, 2);
  if (!targets.includes(target) && distanceBetween(caster, target) <= 2) targets.push(target);
  const effects = [];
  let total = 0;
  let executed = 0;
  for (let hit = 0; hit < 3; hit += 1) {
    for (const victim of targets.filter((unit) => unit.hp > 0)) {
      const damage = dealSkillDamage(caster, victim, caster.atk * 0.36 + caster.skillAmp * 0.48 + 5);
      total += damage;
      effects.push({ ...combatEffect(caster, victim, "skill", { amount: damage }), kind: "slash", delayMs: hit * 110 });
    }
  }
  for (const victim of targets.filter((unit) => unit.hp > 0 && unit.hp / unit.maxHp <= 0.08)) {
    const executeDamage = dealDamage(caster, victim, victim.hp, { fixed: true });
    if (executeDamage > 0) {
      total += executeDamage;
      executed += 1;
      effects.push(combatEffect(caster, victim, "skill", { amount: executeDamage, fixed: true, extra: true }));
    }
  }
  playSkillVisual?.({ type: "hisui-tsubame-gaeshi", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return {
    message: `${caster.name} 츠바메가에시: 전방 ${targets.length}명 ${total} 피해${executed ? ` / ${executed}명 처형` : ""}`,
    effects,
  };
}

function castFelixSkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  const effects = [];
  let total = 0;
  for (let hit = 0; hit < 3; hit += 1) {
    const damage = target.hp > 0 ? dealSkillDamage(caster, target, caster.atk * 0.45 + caster.skillAmp * 0.35 + 3) : 0;
    total += damage;
    effects.push({ ...combatEffect(caster, target, "skill", { amount: damage }), kind: "slash", delayMs: hit * 100 });
  }
  playSkillVisual?.({ type: "cathy-needle", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 연계 창술: ${target.name} ${total} 피해`, effects };
}

function castPioloSkill(caster, enemies) {
  const flurryTargets = unitsInRange(caster, enemies, 1);
  const flurryEffects = [];
  let flurryTotal = 0;
  for (let hit = 0; hit < 4; hit += 1) {
    for (const target of flurryTargets.filter((unit) => unit.hp > 0)) {
      const damage = dealSkillDamage(caster, target, caster.atk * 0.26 + caster.skillAmp * 0.28 + 3);
      flurryTotal += damage;
      flurryEffects.push({ ...combatEffect(caster, target, "skill", { amount: damage }), kind: "slash", delayMs: hit * 85 });
    }
  }
  playSkillVisual?.({ type: "luke-obsession", fromId: caster.id, targetIds: flurryTargets.map((unit) => unit.id) });
  return { message: `${caster.name} 쌍절난격: 주위 ${flurryTargets.length}명 4연타 / ${flurryTotal} 피해`, effects: flurryEffects };
  const targets = unitsInRange(caster, enemies, 1).slice(0, 2);
  const effects = [];
  let total = 0;
  for (let hit = 0; hit < 2; hit += 1) {
    for (const target of targets.filter((unit) => unit.hp > 0)) {
      const damage = dealSkillDamage(caster, target, caster.atk * 0.45 + caster.skillAmp * 0.45 + 4);
      total += damage;
      effects.push({ ...combatEffect(caster, target, "skill", { amount: damage }), kind: "slash", delayMs: hit * 120 });
    }
  }
  playSkillVisual?.({ type: "luke-obsession", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 쌍절난격: ${targets.length}명 ${total} 피해`, effects };
}

function castDebiMarleneSkill(caster, enemies) {
  const primary = pickTarget(caster, enemies);
  const farthest = farthestEnemy(caster, enemies);
  const targets = [...new Set([primary, farthest].filter(Boolean))];
  const { effects, total } = hitTargets(caster, targets, caster.atk * 0.65 + caster.skillAmp * 0.7 + 8, "slash", 130);
  playSkillVisual?.({ type: "aya-double-burst", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 트윈즈러시: ${targets.length}명 ${total} 피해`, effects };
}

function castSeresSkill(caster, allies) {
  const targets = unitsInRange(caster, allies, 2);
  const amount = skillOutput(caster, caster.maxHp * 0.15 + caster.skillAmp * 0.65 + 8);
  const effects = targets.map((target) => {
    const shield = grantTimedShield(target, "seresShield", amount, 2500);
    return combatEffect(caster, target, "shield", { amount: shield });
  });
  playSkillVisual?.({ type: "hart-peacemaker", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 빛에게 바치는 맹세: ${targets.length}명 보호막`, effects };
}

function castCraverSkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  const targets = targetsAroundUnit(target, enemies, 1);
  const effects = [];
  let stunned = 0;
  for (const enemy of targets) {
    const damage = dealSkillDamage(caster, enemy, caster.atk * 0.45 + caster.skillAmp * 0.9 + 8);
    effects.push({ ...combatEffect(caster, enemy, "skill", { amount: damage }), kind: "impact" });
    if (damage <= 0 || enemy.hp <= 0) continue;
    applyStunMs(enemy, 650);
    stunned++;
  }
  playSkillVisual?.({ type: "sissela-liberation", fromId: target.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 백플립: ${targets.length}명 타격 / ${stunned}명 행동 불가`, effects };
}

function castLuciaSkill(caster, enemies) {
  const target = farthestEnemy(caster, enemies);
  if (!target) return { message: "", effects: [] };
  const targets = wideLineTargetsBetween(caster, target, enemies, 0.65);
  const effects = [];
  let marked = 0;
  caster.luciaCrystalTargets ||= new Set();
  for (const enemy of targets) {
    const damage = dealSkillDamage(caster, enemy, caster.skillAmp * 1.35 + 14);
    effects.push({ ...combatEffect(caster, enemy, "skill", { amount: damage }), kind: "arrow" });
    if (damage <= 0 || enemy.hp <= 0) continue;
    if (caster.luciaCrystalTargets.has(enemy.id)) applyStunMs(enemy, 800);
    caster.luciaCrystalTargets.add(enemy.id);
    marked++;
  }
  playSkillVisual?.({ type: "martina-fast-forward", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 총사의 예법: ${targets.length}명 타격 / 수정 ${marked}명`, effects };
}

function castTheodoreSkill(caster, allies) {
  const targets = lowestHpAllies(allies, 3);
  const effects = [];
  let total = 0;
  for (const target of targets) {
    const heal = applyHeal(target, skillOutput(caster, caster.skillAmp * 0.65 + 10) * caster.healPower);
    const shield = grantTimedShield(target, "theodoreShield", skillOutput(caster, caster.skillAmp * 0.28 + 6), 1500);
    total += heal + shield;
    if (heal > 0) effects.push(combatEffect(caster, target, "heal", { amount: heal }));
    effects.push(combatEffect(caster, target, "shield", { amount: shield }));
  }
  playSkillVisual?.({ type: "priya-earth-echo", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 에너지 필드: ${targets.length}명 회복/보호 ${total}`, effects };
}

function castJohannSkill(caster, allies) {
  const targets = unitsInRange(caster, allies, 2);
  if (!targets.includes(caster)) targets.unshift(caster);
  const effects = [];
  let total = 0;
  for (const target of targets) {
    const heal = applyHeal(target, skillOutput(caster, caster.skillAmp * 0.55 + 12) * caster.healPower);
    const shield = Math.max(1, Math.round(skillOutput(caster, caster.skillAmp * 0.35 + 8)));
    target.shield = (target.shield || 0) + shield;
    target.sanctuaryRemainingMs = Math.max(target.sanctuaryRemainingMs || 0, 1000);
    total += heal + shield;
    if (heal > 0) effects.push(combatEffect(caster, target, "heal", { amount: heal }));
    effects.push(combatEffect(caster, target, "shield", { amount: shield }));
  }
  playSkillVisual?.({ type: "hart-peacemaker", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 구원의 성역: ${targets.length}명 회복/보호 ${total}`, effects };
}

function castEmmaSkill(caster, enemies) {
  const target = lowestHpEnemy(enemies);
  if (!target) return { message: "", effects: [] };
  applyRoot(target, 2);
  const damage = dealSkillDamage(caster, target, caster.skillAmp * 0.95 + 10);
  playSkillVisual?.({ type: "sissela-channel", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 마술 모자: ${target.name} ${damage} 피해 / 속박`, effects: [combatEffect(caster, target, "skill", { amount: damage })] };
}

function castDanielSkill(caster, enemies) {
  const target = lowestHpEnemy(enemies);
  if (!target) return { message: "", effects: [] };
  moveNextToUnit(caster, target);
  const damage = dealSkillDamage(caster, target, caster.atk * 0.9 + caster.skillAmp * 0.75 + 10);
  if (target.hp <= 0) gainMana(caster, 50);
  playSkillVisual?.({ type: "shoichi-dagger-ride", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 역작: ${target.name} ${damage} 피해${target.hp <= 0 ? " / 마나 회수" : ""}`, effects: [combatEffect(caster, target, "skill", { amount: damage })] };
}

function castXuelinSkill(caster, enemies) {
  const targets = unitsInRange(caster, enemies, 1);
  const { effects, total } = hitTargets(caster, targets, caster.atk * 0.7 + caster.skillAmp * 0.65 + 7, "slash", 50);
  playSkillVisual?.({ type: "luke-obsession", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 만검귀종: ${targets.length}명 ${total} 피해`, effects };
}

function castIremSkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  const effects = [];
  let total = 0;
  for (let hit = 0; hit < 2; hit += 1) {
    const damage = target.hp > 0 ? dealSkillDamage(caster, target, caster.atk * 0.45 + caster.skillAmp * 0.55 + 4) : 0;
    total += damage;
    effects.push({ ...combatEffect(caster, target, "skill", { amount: damage }), kind: "slash", delayMs: hit * 120 });
  }
  playSkillVisual?.({ type: "nadine-wolf", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 냥냥펀치: ${target.name} ${total} 피해`, effects };
}

function castJanSkill(caster, enemies) {
  const target = pickTarget(caster, enemies);
  if (!target) return { message: "", effects: [] };
  const augment = unitAugmentEffect(caster, "yanRingDomination");
  const effects = [];
  let total = 0;
  const hits = Math.max(1, Number(augment?.comboHits) || 4);
  for (let hit = 0; hit < hits; hit += 1) {
    const damage = target.hp > 0 ? dealSkillDamage(caster, target, caster.atk * (augment ? Number(augment.bonusAtkRatio) || 1 : 0.35) + caster.skillAmp * 0.35 + 3) : 0;
    total += damage;
    effects.push({ ...combatEffect(caster, target, "skill", { amount: damage }), kind: "slash", delayMs: hit * 80 });
  }
  if (target.hp > 0) applyStunMs(target, augment ? (Number(augment.stunSeconds) || 0.6) * 1000 : durationFromTurns(1));
  playSkillVisual?.({ type: "rozzi-double-shot", fromId: caster.id, targetIds: [target.id] });
  return { message: `${caster.name} 쿼드라곤: ${target.name} ${total} 피해 / 기절`, effects };
}

function castCoralineSkill(caster, enemies) {
  caster.coralineCastMode = caster.coralineCastMode === "shield" ? "damage" : "shield";
  const target = pickTarget(caster, enemies);
  if (caster.coralineCastMode === "damage") {
    if (!target) return { message: "", effects: [] };
    const damage = dealSkillDamage(caster, target, caster.skillAmp * 1.18 + caster.atk * 0.28 + 10);
    playSkillVisual?.({ type: "bianca-reign", fromId: caster.id, targetIds: [target.id] });
    return {
      message: `${caster.name} 흑백의거울상: 추가 피해 투사체 / ${target.name} ${damage} 피해`,
      effects: [combatEffect(caster, target, "skill", { amount: damage })],
    };
  }
  const mirrorShield = Math.max(1, Math.round(skillOutput(caster, caster.skillAmp * 1.3 + caster.defense * 1.2 + 18)));
  caster.shield = (caster.shield || 0) + mirrorShield;
  playSkillVisual?.({ type: "hart-peacemaker", fromId: caster.id, targetIds: [caster.id] });
  return {
    message: `${caster.name} 흑백의거울상: 보호막 투사체 / 보호막 ${mirrorShield}`,
    effects: [combatEffect(caster, caster, "shield", { amount: mirrorShield })],
  };
  const targets = living(enemies).slice().sort((a, b) => compareByDistanceThenHp(caster, a, b)).slice(0, 4);
  const { effects, total } = hitTargets(caster, targets, caster.skillAmp * 0.72 + 9, "magic", 80);
  const shield = Math.max(1, Math.round(total * 0.25));
  caster.shield = (caster.shield || 0) + shield;
  effects.push(combatEffect(caster, caster, "shield", { amount: shield }));
  playSkillVisual?.({ type: "bianca-reign", fromId: caster.id, targetIds: targets.map((unit) => unit.id) });
  return { message: `${caster.name} 흑백의거울상: ${targets.length}명 ${total} 피해 / 보호막 ${shield}`, effects };
}

function resolveSkillTimelineEvents(elapsedMs, timeline = skillTimeline) {
  const effects = [];
  const messages = [];
  for (const event of timeline.takeDue(elapsedMs)) {
    const effectStart = effects.length;
    try {
    if (event.type === "yuki-final-bloom") {
      const targets = event.targets.filter((unit) => unit.hp > 0);
      let total = 0;
      for (const target of targets) {
        const damage = dealSkillDamage(event.caster, target, event.fixedDamage, { fixed: true });
        total += damage;
        effects.push(combatEffect(event.caster, target, "skill", { amount: damage, fixed: true, timeline: "yuki-bloom" }));
      }
      playSkillVisual?.({ type: "yuki-bloom", fromId: event.caster.id, targetIds: targets.map((unit) => unit.id) });
      messages.push(`${event.caster.name} 화무십일홍 개화: ${targets.length}명 ${total} 고정 피해`);
      continue;
    }
    if (event.type === "abigail-warp-slash-hit") {
      if (!event.caster || event.caster.hp <= 0 || !event.target || event.target.hp <= 0) continue;
      const baseDamage = event.caster.atk * (Number(event.augment?.atkRatio) || 0)
        + event.caster.skillAmp * (Number(event.augment?.skillAmpRatio) || 0)
        + (Number(event.augment?.flatDamage) || 0);
      const critical = event.augment?.canCrit !== false && random() < Math.max(0, event.caster.critChance || 0);
      const bossMultiplier = event.target.boss
        ? Number(event.augment?.bossDamageMultiplier) || 1
        : 1;
      const damage = dealDamage(
        event.caster,
        event.target,
        skillOutput(event.caster, baseDamage) * bossMultiplier * (critical ? (event.caster.critDamage || 1.5) : 1)
      );
      effects.push({
        ...combatEffect(event.caster, event.target, "skill", { amount: damage, critical, noProjectile: true }),
        kind: "slash",
      });
      messages.push(`${event.caster.name} 워프 슬래시 ${event.hitIndex + 1}/${event.hitCount}: ${event.target.name} ${damage}${critical ? " 치명타" : ""}`);
      continue;
    }
    if (event.type === "shoichi-seven-elixir-hit") {
      if (!event.caster || event.caster.hp <= 0) continue;
      const targets = event.targets.filter((unit) => unit.hp > 0);
      const finalHit = event.hitIndex === event.hitCount - 1;
      let total = 0;
      for (const target of targets) {
        const baseDamage = event.caster.atk * (finalHit
          ? Number(event.augment?.finalDamageAtkRatio) || 0
          : Number(event.augment?.pathDamageAtkRatio) || 0)
          + event.caster.skillAmp * (finalHit
            ? Number(event.augment?.finalDamageSkillAmpRatio) || 0
            : Number(event.augment?.pathDamageSkillAmpRatio) || 0);
        const amount = target.boss
          ? baseDamage * (Number(event.augment?.bossDamageMultiplier) || 1)
          : baseDamage;
        const critical = event.augment?.canCrit !== false
          && random() < Math.max(0, event.caster.critChance || 0);
        const damage = dealDamage(
          event.caster,
          target,
          skillOutput(event.caster, amount) * (critical ? (event.caster.critDamage || 1.5) : 1)
        );
        total += damage;
        effects.push({
          ...combatEffect(event.caster, target, "skill", { amount: damage, critical, extra: true, noProjectile: true }),
          kind: "slash",
        });
      }
      messages.push(`${event.caster.name} 7단비약 ${event.hitIndex + 1}/${event.hitCount}: ${targets.length}명 ${total} 피해`);
      continue;
    }
    if (event.type === "hart-peacemaker-heal") {
      const targets = event.targets.filter((unit) => unit.hp > 0);
      let total = 0;
      for (const target of targets) {
        const heal = applyHeal(target, event.healAmount);
        total += heal;
        if (heal > 0) effects.push(combatEffect(event.caster, target, "heal", { amount: heal }));
      }
      messages.push(`${event.caster.name} 피스메이커 회복: ${targets.length}명 ${total} 회복`);
      continue;
    }
    if (event.type === "zahir-vayvayastra-hit") {
      const result = resolveZahirVayvayastraSkill(event.caster, event.targets);
      if (result.message) messages.push(result.message);
      effects.push(...result.effects);
      continue;
    }
    if (event.type === "katja-sniping-start") {
      if (!event.caster || event.caster.hp <= 0) {
        messages.push("카티야 정밀 조준: 시전자 없음");
        continue;
      }
      const currentEnemies = state.combatGrid
        ? state.combatGrid.filter((unit) => unit?.side && unit.side !== event.caster.side)
        : Array.isArray(event.enemies) ? event.enemies : [];
      const targetIds = Array.isArray(event.targetIds) ? event.targetIds : [];
      const intendedTargets = targetIds
        .map((id) => currentEnemies.find((unit) => unit.id === id) || event.enemies?.find?.((unit) => unit.id === id))
        .filter((unit) => unit?.hp > 0);
      const visualTargets = [];
      const hitTargets = [];
      let total = 0;
      for (const intendedTarget of intendedTargets) {
        const target = firstNarrowProjectileHit(event.caster, intendedTarget, currentEnemies);
        if (!target || target.hp <= 0) continue;
        const damage = dealSkillDamage(event.caster, target, event.caster.atk * 0.55 + event.caster.skillAmp * 0.95 + 8);
        total += damage;
        visualTargets.push(intendedTarget);
        hitTargets.push(target);
        effects.push({ ...combatEffect(event.caster, target, "skill", { amount: damage, noProjectile: true }), kind: "bullet" });
      }
      if (visualTargets.length) {
        playSkillVisual?.({
          type: "katja-sniping-shot",
          fromId: event.caster.id,
          targetIds: visualTargets.map((unit) => unit.id),
          impactTargetIds: hitTargets.map((unit) => unit.id),
        });
      }
      messages.push(`${event.caster.name} 정밀 조준: 탄환 ${visualTargets.length}발 ${total} 피해`);
      continue;
    }
    if (event.type === "darko-forced-escort") {
      const result = resolveDarkoSkill(event.caster, event.grabbedTarget, event.anchor, event.enemies, event.slots);
      if (result.message) messages.push(result.message);
      effects.push(...result.effects);
      continue;
    }
    if (event.type === "isol-semtex-grenade") {
      const result = explodeSemtexGrenade(event.target, "timer", event.grenadeId);
      if (result.message) messages.push(result.message);
      effects.push(...result.effects);
      continue;
    }
    if (event.type === "priya-earth-echo") {
      const targets = living(event.enemies);
      const augment = unitAugmentEffect(event.caster, "priyaGrandFinale");
      let total = 0;
      for (const target of targets) {
        const damage = dealSkillDamage(event.caster, target, event.caster.skillAmp * 0.75 + 9);
        total += damage;
        if (target.hp > 0) applyStunMs(target, 1600 + (Number(augment?.edgeStunAddSeconds) || 0) * 1000);
        effects.push(combatEffect(event.caster, target, "skill", { amount: damage }));
      }
      playSkillVisual?.({ type: "priya-earth-echo", fromId: event.caster.id, targetIds: targets.map((unit) => unit.id) });
      messages.push(`${event.caster.name} 대지의메아리: ${targets.length}명 ${total} 피해 / 기절`);
      continue;
    }
    if (event.type === "sissela-liberation") {
      const result = resolveSisselaSkill(event.caster, event.enemies, event.lostHp);
      messages.push(result.message);
      effects.push(...result.effects);
      playSkillVisual?.({ type: "sissela-liberation", fromId: event.caster.id, targetIds: living(event.enemies).map((unit) => unit.id) });
      continue;
    }
    if (event.type === "alex-precision-bombardment-dot") {
      const targets = unitsInRange(event.center, event.enemies, 1);
      let total = 0;
      for (const target of targets) {
        const damage = dealSkillDamage(event.caster, target, event.caster.atk * 0.12 + event.caster.skillAmp * 0.28 + 3);
        total += damage;
        effects.push({ ...combatEffect(event.caster, target, "skill", { amount: damage, dot: true }), kind: "magic" });
      }
      playSkillVisual?.({ type: "celine-plasma-bomb", fromId: event.caster.id, targetIds: targets.map((unit) => unit.id) });
      messages.push(`${event.caster.name} 정밀폭격 장판: ${targets.length}명 ${total} 피해`);
      continue;
    }
    if (event.type === "celine-plasma-bomb") {
      const targets = unitsInRange(event.target, event.enemies, 1);
      let total = 0;
      for (const target of targets) {
        const damage = dealSkillDamage(event.caster, target, event.caster.skillAmp * 1.25 + 10);
        total += damage;
        effects.push({ ...combatEffect(event.caster, target, "skill", { amount: damage, fixed: false }), kind: "paint-explosion" });
      }
      playSkillVisual?.({ type: "celine-plasma-bomb", fromId: event.caster.id, targetIds: targets.map((unit) => unit.id) });
      messages.push(`${event.caster.name} 플라즈마 폭발: ${targets.length}명 ${total} 피해`);
      continue;
    }
    if (event.type === "bianca-reign-second") {
      const targets = living(event.enemies);
      let total = 0;
      for (const target of targets) {
        const damage = dealSkillDamage(event.caster, target, event.caster.skillAmp * 0.88 + 12);
        total += damage;
        effects.push(combatEffect(event.caster, target, "skill", { amount: damage }));
      }
      playSkillVisual?.({ type: "bianca-reign", fromId: event.caster.id, targetIds: targets.map((unit) => unit.id) });
      messages.push(`${event.caster.name} 진조의 군림 재격발: ${targets.length}명 ${total} 피해`);
      continue;
    }
    if (event.type === "echion-viper-stun") {
      const targets = event.targets.filter((unit) => unit.hp > 0);
      for (const target of targets) applyStun(target, 2);
      messages.push(`${event.caster.name} 독사의 진노: ${targets.length}명 기절`);
      continue;
    }
    } catch (error) {
      console.error("[rumia-skill-timeline-event]", event?.type, error);
      addLog(`예약 스킬 처리 오류: ${event?.type || "unknown"} 이벤트를 건너뜁니다.`, { force: true });
      messages.push(`예약 스킬 처리 오류: ${error?.message || error}`);
    } finally {
      const delayedTrait = resolveDelayedSkillTraitEffects(event?.caster, effects.slice(effectStart));
      effects.push(...delayedTrait.effects);
      messages.push(...delayedTrait.messages);
    }
  }
  return { effects, messages };
}

function detonatePaint(caster, enemies) {
  const detonation = consumePaintDetonation(caster, living(enemies));
  if (!detonation) return null;
  const range = Number(detonation.rule.effect.range) || 1;
  const targets = living(enemies).filter((target) =>
    detonation.centers.some((center) => distanceBetween(center, target) <= range)
  );
  const amount = caster.skillAmp * (Number(detonation.rule.effect.skillAmpRatio) || 0)
    + caster.atk * (Number(detonation.rule.effect.atkRatio) || 0);
  let total = 0;
  const effects = [];
  for (const target of targets) {
    const damage = dealSkillDamage(caster, target, amount);
    total += damage;
    effects.push({
      ...combatEffect(caster, target, "paint-explosion", { amount: damage, paintExplosion: true }),
      kind: "paint-explosion",
    });
  }
  return { message: `${detonation.rule.name}: 물감 폭발 ${targets.length}명 ${total} 피해`, effects };
}

function withSkillName(caster, action) {
  if (!action?.effects?.length) return action;
  return {
    ...action,
    effects: [
      { from: caster.id, to: caster.id, type: "skill-name", kind: "skill-name", value: { label: action.skillName || caster.skill || "스킬" } },
      ...action.effects,
    ],
  };
}

function resolveAugmentActionEffects(actor, friends, foes, action) {
  if (!actor || actor.side !== "ally" || !action?.effects?.length) return { effects: [], messages: [] };
  const effects = [];
  const messages = [];
  const skillHits = action.effects
    .filter((effect) => effect.type === "skill" && effect.to && (effect.value?.amount || 0) > 0)
    .map((effect) => living(foes).find((unit) => unit.id === effect.to))
    .filter(Boolean);
  if (!skillHits.length) return { effects, messages };

  for (const effect of selectedAugmentEffects("skillChainLightning")) {
    if (actor.augmentChainLightningReadyAt && actor.augmentChainLightningReadyAt > combatElapsedMs) continue;
    const first = skillHits[0];
    const target = living(foes)
      .filter((unit) => unit !== first)
      .sort((a, b) => distanceBetween(first, a) - distanceBetween(first, b))[0];
    if (!target) continue;
    const damage = dealSkillDamage(actor, target, actor.skillAmp * (Number(effect.damageSkillAmpRatio) || 0));
    if (damage > 0) {
      effects.push({ ...combatEffect(actor, target, "skill", { amount: damage, extra: true }), kind: "magic" });
      messages.push(`${actor.name} 번개 증강: ${target.name} ${damage} 피해`);
    }
    actor.augmentChainLightningReadyAt = combatElapsedMs + (Number(effect.cooldownSeconds) || 1.5) * 1000;
  }
  for (const target of skillHits) {
    for (const effect of selectedAugmentEffects("skillCurseStack")) {
      target.augmentCurseStacks = Math.min(Number(effect.maxStacks) || 5, (target.augmentCurseStacks || 0) + 1);
      target.healReduction = Math.max(target.healReduction || 0, Number(effect.healingReduction) || 0);
      target.healReductionRemainingMs = Math.max(target.healReductionRemainingMs || 0, 1800);
      target.healReductionDurationMs = Math.max(target.healReductionDurationMs || 0, 1800);
    }
    for (const effect of selectedAugmentEffects("skillMaxHpDamage")) {
      actor.augmentCorrosionHits ||= {};
      const previous = actor.augmentCorrosionHits[target.id] || 0;
      actor.augmentCorrosionHits[target.id] = previous + 1;
      const decay = previous > 0 ? Number(effect.repeatedTargetDecay) || 0.5 : 1;
      const ratio = (target.boss ? Number(effect.bossRatio) || 0 : Number(effect.targetMaxHpRatio) || 0) * decay;
      const damage = dealDamage(actor, target, target.maxHp * ratio, { fixed: true });
      if (damage > 0) effects.push(combatEffect(actor, target, "skill", { amount: damage, fixed: true, extra: true }));
    }
  }

  for (const effect of selectedAugmentEffects("traitSkillManaShare")) {
    const sharedMajor = unitTraits(actor).find((trait) => MAJOR_TRAITS.has(trait)
      && living(friends).some((unit) => unit !== actor && unitTraits(unit).includes(trait)));
    if (!sharedMajor) continue;
    state.augmentManaShareReadyByTrait ||= {};
    const side = actor.side || "ally";
    state.augmentManaShareReadyByTrait[side] ||= {};
    if ((state.augmentManaShareReadyByTrait[side][sharedMajor] || 0) > combatElapsedMs) continue;
    const targets = living(friends).filter((unit) => unit !== actor && unitTraits(unit).includes(sharedMajor));
    for (const target of targets) gainMana(target, Number(effect.manaAdd) || 0);
    if (targets.length) messages.push(`${actor.name} 전투 동기화(${sharedMajor}): ${targets.length}명 마나 회복`);
    state.augmentManaShareReadyByTrait[side][sharedMajor] = combatElapsedMs + (Number(effect.cooldownSeconds) || 1.5) * 1000;
  }

  const ampRelay = applyHighestSkillAmpRelay(actor, friends);
  effects.push(...ampRelay.effects);
  messages.push(...ampRelay.messages);

  return { effects, messages };
}

function castSkill(caster, allies, enemies) {
  caster.mana = 0;
  caster.status = "casting";
  if (caster.boss) {
    const bossAction = castBossSkill(caster, allies, enemies);
    if (bossAction) return withSkillName(caster, bossAction);
  }

  if (caster.skillId === "yuki_hwamusibilhong") return withSkillName(caster, castYukiSkill(caster, enemies));
  if (caster.skillId === "cathy_suture") return withSkillName(caster, castCathySkill(caster, enemies));
  if (caster.skillId === "rozzi_double_shot") return withSkillName(caster, castRozziSkill(caster, enemies));
  if (caster.skillId === "aya_double_burst") return withSkillName(caster, castAyaSkill(caster, enemies));
  if (caster.skillId === "shoichi_dagger_ride") return withSkillName(caster, castShoichiSkill(caster, enemies));
  if (caster.skillId === "leni_carrot_bazooka") return withSkillName(caster, castLeniSkill(caster, allies));
  if (caster.skillId === "hyunwoo_dogfight") return withSkillName(caster, castHyunwooSkill(caster));
  if (caster.skillId === "hyejin_samjae") return withSkillName(caster, castHyejinSkill(caster, enemies));
  if (caster.skillId === "hart_peacemaker") return withSkillName(caster, castHartSkill(caster, allies));
  if (caster.skillId === "li_dailin_suppression") return withSkillName(caster, castLiDailinSkill(caster, enemies));
  if (caster.skillId === "sissela_liberation") return withSkillName(caster, castSisselaSkill(caster, enemies));
  if (caster.skillId === "lenox_sharp_fang") return withSkillName(caster, castLenoxSkill(caster, enemies));
  if (caster.skillId === "mai_shawl_curtain") return withSkillName(caster, castMaiSkill(caster));
  if (caster.skillId === "elena_danse_macabre") return withSkillName(caster, castElenaSkill(caster, enemies));
  if (caster.skillId === "priya_earth_echo") return withSkillName(caster, castPriyaSkill(caster, allies, enemies));
  if (caster.skillId === "haze_rocket_launcher") return withSkillName(caster, castHazeSkill(caster, enemies));
  if (caster.skillId === "chloe_life_share") return withSkillName(caster, castChloeSkill(caster, allies));
  if (caster.skillId === "fiora_thrust_combo") return withSkillName(caster, castFioraSkill(caster, enemies));
  if (caster.skillId === "bernice_snare_trap") return withSkillName(caster, castBerniceSkill(caster, enemies));
  if (caster.skillId === "rio_kaeyumi") return withSkillName(caster, castRioSkill(caster, enemies));
  if (caster.skillId === "celine_plasma_bomb") return withSkillName(caster, castCelineSkill(caster, enemies));
  if (caster.skillId === "tia_perfect_drawing") return withSkillName(caster, castTiaSkill(caster, allies, enemies));
  if (caster.skillId === "xiukai_hot_taste") return withSkillName(caster, castXiukaiSkill(caster, allies));
  if (caster.skillId === "zahir_vayvayastra") return withSkillName(caster, castZahirVayvayastraSkill(caster, enemies));
  if (caster.skillId === "luke_obsession") return withSkillName(caster, castLukeSkill(caster, enemies));
  if (caster.skillId === "silvia_speed_gun") return withSkillName(caster, castSilviaSkill(caster, allies, enemies));
  if (caster.skillId === "bianca_blood_reign") return withSkillName(caster, castBiancaSkill(caster, enemies));
  if (caster.skillId === "alex_precision_bombardment") return withSkillName(caster, castAlexSkill(caster, enemies));
  if (caster.skillId === "sua_odyssey") return withSkillName(caster, castSuaSkill(caster, enemies));
  if (caster.skillId === "leon_submerge") return withSkillName(caster, castLeonSkill(caster, enemies));
  if (caster.skillId === "eleven_taunt") return withSkillName(caster, castElevenSkill(caster, enemies));
  if (caster.skillId === "nicky_guard_counter") return withSkillName(caster, castNickySkill(caster, enemies));
  if (caster.skillId === "camilo_duende") return withSkillName(caster, castCamiloSkill(caster, enemies));
  if (caster.skillId === "arda_shamash_scroll") return withSkillName(caster, castArdaSkill(caster, allies, enemies));
  if (caster.skillId === "echion_viper_fury") return withSkillName(caster, castEchionSkill(caster, enemies));
  if (caster.skillId === "adina_conjunction") return withSkillName(caster, castAdinaSkill(caster, enemies));
  if (caster.skillId === "karla_piercing_harpoon") return withSkillName(caster, castKarlaSkill(caster, enemies));
  if (caster.skillId === "abigail_horizon_cleave") return withSkillName(caster, castAbigailSkill(caster, enemies));
  if (caster.skillId === "kenneth_flame_crush") return withSkillName(caster, castKennethSkill(caster, enemies));
  if (caster.skillId === "charlotte_miracle") return withSkillName(caster, castCharlotteSkill(caster, allies));
  if (caster.skillId === "estelle_shield_defense") return withSkillName(caster, castEstelleSkill(caster, enemies));
  if (caster.skillId === "alonso_bouncing_shield") return withSkillName(caster, castAlonsoSkill(caster, enemies));
  if (caster.skillId === "mirka_repulse_barrier") return withSkillName(caster, castMirkaSkill(caster, enemies));
  if (caster.skillId === "bihyung_ttukttak") return withSkillName(caster, castBihyungSkill(caster, allies));
  if (caster.skillId === "garnet_iron_maiden") return withSkillName(caster, castGarnetSkill(caster, enemies));
  if (caster.skillId === "aiden_ride_lightning") return withSkillName(caster, castAidenSkill(caster, enemies));
  if (caster.skillId === "hisui_tsubame_gaeshi") return withSkillName(caster, castHisuiSkill(caster, enemies));
  if (caster.skillId === "felix_spear_combo") return withSkillName(caster, castFelixSkill(caster, enemies));
  if (caster.skillId === "piolo_nunchaku_flurry") return withSkillName(caster, castPioloSkill(caster, enemies));
  if (caster.skillId === "debi_marlene_twins_rush") return withSkillName(caster, castDebiMarleneSkill(caster, enemies));
  if (caster.skillId === "theodore_energy_field") return withSkillName(caster, castTheodoreSkill(caster, allies));
  if (caster.skillId === "seres_oath") return withSkillName(caster, castSeresSkill(caster, allies));
  if (caster.skillId === "craver_backflip") return withSkillName(caster, castCraverSkill(caster, enemies));
  if (caster.skillId === "lucia_musketeer") return withSkillName(caster, castLuciaSkill(caster, enemies));
  if (caster.skillId === "johann_sanctuary") return withSkillName(caster, castJohannSkill(caster, allies));
  if (caster.skillId === "emma_magic_hat") return withSkillName(caster, castEmmaSkill(caster, enemies));
  if (caster.skillId === "daniel_masterpiece") return withSkillName(caster, castDanielSkill(caster, enemies));
  if (caster.skillId === "xuelin_ten_thousand_swords") return withSkillName(caster, castXuelinSkill(caster, enemies));
  if (caster.skillId === "irem_cat_punch") return withSkillName(caster, castIremSkill(caster, enemies));
  if (caster.skillId === "jan_quadragon") return withSkillName(caster, castJanSkill(caster, enemies));
  if (caster.skillId === "coraline_mirror_image") return withSkillName(caster, castCoralineSkill(caster, enemies));
  if (caster.skillId === "isol_semtex_grenade") return withSkillName(caster, castIsolSkill(caster, enemies));
  if (caster.skillId === "justyna_barrage") return withSkillName(caster, castJustynaSkill(caster, enemies));
  if (caster.skillId === "martina_recording") return withSkillName(caster, castMartinaSkill(caster, enemies));
  if (caster.skillId === "katja_sniping_start") return withSkillName(caster, castKatjaSkill(caster, enemies));
  if (caster.skillId === "darko_forced_escort") return withSkillName(caster, castDarkoSkill(caster, enemies));

  const paint = detonatePaint(caster, enemies);
  const primary = castRoleSkill(caster, caster.role, allies, enemies);
  if (caster.skillId === "nadine_wolf_assault" && primary.effects.length) {
    const targetIds = primary.effects
      .filter((effect) => effect.to && effect.to !== caster.id)
      .map((effect) => effect.to);
    playSkillVisual?.({ type: "nadine-wolf", fromId: caster.id, targetIds });
  }
  if (!caster.fusedSkillRole) {
    return withSkillName(caster, paint ? { message: `${paint.message} / ${primary.message}`, effects: [...paint.effects, ...primary.effects] } : primary);
  }
  const fused = castRoleSkill(caster, caster.fusedSkillRole, allies, enemies, false);
  return withSkillName(caster, {
    message: `${paint ? `${paint.message} / ` : ""}${primary.message} / 운명의 가약: ${caster.fusedSkillName} 동시 발동 · ${fused.message}`,
    effects: [...(paint?.effects || []), ...primary.effects, ...fused.effects],
  });
}

function clearCombatStatus(units) {
  for (const unit of units) {
    if (unit) unit.status = "";
  }
}

function effectBudget() {
  const budget = balance.battle.effectBudget || {};
  const mobile = budget.mobileLowSpec || {};
  const maxWidth = mobile.maxWidth ?? 760;
  const lowSpec = typeof window !== "undefined"
    && (window.innerWidth <= maxWidth || window.matchMedia?.("(pointer: coarse)")?.matches);
  return lowSpec ? { ...budget, ...mobile } : budget;
}

function currentProjectileCount() {
  return document.querySelectorAll(".battlefield .projectile").length;
}

function importantEffect(effect) {
  const budget = effectBudget();
  if ((budget.alwaysShowTypes || []).includes(effect.type)) return true;
  if ((budget.alwaysShowKinds || []).includes(effect.kind)) return true;
  return Boolean(effect.value?.critical || effect.value?.fixed || effect.value?.paintExplosion);
}

function shouldRenderProjectile(effect, projectedCount) {
  if (effect.value?.noProjectile) return false;
  if (importantEffect(effect)) return true;
  const budget = effectBudget();
  const max = budget.maxConcurrentProjectiles ?? 24;
  if (projectedCount < max) return true;
  return !(budget.dropProjectileTypesWhenBusy || []).includes(effect.type);
}

function shouldRenderDamageNumber(effect, renderedNumberCount, renderedMinorCount) {
  if (!effect.value?.amount || effect.value.amount <= 0) return false;
  if (importantEffect(effect)) return true;
  const budget = effectBudget();
  const maxNumbers = budget.maxDamageNumbersPerBatch ?? 12;
  if (renderedNumberCount >= maxNumbers) return false;
  const minorThreshold = budget.minorDamageThreshold ?? 45;
  const isMinor = effect.value.amount < minorThreshold || (budget.dropNumberTypesWhenBusy || []).includes(effect.type);
  if (!isMinor) return true;
  return renderedMinorCount < (budget.maxMinorDamageNumbersPerBatch ?? 6);
}

function playCombatEffects(effects) {
  const combatTimeScale = activeCombatTimeScale;
  const field = document.querySelector(".battlefield");
  if (!field) return;
  if (combatTimeScale > 1) {
    for (const animation of field.getAnimations({ subtree: true })) animation.playbackRate = combatTimeScale;
  }
  if (!effects.length) return;
  const fieldRect = field.getBoundingClientRect();
  const unitElementCache = new Map();
  const unitRectCache = new Map();
  const getUnitElement = (id) => {
    if (!id) return null;
    if (!unitElementCache.has(id)) {
      unitElementCache.set(id, document.querySelector(`[data-unit-id="${id}"]`));
    }
    return unitElementCache.get(id);
  };
  const getUnitRect = (id) => {
    if (!id) return null;
    if (!unitRectCache.has(id)) {
      unitRectCache.set(id, getUnitElement(id)?.getBoundingClientRect() || null);
    }
    return unitRectCache.get(id);
  };
  const getGridCellRect = (index) => {
    if (!Number.isInteger(index)) return null;
    const enemySlots = balance.battle.enemySlots || 0;
    const cell = index < enemySlots
      ? refs.enemyBoard?.children[index]
      : refs.board?.children[index - enemySlots];
    return cell?.getBoundingClientRect?.() || null;
  };
  const cellAnchor = (rect) => rect ? {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height * 0.66,
  } : null;
  let projectedProjectiles = currentProjectileCount();
  let renderedNumberCount = 0;
  let renderedMinorCount = 0;
  for (const effect of effects) {
    if (effect.delayMs > 0) {
      window.setTimeout(() => playCombatEffects([{ ...effect, delayMs: 0 }]), effect.delayMs / combatTimeScale);
      continue;
    }
    const from = getUnitElement(effect.from);
    if (!from) continue;
    const fromRect = getUnitRect(effect.from);
    if (!fromRect) continue;
    if (effect.type === "shoichi-ride") {
      const dx = effect.value?.dx || 0;
      const dy = effect.value?.dy || 0;
      const cell = from.closest(".cell");
      const previousZIndex = cell?.style.zIndex || "";
      if (cell) cell.style.zIndex = "1800";

      const createAfterimage = (startX, startY, endX, endY, delay, facingReturn = false) => {
        const ghost = from.cloneNode(true);
        ghost.removeAttribute("data-unit-id");
        ghost.removeAttribute("draggable");
        ghost.querySelectorAll("[id]").forEach((node) => node.removeAttribute("id"));
        ghost.className = "unit shoichi-afterimage";
        ghost.style.left = `${fromRect.left - fieldRect.left}px`;
        ghost.style.top = `${fromRect.top - fieldRect.top}px`;
        ghost.style.width = `${fromRect.width}px`;
        ghost.style.height = `${fromRect.height}px`;
        field.append(ghost);
        const animation = ghost.animate([
          { transform: `translate(${startX}px, ${startY}px) scaleX(${facingReturn ? -1 : 1})`, opacity: 0 },
          { transform: `translate(${startX + (endX - startX) * 0.18}px, ${startY + (endY - startY) * 0.18}px) scaleX(${facingReturn ? -1 : 1})`, opacity: 0.58, offset: 0.18 },
          { transform: `translate(${startX + (endX - startX) * 0.72}px, ${startY + (endY - startY) * 0.72}px) scaleX(${facingReturn ? -1 : 1})`, opacity: 0.3, offset: 0.72 },
          { transform: `translate(${endX}px, ${endY}px) scaleX(${facingReturn ? -1 : 1})`, opacity: 0 },
        ], {
          duration: 300,
          delay,
          easing: "cubic-bezier(0.16, 0.84, 0.24, 1)",
          fill: "both",
        });
        animation.onfinish = () => ghost.remove();
        animation.oncancel = () => ghost.remove();
      };

      [0, 70].forEach((delay) => createAfterimage(0, 0, dx, dy, delay));
      [0, 70].forEach((delay) => createAfterimage(dx, dy, 0, 0, 560 + delay, true));
      from.classList.add("skill-traveling");
      const rideAnimation = from.animate([
        { transform: "translate(0, 0) scale(1)", filter: "brightness(1)", opacity: 1, offset: 0 },
        { transform: "translate(0, 0) scale(0.72)", filter: "brightness(2)", opacity: 0, offset: 0.08 },
        { transform: `translate(${dx}px, ${dy}px) scale(0.72)`, filter: "brightness(2)", opacity: 0, offset: 0.09 },
        { transform: `translate(${dx}px, ${dy}px) scale(1)`, filter: "brightness(1.65)", opacity: 1, offset: 0.2 },
        { transform: `translate(${dx}px, ${dy}px) scale(1)`, filter: "brightness(1.25)", opacity: 1, offset: 0.7 },
        { transform: `translate(${dx}px, ${dy}px) scale(0.72)`, filter: "brightness(2)", opacity: 0, offset: 0.76 },
        { transform: "translate(0, 0) scale(0.72)", filter: "brightness(2)", opacity: 0, offset: 0.77 },
        { transform: "translate(0, 0) scale(1)", filter: "brightness(1)", opacity: 1, offset: 1 },
      ], { duration: effect.value?.duration || 800, easing: "cubic-bezier(0.22, 0.72, 0.18, 1)" });
      const cleanupRide = () => {
        from.classList.remove("skill-traveling");
        if (cell) cell.style.zIndex = previousZIndex;
      };
      rideAnimation.onfinish = cleanupRide;
      rideAnimation.oncancel = cleanupRide;
      continue;
    }
    if (effect.type === "shoichi-seven-ride") {
      const origin = cellAnchor(fromRect);
      const cellAnchors = [
        ...Array.from(refs.enemyBoard?.children || []),
        ...Array.from(refs.board?.children || []),
      ].map((cell) => cellAnchor(cell.getBoundingClientRect())).filter(Boolean);
      if (!origin || !cellAnchors.length) continue;
      const area = {
        left: Math.min(...cellAnchors.map((point) => point.x)),
        right: Math.max(...cellAnchors.map((point) => point.x)),
        top: Math.min(...cellAnchors.map((point) => point.y)),
        bottom: Math.max(...cellAnchors.map((point) => point.y)),
      };
      const snap = ([xRatio, yRatio]) => {
        const point = {
          x: area.left + xRatio * (area.right - area.left),
          y: area.top + yRatio * (area.bottom - area.top),
        };
        return cellAnchors.reduce((best, cell) => {
          const bestDistance = (best.x - point.x) ** 2 + (best.y - point.y) ** 2;
          const cellDistance = (cell.x - point.x) ** 2 + (cell.y - point.y) ** 2;
          return cellDistance < bestDistance ? cell : best;
        }, cellAnchors[0]);
      };
      const route = [
        [0.88, 0.10],
        [0.42, 0.53],
        [0.89, 0.87],
        [0.43, 0.35],
        [0.12, 0.90],
        [0.59, 0.35],
        [0.15, 0.14],
        [0.61, 0.53],
      ].map(snap);
      const runner = from.cloneNode(true);
      runner.removeAttribute("data-unit-id");
      runner.removeAttribute("draggable");
      runner.querySelectorAll("[id]").forEach((node) => node.removeAttribute("id"));
      runner.className = "unit shoichi-runner shoichi-seven-runner";
      runner.style.left = `${fromRect.left - fieldRect.left}px`;
      runner.style.top = `${fromRect.top - fieldRect.top}px`;
      runner.style.width = `${fromRect.width}px`;
      runner.style.height = `${fromRect.height}px`;
      field.append(runner);
      const stops = [origin, ...route, origin];
      const keyframes = stops.flatMap((point, index) => {
        const offset = index / Math.max(1, stops.length - 1);
        const dx = point.x - origin.x;
        const dy = point.y - origin.y;
        const arrival = {
          transform: `translate(${dx}px, ${dy}px) scale(1.04)`,
          opacity: 1,
          offset,
        };
        if (index === 0) return [arrival];
        return [{
          transform: `translate(${dx}px, ${dy}px) scale(0.82)`,
          opacity: 0.22,
          offset: Math.max(0, offset - 0.02),
        }, arrival];
      });
      const animation = runner.animate(keyframes, {
        duration: Math.max(900, Number(effect.value?.duration) || 1340),
        easing: "linear",
      });
      const cleanupSevenElixir = () => runner.remove();
      animation.onfinish = cleanupSevenElixir;
      animation.oncancel = cleanupSevenElixir;
      continue;
    }
    if (effect.type === "abigail-warp") {
      const targetIds = Array.isArray(effect.value?.targetIds) ? effect.value.targetIds : [];
      const targetAnchors = targetIds
        .map((id) => cellAnchor(getUnitRect(id)))
        .filter(Boolean);
      if (!targetAnchors.length) continue;
      const origin = cellAnchor(fromRect);
      if (!origin) continue;
      const duration = Math.max(500, Number(effect.value?.duration) || 1200);
      const runner = from.cloneNode(true);
      runner.removeAttribute("data-unit-id");
      runner.removeAttribute("draggable");
      runner.querySelectorAll("[id]").forEach((node) => node.removeAttribute("id"));
      runner.className = "unit shoichi-runner abigail-warp-runner";
      runner.style.left = `${fromRect.left - fieldRect.left}px`;
      runner.style.top = `${fromRect.top - fieldRect.top}px`;
      runner.style.width = `${fromRect.width}px`;
      runner.style.height = `${fromRect.height}px`;
      field.append(runner);
      const stops = [origin, ...targetAnchors, origin];
      const keyframes = [];
      stops.forEach((point, index) => {
        const offset = index / Math.max(1, stops.length - 1);
        const dx = point.x - origin.x;
        const dy = point.y - origin.y;
        if (index > 0) {
          keyframes.push({ transform: `translate(${dx}px, ${dy}px) scale(0.82)`, opacity: 0.18, offset: Math.max(0, offset - 0.025) });
        }
        keyframes.push({
          transform: `translate(${dx}px, ${dy}px) scale(1.06)`,
          opacity: 1,
          offset,
        });
      });
      const animation = runner.animate(keyframes, {
        duration,
        easing: "linear",
      });
      const cleanupWarp = () => {
        runner.remove();
      };
      animation.onfinish = cleanupWarp;
      animation.oncancel = cleanupWarp;
      continue;
    }
    if (effect.type === "darko-escort") {
      const to = getUnitElement(effect.to);
      const grabbed = getUnitElement(effect.value?.grabbedId);
      const toRect = getUnitRect(effect.to);
      const grabbedRect = getUnitRect(effect.value?.grabbedId);
      if (!to || !toRect || !grabbed || !grabbedRect) continue;
      const duration = effect.value?.duration || 500;
      const fromCell = from.closest(".cell");
      const grabbedCell = grabbed.closest(".cell");
      const previousFromZIndex = fromCell?.style.zIndex || "";
      const previousGrabbedZIndex = grabbedCell?.style.zIndex || "";
      if (fromCell) fromCell.style.zIndex = "1850";
      if (grabbedCell) grabbedCell.style.zIndex = "1840";

      const fallbackAnchor = cellAnchor(toRect);
      const casterAnchor = cellAnchor(getGridCellRect(effect.value?.casterDestinationIndex)) || fallbackAnchor;
      const grabbedAnchor = cellAnchor(getGridCellRect(effect.value?.targetDestinationIndex)) || fallbackAnchor;
      if (!casterAnchor || !grabbedAnchor) continue;
      const fromDx = casterAnchor.x - (fromRect.left + fromRect.width / 2);
      const fromDy = casterAnchor.y - (fromRect.top + fromRect.height * 0.66);
      const grabbedDx = grabbedAnchor.x - (grabbedRect.left + grabbedRect.width / 2);
      const grabbedDy = grabbedAnchor.y - (grabbedRect.top + grabbedRect.height * 0.66);
      const animateDraggedUnit = (node, dx, dy, scale = 1, lift = 34, rotate = 0) => {
        node.classList.add("skill-traveling");
        const animation = node.animate([
          { transform: "translate(0, 0) scale(1)", filter: "brightness(1)", offset: 0 },
          { transform: `translate(${dx * 0.14}px, ${dy * 0.14 - lift * 0.8}px) scale(${scale}) rotate(${rotate * -0.6}deg)`, filter: "brightness(1.55)", offset: 0.18 },
          { transform: `translate(${dx * 0.56}px, ${dy * 0.56 - lift}px) scale(${scale}) rotate(${rotate}deg)`, filter: "brightness(1.25)", offset: 0.58 },
          { transform: `translate(${dx * 0.88}px, ${dy * 0.88 - lift * 0.32}px) scale(${scale}) rotate(${rotate * 0.35}deg)`, filter: "brightness(1.35)", offset: 0.82 },
          { transform: `translate(${dx}px, ${dy}px) scale(${scale}) rotate(0deg)`, filter: "brightness(1.45)", offset: 1 },
        ], { duration, easing: "cubic-bezier(0.2, 0.82, 0.18, 1)", fill: "forwards" });
        animation.onfinish = () => node.classList.remove("skill-traveling");
        animation.oncancel = () => node.classList.remove("skill-traveling");
        return animation;
      };
      animateDraggedUnit(from, fromDx, fromDy, 1.05, 28, 3);
      animateDraggedUnit(grabbed, grabbedDx, grabbedDy, 0.9, 62, -8);
      window.setTimeout(() => {
        if (fromCell) fromCell.style.zIndex = previousFromZIndex;
        if (grabbedCell) grabbedCell.style.zIndex = previousGrabbedZIndex;
      }, duration + 80);
      continue;
    }
    const to = getUnitElement(effect.to);
    if (!to) continue;
    const toRect = getUnitRect(effect.to);
    if (!toRect) continue;
    if (effect.type === "skill-name") {
      const label = document.createElement("span");
      label.className = "skill-name-float";
      label.textContent = effect.value?.label || "스킬";
      label.style.left = `${fromRect.left + fromRect.width / 2 - fieldRect.left}px`;
      label.style.top = `${fromRect.top - fieldRect.top - 20}px`;
      field.append(label);
      label.addEventListener("animationend", () => label.remove(), { once: true });
      continue;
    }
    const renderProjectile = shouldRenderProjectile(effect, projectedProjectiles);
    if (renderProjectile) projectedProjectiles += 1;
    const startX = fromRect.left + fromRect.width / 2 - fieldRect.left;
    const startY = fromRect.top + fromRect.height / 2 - fieldRect.top;
    const endX = toRect.left + toRect.width / 2 - fieldRect.left;
    const endY = toRect.top + toRect.height / 2 - fieldRect.top;
    const kind = effect.kind || effect.type;
    if (renderProjectile) {
      const projectile = document.createElement("span");
      projectile.className = `projectile ${effect.type} ${kind}`;
      const targetImpact = ["slash", "paint-mark", "paint-explosion"].includes(kind);
      const originX = targetImpact ? endX : startX;
      const originY = targetImpact ? endY : startY;
      projectile.style.left = `${originX}px`;
      projectile.style.top = `${originY}px`;
      projectile.style.setProperty("--dx", `${endX - startX}px`);
      projectile.style.setProperty("--dy", `${endY - startY}px`);
      projectile.style.setProperty("--angle", `${Math.atan2(endY - startY, endX - startX)}rad`);
      field.append(projectile);
      projectile.addEventListener("animationend", () => projectile.remove(), { once: true });
    }

    if (shouldRenderDamageNumber(effect, renderedNumberCount, renderedMinorCount)) {
      const number = document.createElement("span");
      const isPositive = effect.type === "heal" || effect.type === "shield";
      number.className = `damage-number ${isPositive ? "positive" : "damage"} ${effect.value.critical ? "critical" : ""} ${effect.value.extra ? "extra" : ""} ${effect.value.paintExplosion ? "paint-explosion" : ""} ${effect.value.fixed ? "fixed" : ""}`;
      number.textContent = `${isPositive ? "+" : ""}${Math.round(effect.value.amount).toLocaleString("ko-KR")}`;
      const extraOffset = effect.value.extra ? 18 : 0;
      number.style.left = `${toRect.left + toRect.width / 2 - fieldRect.left + extraOffset}px`;
      number.style.top = `${toRect.top + Math.max(0, toRect.height * 0.16) - fieldRect.top - extraOffset}px`;
      field.append(number);
      number.addEventListener("animationend", () => number.remove(), { once: true });
      renderedNumberCount += 1;
      if (!importantEffect(effect) && effect.value.amount < (effectBudget().minorDamageThreshold ?? 45)) renderedMinorCount += 1;
    }
  }
}

function advanceTimedStatuses(units, stepMs) {
  for (const unit of units) {
    if (unit.immuneRemainingMs > 0) unit.immuneRemainingMs = Math.max(0, unit.immuneRemainingMs - stepMs);
    if (unit.stunRemainingMs > 0) unit.stunRemainingMs = Math.max(0, unit.stunRemainingMs - stepMs);
    if (unit.actionLockRemainingMs > 0) unit.actionLockRemainingMs = Math.max(0, unit.actionLockRemainingMs - stepMs);
    if (unit.timeStopRemainingMs > 0) unit.timeStopRemainingMs = Math.max(0, unit.timeStopRemainingMs - stepMs);
    if (unit.warpVisualRemainingMs > 0) unit.warpVisualRemainingMs = Math.max(0, unit.warpVisualRemainingMs - stepMs);
    if (unit.manaLockRemainingMs > 0) unit.manaLockRemainingMs = Math.max(0, unit.manaLockRemainingMs - stepMs);
    if (unit.nickyGuardRemainingMs > 0) unit.nickyGuardRemainingMs = Math.max(0, unit.nickyGuardRemainingMs - stepMs);
    if (unit.rootRemainingMs > 0) unit.rootRemainingMs = Math.max(0, unit.rootRemainingMs - stepMs);
    if (unit.healReductionRemainingMs > 0) unit.healReductionRemainingMs = Math.max(0, unit.healReductionRemainingMs - stepMs);
    if (unit.augmentAmpRelayRemainingMs > 0) {
      unit.augmentAmpRelayRemainingMs = Math.max(0, unit.augmentAmpRelayRemainingMs - stepMs);
      if (unit.augmentAmpRelayRemainingMs <= 0) {
        clearAmpRelay(unit);
        unit.augmentAmpRelayDurationMs = 0;
      }
    }
    if (unit.peaceRemainingMs > 0) unit.peaceRemainingMs = Math.max(0, unit.peaceRemainingMs - stepMs);
    if (unit.lifeShareRemainingMs > 0) unit.lifeShareRemainingMs = Math.max(0, unit.lifeShareRemainingMs - stepMs);
    if (unit.shawlCurtainRemainingMs > 0) unit.shawlCurtainRemainingMs = Math.max(0, unit.shawlCurtainRemainingMs - stepMs);
    if (unit.shieldDefenseRemainingMs > 0) unit.shieldDefenseRemainingMs = Math.max(0, unit.shieldDefenseRemainingMs - stepMs);
    if (unit.witchShieldRemainingMs > 0) {
      unit.witchShieldRemainingMs = Math.max(0, unit.witchShieldRemainingMs - stepMs);
      if (unit.witchShieldRemainingMs <= 0 && unit.witchShield > 0) {
        unit.shield = Math.max(0, (unit.shield || 0) - unit.witchShield);
        unit.witchShield = 0;
      }
    }
    for (const field of ["mirkaShield", "theodoreShield", "seresShield"]) {
      const remainingField = `${field}RemainingMs`;
      const durationField = `${field}DurationMs`;
      if (unit[remainingField] > 0) {
        unit[remainingField] = Math.max(0, unit[remainingField] - stepMs);
        if (unit[remainingField] <= 0 && unit[field] > 0) {
          unit.shield = Math.max(0, (unit.shield || 0) - unit[field]);
          unit[field] = 0;
        }
      }
      if (unit[remainingField] <= 0) unit[durationField] = 0;
    }
    if (unit.sanctuaryRemainingMs > 0) unit.sanctuaryRemainingMs = Math.max(0, unit.sanctuaryRemainingMs - stepMs);
    if (unit.assassinOpeningProtectionRemainingMs > 0) {
      unit.assassinOpeningProtectionRemainingMs = Math.max(0, unit.assassinOpeningProtectionRemainingMs - stepMs);
    }
    if (unit.fenrirLastStandRemainingMs > 0) {
      unit.fenrirLastStandRemainingMs = Math.max(0, unit.fenrirLastStandRemainingMs - stepMs);
      if (unit.fenrirLastStandRemainingMs <= 0 && unit.fenrirLastStandActive) {
        unit.speed = Math.max(0.1, unit.speed - (unit.fenrirLastStandSpeedDelta || 0));
        unit.fenrirLastStandSpeedDelta = 0;
        unit.fenrirLastStandActive = false;
        unit.status = "";
      }
    }
    if (unit.garnetIronMaiden?.remainingMs > 0) {
      unit.garnetIronMaiden.remainingMs = Math.max(0, unit.garnetIronMaiden.remainingMs - stepMs);
      if (unit.garnetIronMaiden.remainingMs <= 0) unit.garnetIronMaiden = null;
    }
    if (unit.semtexGrenade?.remainingMs > 0) {
      unit.semtexGrenade.remainingMs = Math.max(0, unit.semtexGrenade.remainingMs - stepMs);
    }
    if (unit.healReductionRemainingMs <= 0) {
      unit.healReduction = 0;
      unit.healReductionDurationMs = 0;
    }
    if (unit.immuneRemainingMs <= 0) unit.immuneDurationMs = 0;
    if (unit.stunRemainingMs <= 0) unit.stunDurationMs = 0;
    if (unit.actionLockRemainingMs <= 0) unit.actionLockDurationMs = 0;
    if (unit.timeStopRemainingMs <= 0) unit.timeStopDurationMs = 0;
    if (unit.manaLockRemainingMs <= 0) unit.manaLockDurationMs = 0;
    if (unit.rootRemainingMs <= 0) unit.rootDurationMs = 0;
    if (unit.peaceRemainingMs <= 0) unit.peaceDurationMs = 0;
    if (unit.lifeShareRemainingMs <= 0) unit.lifeShareDurationMs = 0;
    if (unit.shawlCurtainRemainingMs <= 0) unit.shawlCurtainDurationMs = 0;
    if (unit.shieldDefenseRemainingMs <= 0) unit.shieldDefenseDurationMs = 0;
    if (unit.witchShieldRemainingMs <= 0) unit.witchShieldDurationMs = 0;
    if (unit.fenrirLastStandRemainingMs <= 0) unit.fenrirLastStandDurationMs = 0;
    const actionFrozen = unit.stunRemainingMs > 0 || unit.actionLockRemainingMs > 0;
    if (!actionFrozen) unit.actionCooldownMs = (unit.actionCooldownMs || 0) - stepMs;
    if (unit.hp <= 0) unit.status = "dead";
    else if (unit.fenrirLastStandRemainingMs > 0) unit.status = "last-stand";
    else if (unit.immuneRemainingMs > 0) unit.status = "immune";
    else if (unit.stunRemainingMs > 0) unit.status = "stunned";
    else if (unit.actionLockRemainingMs > 0) unit.status = "channeling";
    else if (unit.rootRemainingMs > 0) unit.status = "rooted";
    else if (unit.shieldDefenseRemainingMs > 0) unit.status = "shielded";
    else if (unit.peaceRemainingMs > 0 || unit.lifeShareRemainingMs > 0) unit.status = "immune";
  }
}

function advanceTraitMechanics(units, stepMs) {
  const effects = [];
  for (const unit of units) {
    for (const key of ["traitOverloadBuff", "traitChainBuff", "traitMobilityBuff"]) {
      const buff = unit[key];
      if (!buff) continue;
      buff.remainingMs = Math.max(0, buff.remainingMs - stepMs);
      if (buff.remainingMs > 0) continue;
      unit.speed = Math.max(0.1, unit.speed - (buff.delta || 0));
      delete unit[key];
      if (key === "traitOverloadBuff") {
        unit.traitOverloadSkillDamageAdd = 0;
      }
    }
    if (unit.traitComebackBuff) {
      unit.traitComebackBuff.remainingMs = Math.max(0, unit.traitComebackBuff.remainingMs - stepMs);
      if (unit.traitComebackBuff.remainingMs <= 0) {
        unit.atk = Math.max(1, unit.atk - unit.traitComebackBuff.atkDelta);
        unit.skillAmp = Math.max(0, unit.skillAmp - unit.traitComebackBuff.ampDelta);
        unit.speed = Math.max(0.1, unit.speed - (unit.traitComebackBuff.speedDelta || 0));
        delete unit.traitComebackBuff;
      }
    }
    if (unit.traitVanguardShieldRemainingMs > 0) {
      unit.traitVanguardShieldRemainingMs = Math.max(0, unit.traitVanguardShieldRemainingMs - stepMs);
      if (unit.traitVanguardShieldRemainingMs <= 0 && unit.traitVanguardShield > 0) {
        unit.shield = Math.max(0, (unit.shield || 0) - unit.traitVanguardShield);
        unit.traitVanguardShield = 0;
      }
    }
    if (unit.traitLockdownRemainingMs > 0) {
      unit.traitLockdownRemainingMs = Math.max(0, unit.traitLockdownRemainingMs - stepMs);
      if (unit.traitLockdownRemainingMs <= 0) unit.traitLockdownDamageTakenAdd = 0;
    }
    if (!unit.traitFinaleUsed && !unit.traitFinaleReady && mechanicValue(unit, "finaleSkillDamageAdd") > 0 && combatElapsedMs >= 10000) {
      if (passiveOnlySkill(unit)) {
        unit.traitFinaleAttackCharges = 3;
        unit.traitFinaleUsed = true;
      } else {
        unit.traitFinaleReady = true;
      }
    }
    if (unit.traitSanctuaryTargetId && unit.traitSanctuaryRefreshAt && combatElapsedMs >= unit.traitSanctuaryRefreshAt) {
      const target = traitUnitById(unit.traitSanctuaryTargetId);
      unit.traitSanctuaryRefreshAt = 0;
      if (unit.hp > 0 && target?.hp > 0) {
        const previous = target.traitSanctuaryShieldBySource?.get(unit.id) || 0;
        target.shield = Math.max(0, (target.shield || 0) - previous);
        target.traitSanctuaryShield = Math.max(0, (target.traitSanctuaryShield || 0) - previous);
        const shield = grantTraitShield(target, target.maxHp * mechanicValue(unit, "sanctuaryShieldRatio") * (Number(unit.traitMechanics?.sanctuaryShieldMultiply) || 1), "traitSanctuaryShield");
        target.traitSanctuaryShieldBySource?.set(unit.id, shield);
        effects.push(combatEffect(unit, target, "shield", { amount: shield }));
        triggerSanctuaryRetaliation(unit, effects);
      }
    }
    if (unit.traitBondPartnerId && !unit.traitBondBroken) {
      const partner = traitUnitById(unit.traitBondPartnerId);
      if (!partner || partner.hp <= 0) {
        unit.atk = Math.max(1, unit.atk - (unit.traitBondAtkDelta || 0));
        unit.skillAmp = Math.max(0, unit.skillAmp - (unit.traitBondAmpDelta || 0));
        unit.traitBondBroken = true;
      }
    }
  }
  return effects;
}

function advanceTimeStopTimers(units, stepMs) {
  for (const unit of units) {
    if (!unit) continue;
    if (unit.timeStopRemainingMs > 0) {
      unit.timeStopRemainingMs = Math.max(0, unit.timeStopRemainingMs - stepMs);
      if (unit.timeStopRemainingMs <= 0) unit.timeStopDurationMs = 0;
    }
    if (unit.warpVisualRemainingMs > 0) {
      unit.warpVisualRemainingMs = Math.max(0, unit.warpVisualRemainingMs - stepMs);
    }
  }
}

function cooldownForAction(unit, action) {
  const movement = !action.effects?.length && /(이동|사거리 접근|대기)$/.test(action.message || "");
  const mobility = unit.traitMobilityBuff ? 1 + mechanicValue(unit, "mobilityMoveSpeedAdd") : 1;
  return movement ? (balance.battle.moveIntervalMs ?? 250) / mobility : attackIntervalMs(unit);
}

function passiveOnlySkill(unit) {
  return new Set([
    "fenrir_last_stand",
    "tsubame_biyeon",
    "jackie_assault",
  ]).has(unit?.skillId);
}

function unlockCombatUi(message = "전투 상태를 복구했습니다. 다시 전투를 시작할 수 있습니다.") {
  document.body.classList.remove("fighting");
  state.busy = false;
  state.combatGrid = null;
  refs.battle.disabled = false;
  refs.battle.textContent = "전투 시작";
  refs.levelUp.disabled = state.level >= balance.player.maxLevel;
  refs.phase.textContent = message;
}

async function simulate(options = {}) {
  if (state.busy) return;
  const pvpBattle = options.mode === "pvp";
  const acceleratedTimeScale = Math.max(1, Number(balance.battle.combatTimeScale) || 1);
  const accelerationStartMs = Math.max(0, Number(balance.battle.combatAccelerationStartMs) || 15000);
  const updateCombatTimeScale = (nextScale) => {
    activeCombatTimeScale = Math.max(1, Number(nextScale) || 1);
    setCombatTimeScale?.(activeCombatTimeScale);
    const field = document.querySelector(".battlefield");
    if (field) {
      for (const animation of field.getAnimations({ subtree: true })) {
        animation.playbackRate = activeCombatTimeScale;
      }
    }
  };
  updateCombatTimeScale(1);
  const unusedMaxLevelShopRerolls = Math.max(0, Number(state.shopOddsMaxLevelRerollsRemaining) || 0);
  if (!pvpBattle && unusedMaxLevelShopRerolls > 0) {
    const refund = unusedMaxLevelShopRerolls * 2;
    state.gold += refund;
    state.freeShopRerollsRemaining = Math.max(0, (Number(state.freeShopRerollsRemaining) || 0) - unusedMaxLevelShopRerolls);
    state.shopOddsMaxLevelRerollsRemaining = 0;
    addLog(`고급 손님: 사용하지 않은 최대 레벨 무료 리롤 ${unusedMaxLevelShopRerolls}회를 ${refund}크레딧으로 전환.`);
  }
  const boardAllies = boardUnits();
  if (!boardAllies.length) {
    addLog("보드에 캐릭터를 배치해야 합니다.");
    return;
  }
  const limit = boardLimit?.() ?? Infinity;
  if (boardAllies.length > limit) {
    addLog(`[배치] 현재 ${boardAllies.length}/${limit}명입니다. 배치 한도에 맞게 유닛을 내려주세요.`, { force: true });
    render();
    return;
  }
  const allies = boardAllies.slice();
  const battleRound = pvpBattle ? Math.max(1, Number(options.round) || 1) : state.round;
  const originalBoard = state.board.slice();
  state.busy = true;
  state.selected = null;
  refs.phase.textContent = "전투 중: 양 팀이 자동으로 교전합니다.";
  document.body.classList.add("fighting");
  skillTimeline.clear();
  cinematicTimeline.clear();
  clearSkillVisuals?.();
  try {
  const combatSeed = options.seed || state.nextCombatSeed || createCombatSeed(battleRound, state.debugMode ? "debug" : "pve");
  state.nextCombatSeed = "";
  state.lastCombatSeed = combatSeed;
  state.augmentInheritedThreeStar = false;
  combatRng = createSeededRng(combatSeed);
  const traitCounts = activeTraits();
  state.enemies = pvpBattle ? (options.enemies || []).slice() : makeEnemies();
  allies.forEach((unit) => {
    const critBase = baseCritStats(unit);
    unit.combatBase = {
      maxHp: unit.maxHp,
      hp: unit.hp,
      atk: unit.atk,
      speed: unit.speed,
      skillAmp: unit.skillAmp,
      defense: unit.defense,
      healTargets: unit.healTargets ?? 1,
      critChance: critBase.critChance,
      critDamage: critBase.critDamage,
      skillCritChance: unit.skillCritChance ?? 0,
      skillCritDamage: unit.skillCritDamage ?? 1.5,
      openingCritMultiplier: critBase.openingCritMultiplier,
      lifeSteal: unit.lifeSteal ?? 0,
      damageReduction: unit.damageReduction ?? 0,
      manaGain: unit.manaGain ?? 1,
      skillTargets: unit.skillTargets ?? 1,
      rangeBonus: unit.rangeBonus ?? 0,
      maxMana: unit.maxMana ?? 100,
      maxManaReduction: unit.maxManaReduction ?? 0,
      extraAttackEvery: unit.extraAttackEvery ?? 0,
      extraAttackDamageRatio: unit.extraAttackDamageRatio ?? 1,
      basicAttackExtraTargets: unit.basicAttackExtraTargets ?? 0,
      healReductionOnHit: unit.healReductionOnHit ?? 0,
      healReductionTicks: unit.healReductionTicks ?? 0,
      backlineShieldTargets: unit.backlineShieldTargets ?? 0,
      backlineShieldRatio: unit.backlineShieldRatio ?? 0,
      frontlineShieldTargets: unit.frontlineShieldTargets ?? 0,
      frontlineShieldRatio: unit.frontlineShieldRatio ?? 0,
      pullBacklineTargets: unit.pullBacklineTargets ?? 0,
      openingMana: unit.openingMana ?? 0,
      manaOnHitBonus: unit.manaOnHitBonus ?? 0,
      supportAidHpRatio: unit.supportAidHpRatio ?? 0,
      supportAidDefense: unit.supportAidDefense ?? 0,
      supportAidDamageReduction: unit.supportAidDamageReduction ?? 0,
      duelSameTargetDamageAdd: unit.duelSameTargetDamageAdd ?? 0,
      duelSameTargetLifeStealAdd: unit.duelSameTargetLifeStealAdd ?? 0,
      duelSameTargetMaxStacks: unit.duelSameTargetMaxStacks ?? 0,
      huntMarkTargets: unit.huntMarkTargets ?? 0,
      huntMarkedDamageAdd: unit.huntMarkedDamageAdd ?? 0,
      huntFocusMarked: unit.huntFocusMarked ?? 0,
      huntMarkedDefenseApplyRatio: unit.huntMarkedDefenseApplyRatio ?? 1,
      huntTransferStunMs: unit.huntTransferStunMs ?? 0,
      precisionCritRequired: unit.precisionCritRequired ?? 0,
      precisionStunMs: unit.precisionStunMs ?? 0,
      precisionStunCooldownMs: unit.precisionStunCooldownMs ?? 0,
      spellCastShieldRatio: unit.spellCastShieldRatio ?? 0,
      spellCastShieldDurationMs: unit.spellCastShieldDurationMs ?? 0,
      guardianStrikeEvery: unit.guardianStrikeEvery ?? 0,
      guardianStrikeHpRatio: unit.guardianStrikeHpRatio ?? 0,
      assassinOpeningDamageReduction: unit.assassinOpeningDamageReduction ?? 0,
      assassinOpeningProtectionMs: unit.assassinOpeningProtectionMs ?? 0,
      assassinRearmCritMultiplier: unit.assassinRearmCritMultiplier ?? 0,
      assassinRearmCooldownMs: unit.assassinRearmCooldownMs ?? 0,
    };
    unit.critChance = critBase.critChance;
    unit.critDamage = critBase.critDamage;
    unit.skillCritChance = unit.skillCritChance ?? 0;
    unit.skillCritDamage = unit.skillCritDamage ?? 1.5;
    unit.openingCritMultiplier = critBase.openingCritMultiplier;
  });
  allies.forEach((unit) => prepareCombatUnit(unit, "ally", traitCounts, state, allies));
  const absorptions = combatAbsorptions(allies);
  for (const { rule, host, target } of absorptions) {
    target.status = "suppressed";
    render();
    playSkillVisual?.({ type: "fate-absorb", fromId: host.id, targetIds: [target.id] });
    addLog(`${rule.name}: ${target.name} 제압 / ${host.name}의 쇠사슬 흡수 시작.`);
    await sleep(980);
    applyAbsorbedStats(host, target, rule.effect);
    host.mana = Math.min(unitMaxMana(host), host.openingMana || 0);
    target.hiddenAbsorbed = true;
    target.status = "";
    const targetIndex = allies.indexOf(target);
    if (targetIndex >= 0) allies.splice(targetIndex, 1);
    addLog(`${rule.name} 발동: ${host.name}이 ${target.name}를 흡수했습니다.`);
  }
  prepareDefeatEffects(allies);
  prepareKillEffects(allies);
  const openingHiddenEffects = prepareOpeningEffects(allies);
  for (const rule of openingHiddenEffects) addLog(`${rule.name} 발동.`);
  state.pendingHiddenEffects = [];
  state.precisionCritCounters = {};
  state.traitChainState = {};
  state.augmentManaShareReadyByTrait = {};
  state.enemies.filter(Boolean).forEach((unit) => prepareCombatUnit(
    unit,
    "enemy",
    options.enemyTraits || {},
    pvpBattle ? options.enemyState : null,
    state.enemies.filter(Boolean)
  ));
  state.combatGrid = Array(combatGridSize()).fill(null);
  state.enemies.forEach((unit, index) => {
    if (unit) state.combatGrid[index] = unit;
  });
  state.board.forEach((unit, index) => {
    if (unit && !unit.hiddenAbsorbed) state.combatGrid[balance.battle.enemySlots + index] = unit;
  });
  const hiddenClones = summonHiddenClones(allies);
  if (hiddenClones.length) {
    addLog(`둘이서 하나! 발동: ${hiddenClones.map(({ owner }) => owner.name).join(", ")} 분신 소환.`);
  }
  const openingAugmentEffects = applyOpeningAugments(allies);
  const openingTraitEffects = [
    ...applyOpeningTraitMechanics(allies),
    ...(pvpBattle ? applyOpeningTraitMechanics(state.enemies.filter(Boolean)) : []),
  ];
  beginCombatMetrics(allies);
  const hasTacticalPull = allies.some((unit) => unit.pullBacklineTargets > 0);
  if (hasTacticalPull) {
    renderCombatFrame();
    await sleep(220);
  }
  const diverCount = placeBacklineDivers([...allies, ...state.enemies.filter(Boolean)]);
  const openingUtilities = applyOpeningTeamUtilities(allies, state.enemies);
  const enemyOpeningUtilities = pvpBattle
    ? applyOpeningTeamUtilities(state.enemies.filter(Boolean), allies)
    : { backlineShielded: 0, frontlineShielded: 0, pulledUnits: 0, focusTarget: null };
  if (openingUtilities.pulledUnits) {
    renderCombatFrame();
    await sleep(380);
  }
  const huntMarkedUnits = assignHuntMarks(allies, state.enemies);
  const enemyHuntMarkedUnits = pvpBattle ? assignHuntMarks(state.enemies, allies) : [];
  const boss = living(state.enemies).find((unit) => unit.boss);
  const vanguardShielded = allies.filter((unit) => (unit.traitVanguardShield || 0) > 0).length;
  const sanctuaryShielded = allies.filter((unit) => (unit.traitSanctuaryShield || 0) > 0).length;
  const formationFront = allies.filter((unit) => unit.traitOrbitMode === "front").length;
  const formationBack = allies.filter((unit) => unit.traitOrbitMode === "back").length;
  addLog(boss
    ? `보스전 시작: ${boss.name} 출현!`
    : pvpBattle
      ? `PvP 전투 시작: 아군 ${allies.length}명 vs ${options.opponentName || "상대"} ${living(state.enemies).length}명`
      : `전투 시작: 아군 ${allies.length}명 vs 야생 실험체 ${living(state.enemies).length}명`);
  if (sanctuaryShielded) addLog(`철벽 발동: 가까운 아군 ${sanctuaryShielded}명에게 보호막을 부여했습니다.`);
  if (vanguardShielded) addLog(`선봉 발동: ${vanguardShielded}명이 전투 시작 보호막을 얻었습니다.`);
  if (formationFront || formationBack) addLog(`진형 발동: 전열 ${formationFront}명 체력 강화 / 후열 ${formationBack}명 포격 태세.`);
  if (openingUtilities.backlineShielded) addLog(`중장비 발동: 후열 ${openingUtilities.backlineShielded}명 보호막.`);
  if (openingUtilities.frontlineShielded) addLog(`예술 발동: 전열 ${openingUtilities.frontlineShielded}명 보호막.`);
  if (enemyOpeningUtilities.backlineShielded) addLog(`상대 중장비 발동: 후열 ${enemyOpeningUtilities.backlineShielded}명 보호막.`);
  if (enemyOpeningUtilities.frontlineShielded) addLog(`상대 예술 발동: 전열 ${enemyOpeningUtilities.frontlineShielded}명 보호막.`);
  if (openingUtilities.pulledUnits) {
    addLog(`전술 발동: 적 후열 ${openingUtilities.pulledUnits}명 아군 진영으로 배달.`);
  }
  if (enemyOpeningUtilities.pulledUnits) {
    addLog(`상대 전술 발동: 아군 후열 ${enemyOpeningUtilities.pulledUnits}명 상대 진영으로 배달.`);
  }
  if (huntMarkedUnits.length) addLog(`추적 발동: ${huntMarkedUnits.map((unit) => unit.name).join(", ")} 표식.`);
  if (enemyHuntMarkedUnits.length) addLog(`상대 추적 발동: ${enemyHuntMarkedUnits.map((unit) => unit.name).join(", ")} 표식.`);
  if (diverCount) addLog(`암습 전개: 암습 유닛 ${diverCount}명이 적 후열로 진입했습니다.`);
  render();
  if (openingAugmentEffects.length || openingTraitEffects.length) playCombatEffects([...openingAugmentEffects, ...openingTraitEffects]);

  const simulationStepMs = balance.battle.simulationStepMs ?? 50;
  const renderIntervalMs = balance.battle.renderIntervalMs ?? 100;
  const maxCombatMs = balance.battle.maxCombatMs ?? 30000;
  let nextRenderAt = 0;
  let nextLogAt = 0;
  let lastProgressAt = 0;
  let simulationElapsedMs = 0;
  const combatLogBuffer = [];
  const flushCombatLogs = () => {
    if (!combatLogBuffer.length) return;
    addLog(combatLogBuffer.splice(0, 3).join(" / "));
  };
  combatElapsedMs = 0;
  cinematicElapsedMs = 0;
  augmentTeamRecoveryPulse = 0;
  let accelerationApplied = false;
  const cinematicTimeStopActive = () => (state.combatGrid || [])
    .some((unit) => unit && (unit.timeStopRemainingMs || 0) > 0);
  while (
    living(allies).length
    && (living(state.enemies).length || cinematicTimeStopActive())
    && combatElapsedMs < maxCombatMs
  ) {
    await sleep(simulationStepMs);
    simulationElapsedMs += simulationStepMs;
    if (!accelerationApplied && acceleratedTimeScale > 1 && combatElapsedMs >= accelerationStartMs) {
      accelerationApplied = true;
      updateCombatTimeScale(acceleratedTimeScale);
      addLog(`${(accelerationStartMs / 1000).toFixed(0)}초 경과: 전투 속도 ${acceleratedTimeScale}배로 가속합니다.`);
    }
    const combatStepMs = simulationStepMs * activeCombatTimeScale;
    cinematicElapsedMs += combatStepMs;
    const combatants = [...living(allies), ...living(state.enemies)];
    const tickLogs = [];
    const effects = [];
    let actedThisStep = false;
    const timeStopActive = combatants.some((unit) => (unit.timeStopRemainingMs || 0) > 0);

    if (timeStopActive) {
      advanceTimeStopTimers(state.combatGrid || combatants, combatStepMs);
      const cinematicResult = resolveSkillTimelineEvents(cinematicElapsedMs, cinematicTimeline);
      tickLogs.push(...cinematicResult.messages);
      effects.push(...cinematicResult.effects);
    } else {
      combatElapsedMs += combatStepMs;
      clearCombatStatus(combatants);
      advanceTimedStatuses(combatants, combatStepMs);
      effects.push(...advanceTraitMechanics(combatants, combatStepMs));
      const actors = combatants.sort((a, b) => (a.actionCooldownMs || 0) - (b.actionCooldownMs || 0) || b.speed - a.speed);
      const expiredLastStands = combatants.filter((unit) => unit.fenrirLastStandExpired && unit.hp <= 0);
      if (expiredLastStands.length) {
        tickLogs.push(...expiredLastStands.map((unit) => `${unit.name} 최후의 저항 종료.`));
        for (const unit of expiredLastStands) unit.fenrirLastStandExpired = false;
        removeDeadUnits(expiredLastStands);
      }

      for (const actor of actors) {
        if (actor.hp <= 0) continue;
        if (actor.trainingDummy) continue;
        if (actor.stunRemainingMs > 0 || actor.actionLockRemainingMs > 0 || actor.actionCooldownMs > 0) continue;
        const friends = actor.side === "ally" ? allies : state.enemies;
        const foes = actor.side === "ally" ? state.enemies : allies;
        if (!living(foes).length) break;
        let action;
        let castingSkill = false;
        try {
          castingSkill = actor.mana >= unitMaxMana(actor) && !passiveOnlySkill(actor);
          action = castingSkill ? castSkill(actor, friends, foes) : basicAttack(actor, foes);
          if (castingSkill && actor.mana === 0) {
            const shieldEffect = applySpellCastShield(actor);
            if (shieldEffect) action.effects.push(shieldEffect);
          }
        } catch (error) {
          console.error("[rumia-combat-action]", actor?.name, error);
          addLog(`전투 행동 오류: ${actor.name} 행동을 건너뜁니다.`, { force: true });
          actor.mana = 0;
          actor.actionCooldownMs = balance.battle.moveIntervalMs ?? 500;
          tickLogs.push(`${actor.name} 행동 오류: 이번 행동을 건너뜁니다.`);
          continue;
        }
        actedThisStep = true;
        const overdueMs = Math.min(0, actor.actionCooldownMs || 0);
        actor.actionCooldownMs = Math.max(0, cooldownForAction(actor, action) + overdueMs);
        const augmentResult = resolveAugmentActionEffects(actor, friends, foes, action);
        const traitResult = resolveTraitActionEffects(actor, friends, foes, action, castingSkill);
        if (action.message) tickLogs.push(action.message);
        tickLogs.push(...augmentResult.messages);
        tickLogs.push(...traitResult.messages);
        effects.push(...action.effects);
        effects.push(...augmentResult.effects);
        effects.push(...traitResult.effects);
        if (state.pendingHiddenEffects?.length) effects.push(...state.pendingHiddenEffects.splice(0));
      }

      const timelineResult = resolveSkillTimelineEvents(combatElapsedMs);
      const cinematicResult = resolveSkillTimelineEvents(cinematicElapsedMs, cinematicTimeline);
      tickLogs.push(...timelineResult.messages, ...cinematicResult.messages);
      effects.push(...timelineResult.effects, ...cinematicResult.effects);
      effects.push(...applyTimedAugments(allies));
      const lastSurvivorEffect = applyLastSurvivorAugment(allies);
      if (lastSurvivorEffect) effects.push(lastSurvivorEffect);
    }

    if (actedThisStep || tickLogs.length || effects.length || timeStopActive) {
      lastProgressAt = simulationElapsedMs;
    } else if (simulationElapsedMs - lastProgressAt > 3000) {
      addLog("전투 진행 정체 감지: 남은 예약/상태를 정리하고 라운드를 종료합니다.", { force: true });
      addLog("전투 진행 정체 감지: 남은 예약/상태를 정리하고 라운드를 종료합니다.");
      break;
    }

    if (tickLogs.length) combatLogBuffer.push(tickLogs.slice(0, 3).join(" / "));
    if (simulationElapsedMs >= nextLogAt) {
      flushCombatLogs();
      nextLogAt = simulationElapsedMs + 250;
    }
    const shouldRender = simulationElapsedMs >= nextRenderAt;
    if (shouldRender) {
      const speedLabel = activeCombatTimeScale > 1 ? ` · ${activeCombatTimeScale}배속` : "";
      refs.phase.textContent = `전투 중: ${(combatElapsedMs / 1000).toFixed(1)}초${speedLabel} · 아군 ${living(allies).length}명 / 적 ${living(state.enemies).length}명`;
      renderCombatFrame();
      nextRenderAt = simulationElapsedMs + renderIntervalMs;
    }
    playCombatEffects(effects);
  }
  updateCombatTimeScale(1);
  flushCombatLogs();
  finishCombatMetrics();

  const win = living(allies).length > 0 && living(state.enemies).length === 0;
  const wasBossRound = isBossRound();
  const survivors = win ? living(allies).length : living(state.enemies).length;
  const frontlineSurvivalGold = win ? selectedAugmentEffects("frontlineSurvivalGold").reduce((sum, effect) => {
    const survivorsInFront = living(allies).filter((unit) => {
      const slot = unitSlot(unit);
      return slot && slot.y <= allyStartRow() + 1;
    }).length;
    return sum + Math.min(Number(effect.maxGold) || 0, survivorsInFront * (Number(effect.goldPerSurvivor) || 0));
  }, 0) : 0;
  document.body.classList.remove("fighting");
  state.busy = false;
  if (!pvpBattle) state.round += 1;
  state.combatGrid = null;
  state.precisionCritCounters = {};
  skillTimeline.clear();
  cinematicTimeline.clear();
  if (!pvpBattle) addXp(balance.player.combatXp, "전투 보상");
  for (const unit of boardAllies) {
    if (unit.combatBase) {
      unit.maxHp = unit.combatBase.maxHp;
      unit.atk = unit.combatBase.atk;
      unit.speed = unit.combatBase.speed;
      unit.skillAmp = unit.combatBase.skillAmp;
      unit.defense = unit.combatBase.defense;
      unit.healTargets = unit.combatBase.healTargets;
      unit.critChance = unit.combatBase.critChance;
      unit.critDamage = unit.combatBase.critDamage;
      unit.skillCritChance = unit.combatBase.skillCritChance;
      unit.skillCritDamage = unit.combatBase.skillCritDamage;
      unit.openingCritMultiplier = unit.combatBase.openingCritMultiplier;
      unit.lifeSteal = unit.combatBase.lifeSteal;
      unit.damageReduction = unit.combatBase.damageReduction;
      unit.manaGain = unit.combatBase.manaGain;
      unit.skillTargets = unit.combatBase.skillTargets;
      unit.rangeBonus = unit.combatBase.rangeBonus;
      unit.maxMana = unit.combatBase.maxMana;
      unit.maxManaReduction = unit.combatBase.maxManaReduction;
      unit.extraAttackEvery = unit.combatBase.extraAttackEvery;
      unit.extraAttackDamageRatio = unit.combatBase.extraAttackDamageRatio;
      unit.basicAttackExtraTargets = unit.combatBase.basicAttackExtraTargets;
      unit.healReductionOnHit = unit.combatBase.healReductionOnHit;
      unit.healReductionTicks = unit.combatBase.healReductionTicks;
      unit.backlineShieldTargets = unit.combatBase.backlineShieldTargets;
      unit.backlineShieldRatio = unit.combatBase.backlineShieldRatio;
      unit.frontlineShieldTargets = unit.combatBase.frontlineShieldTargets;
      unit.frontlineShieldRatio = unit.combatBase.frontlineShieldRatio;
      unit.pullBacklineTargets = unit.combatBase.pullBacklineTargets;
      unit.openingMana = unit.combatBase.openingMana;
      unit.manaOnHitBonus = unit.combatBase.manaOnHitBonus;
      unit.supportAidHpRatio = unit.combatBase.supportAidHpRatio;
      unit.supportAidDefense = unit.combatBase.supportAidDefense;
      unit.supportAidDamageReduction = unit.combatBase.supportAidDamageReduction;
      unit.duelSameTargetDamageAdd = unit.combatBase.duelSameTargetDamageAdd;
      unit.duelSameTargetLifeStealAdd = unit.combatBase.duelSameTargetLifeStealAdd;
      unit.duelSameTargetMaxStacks = unit.combatBase.duelSameTargetMaxStacks;
      unit.huntMarkTargets = unit.combatBase.huntMarkTargets;
      unit.huntMarkedDamageAdd = unit.combatBase.huntMarkedDamageAdd;
      unit.huntFocusMarked = unit.combatBase.huntFocusMarked;
      unit.huntMarkedDefenseApplyRatio = unit.combatBase.huntMarkedDefenseApplyRatio;
      unit.huntTransferStunMs = unit.combatBase.huntTransferStunMs;
      unit.precisionCritRequired = unit.combatBase.precisionCritRequired;
      unit.precisionStunMs = unit.combatBase.precisionStunMs;
      unit.precisionStunCooldownMs = unit.combatBase.precisionStunCooldownMs;
      unit.spellCastShieldRatio = unit.combatBase.spellCastShieldRatio;
      unit.spellCastShieldDurationMs = unit.combatBase.spellCastShieldDurationMs;
      unit.guardianStrikeEvery = unit.combatBase.guardianStrikeEvery;
      unit.guardianStrikeHpRatio = unit.combatBase.guardianStrikeHpRatio;
      unit.assassinOpeningDamageReduction = unit.combatBase.assassinOpeningDamageReduction;
      unit.assassinOpeningProtectionMs = unit.combatBase.assassinOpeningProtectionMs;
      unit.assassinRearmCritMultiplier = unit.combatBase.assassinRearmCritMultiplier;
      unit.assassinRearmCooldownMs = unit.combatBase.assassinRearmCooldownMs;
      unit.huntMarked = false;
      unit.huntMarkRank = 0;
      delete unit.combatBase;
    }
    delete unit._skillCriticalQueue;
    delete unit.supportAidBuff;
    unit.duelSameTargetId = null;
    unit.duelSameTargetStacks = 0;
    unit.fenrirLastStandUsed = false;
    unit.fenrirLastStandActive = false;
    unit.fenrirLastStandExpired = false;
    unit.fenrirLastStandRemainingMs = 0;
    unit.fenrirLastStandDurationMs = 0;
    unit.fenrirLastStandSpeedDelta = 0;
    unit.hp = unit.maxHp;
    unit.mana = 0;
    unit.status = "";
    unit.stunRemainingMs = 0;
    unit.stunDurationMs = 0;
    unit.actionLockRemainingMs = 0;
    unit.actionLockDurationMs = 0;
    unit.manaLockRemainingMs = 0;
    unit.manaLockDurationMs = 0;
    unit.rootRemainingMs = 0;
    unit.rootDurationMs = 0;
    unit.peaceRemainingMs = 0;
    unit.peaceDurationMs = 0;
    unit.lifeShareRemainingMs = 0;
    unit.lifeShareDurationMs = 0;
    unit.lifeSharePairId = null;
    unit.lifeSharePartnerId = null;
    unit.shawlCurtainRemainingMs = 0;
    unit.shawlCurtainDurationMs = 0;
    unit.shieldDefenseRemainingMs = 0;
    unit.shieldDefenseDurationMs = 0;
    unit.immuneRemainingMs = 0;
    unit.immuneDurationMs = 0;
    unit.actionCooldownMs = 0;
    unit.shield = 0;
    unit.leniShield = 0;
    unit.witchShield = 0;
    unit.witchShieldRemainingMs = 0;
    unit.witchShieldDurationMs = 0;
    unit.mirkaShield = 0;
    unit.mirkaShieldRemainingMs = 0;
    unit.mirkaShieldDurationMs = 0;
    unit.theodoreShield = 0;
    unit.theodoreShieldRemainingMs = 0;
    unit.theodoreShieldDurationMs = 0;
    unit.seresShield = 0;
    unit.seresShieldRemainingMs = 0;
    unit.seresShieldDurationMs = 0;
    delete unit.luciaCrystalTargets;
    unit.sanctuaryRemainingMs = 0;
    unit.nickyGuardRemainingMs = 0;
    unit.nickyCounterReady = 0;
    unit.karlaHarpoonCasts = 0;
    unit.assassinOpeningProtectionRemainingMs = 0;
    unit.assassinRearmReady = false;
    unit.assassinRearmReadyAt = 0;
    unit.precisionStunReadyAt = 0;
    unit.openingDiverTargetId = null;
    unit.healReduction = 0;
    unit.healReductionRemainingMs = 0;
    unit.healReductionDurationMs = 0;
    unit.basicAttackCount = 0;
    unit.samjaeMarks = 0;
    unit.flameAttacks = 0;
    unit.mealTimeCasts = 0;
    unit.bihyungEnhancedAttacks = 0;
    unit.garnetIronMaiden = null;
    unit.killContributors = null;
    unit.biancaReignUsed = false;
    unit.focusTargetId = null;
    unit.forcedFocusTargetId = null;
    unit.tacticalTarget = false;
    unit.lenoxPulledTarget = false;
    unit.hiddenAbsorbed = false;
    unit.hiddenDefeatHandled = false;
    delete unit.hiddenDefeatEffects;
    delete unit.hiddenKillEffects;
    delete unit.hiddenFeastEffects;
    delete unit.hiddenPaintMarker;
    delete unit.hiddenPaintDetonator;
    delete unit.hiddenKillBlink;
    delete unit.hiddenLenoxPullGrowth;
    delete unit.hiddenKillGrowth;
    delete unit.hiddenCloneSummon;
    delete unit.hiddenExclusiveRescue;
    delete unit.hiddenExclusivePartnerId;
    delete unit.hiddenExclusiveRescueState;
    delete unit.killContributors;
    delete unit.fusedSkillRole;
    delete unit.fusedSkillName;
    unit.hasPickedOpeningTarget = false;
    unit.hasUsedOpeningCrit = false;
    delete unit.augmentBasicAttackStacks;
    delete unit.augmentChainLightningReadyAt;
    delete unit.augmentCorrosionHits;
    delete unit.augmentCurseStacks;
    delete unit.augmentAmpRelayBonus;
    delete unit.augmentAmpRelayRemainingMs;
    delete unit.augmentAmpRelayDurationMs;
    delete unit.augmentDamageTakenAdd;
    delete unit.augmentFirstAttackDone;
    delete unit.augmentKillCombatStacks;
    delete unit.augmentLastSurvivorApplied;
    delete unit.augmentLenoxSuppressSeconds;
    delete unit.augmentManaShareReadyAt;
    delete unit.augmentSameTargetStacks;
    delete unit.augmentThreeStarRevived;
    delete unit.augmentWarmupStacks;
    delete unit.lukeCleaningBoost;
    delete unit.theodoreAssistReadyAt;
    for (const key of Object.keys(unit)) {
      if (key.startsWith("augmentLowHp")) delete unit[key];
    }
  }
  state.board = originalBoard;
  clearSkillVisuals?.();
  state.pendingHiddenEffects = [];
  state.augmentInheritedThreeStar = false;
  state.temporaryBoosts = {
    hp: 0,
    atk: 0,
    skillAmp: 0,
  };
  if (pvpBattle) {
    const damage = Math.max(1, Math.min(20, survivorStarDamage(win ? allies : state.enemies)));
    state.lastCombatResult = {
      seed: state.lastCombatSeed,
      round: battleRound,
      win,
      survivors,
      damage,
      hp: state.hp,
      allyMetrics: (state.lastCombatMetrics || []).map((metric) => ({
        name: metric.name,
        damageDone: Math.round(metric.damageDone || 0),
        damageTaken: Math.round(metric.damageTaken || 0),
        healingDone: Math.round(metric.healingDone || 0),
      })),
      remainingEnemies: living(state.enemies).map((unit) => ({
        name: unit.name,
        hp: Math.round(unit.hp),
        mana: Math.round(unit.mana || 0),
      })),
    };
    refs.phase.textContent = options.replay
      ? `${options.opponentName || "상대"}와의 이전 전투 재생이 끝났습니다.`
      : win
        ? `${options.opponentName || "상대"}에게 승리했습니다. 결과를 확정하는 중입니다.`
        : `${options.opponentName || "상대"}에게 패배했습니다. 결과를 확정하는 중입니다.`;
    state.enemies = [];
    clearSkillVisuals?.();
    render();
    return state.lastCombatResult;
  }
  applyPandoraBench();
  if (win) {
    grantRoundIncome(true);
    if (frontlineSurvivalGold > 0) {
      state.gold += frontlineSurvivalGold;
      addLog(`전방 보급 증강: ${frontlineSurvivalGold}크레딧 획득.`);
    }
    addLog(`승리! 생존 ${survivors}명.`);
    refs.phase.textContent = "승리했습니다. 다음 전투를 준비하세요.";
    offerAugments?.(battleRound);
  } else {
    const previousHp = state.hp;
    const damage = wasBossRound ? state.hp : Math.min(20, survivorStarDamage(state.enemies));
    state.hp = Math.max(0, state.hp - damage);
    const iceShieldTriggered = previousHp > 0 && state.hp === 0 && state.lumiIceShieldReady;
    if (iceShieldTriggered) {
      state.hp = 1;
      state.lumiIceShieldReady = false;
      addLog("얼음 방패 발동: 치명 피해를 막고 체력 1로 살아남았습니다.", { force: true });
    } else if (previousHp > 0 && state.hp === 0) {
      captureDeathRecord(battleRound, originalBoard);
    }
    grantRoundIncome(false);
    addLog(`패배. 남은 적 ${survivors}명. 체력 ${Math.max(0, previousHp - state.hp)} 감소.`);
    refs.phase.textContent = state.hp ? "패배했습니다. 조합을 재정비하세요." : "체력이 0이 되었습니다. 랭킹을 등록할 수 있습니다.";
    if (state.gameMode === "pvp") offerAugments?.(battleRound);
  }
  if (state.hp > 0) offerLumiShop?.(battleRound);
  state.lastCombatResult = {
    seed: state.lastCombatSeed,
    round: battleRound,
    win,
    survivors,
    hp: state.hp,
    allyMetrics: (state.lastCombatMetrics || [])
      .map((metric) => ({
        name: metric.name,
        damageDone: Math.round(metric.damageDone || 0),
        damageTaken: Math.round(metric.damageTaken || 0),
        healingDone: Math.round(metric.healingDone || 0),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    remainingEnemies: living(state.enemies)
      .map((unit) => ({ name: unit.name, hp: Math.round(unit.hp), mana: Math.round(unit.mana || 0) }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.hp - b.hp),
  };
  state.enemies = [];
  if (state.shopLocked) {
    addLog("상점 잠금 유지: 현재 상점을 보존합니다.");
    render();
  } else {
    rollShop();
  }
  return state.lastCombatResult;
  } catch (error) {
    updateCombatTimeScale(1);
    console.error("[rumia-combat-stall-guard]", error);
    unlockCombatUi(`전투 처리 오류 감지: ${error?.message || error || "unknown"} / 전투 상태를 복구했습니다.`);
    addLog(`전투 처리 오류 감지: ${error?.message || error || "unknown"} / 전투 상태를 복구했습니다.`, { force: true });
    addLog("전투 처리 오류 감지: 전투 상태를 복구했습니다.");
    document.body.classList.remove("fighting");
    state.busy = false;
    state.combatGrid = null;
    state.enemies = [];
    state.board = originalBoard;
    state.precisionCritCounters = {};
    state.pendingHiddenEffects = [];
    skillTimeline.clear();
    cinematicTimeline.clear();
    try {
      clearSkillVisuals?.();
    } catch (clearError) {
      console.warn("[rumia-combat-recover-clear]", clearError);
    }
    for (const unit of boardAllies) {
      if (!unit) continue;
      if (unit.combatBase) {
        unit.maxHp = unit.combatBase.maxHp;
        unit.atk = unit.combatBase.atk;
        unit.speed = unit.combatBase.speed;
        unit.skillAmp = unit.combatBase.skillAmp;
        unit.defense = unit.combatBase.defense;
        unit.damageReduction = unit.combatBase.damageReduction;
        unit.supportAidHpRatio = unit.combatBase.supportAidHpRatio;
        unit.supportAidDefense = unit.combatBase.supportAidDefense;
        unit.supportAidDamageReduction = unit.combatBase.supportAidDamageReduction;
        unit.duelSameTargetDamageAdd = unit.combatBase.duelSameTargetDamageAdd;
        unit.duelSameTargetLifeStealAdd = unit.combatBase.duelSameTargetLifeStealAdd;
        unit.duelSameTargetMaxStacks = unit.combatBase.duelSameTargetMaxStacks;
        unit.huntMarkTargets = unit.combatBase.huntMarkTargets;
        unit.huntMarkedDamageAdd = unit.combatBase.huntMarkedDamageAdd;
        unit.huntFocusMarked = unit.combatBase.huntFocusMarked;
        unit.huntMarkedDefenseApplyRatio = unit.combatBase.huntMarkedDefenseApplyRatio;
        unit.huntTransferStunMs = unit.combatBase.huntTransferStunMs;
        unit.precisionCritRequired = unit.combatBase.precisionCritRequired;
        unit.precisionStunMs = unit.combatBase.precisionStunMs;
        unit.precisionStunCooldownMs = unit.combatBase.precisionStunCooldownMs;
        unit.spellCastShieldRatio = unit.combatBase.spellCastShieldRatio;
        unit.spellCastShieldDurationMs = unit.combatBase.spellCastShieldDurationMs;
        unit.guardianStrikeEvery = unit.combatBase.guardianStrikeEvery;
        unit.guardianStrikeHpRatio = unit.combatBase.guardianStrikeHpRatio;
        unit.assassinOpeningDamageReduction = unit.combatBase.assassinOpeningDamageReduction;
        unit.assassinOpeningProtectionMs = unit.combatBase.assassinOpeningProtectionMs;
        unit.assassinRearmCritMultiplier = unit.combatBase.assassinRearmCritMultiplier;
        unit.assassinRearmCooldownMs = unit.combatBase.assassinRearmCooldownMs;
        unit.huntMarked = false;
        unit.huntMarkRank = 0;
        delete unit.combatBase;
      }
      delete unit.supportAidBuff;
      unit.duelSameTargetId = null;
      unit.duelSameTargetStacks = 0;
      unit.fenrirLastStandUsed = false;
      unit.fenrirLastStandActive = false;
      unit.fenrirLastStandExpired = false;
      unit.fenrirLastStandRemainingMs = 0;
      unit.fenrirLastStandDurationMs = 0;
      unit.fenrirLastStandSpeedDelta = 0;
      unit.hp = unit.maxHp;
      unit.mana = 0;
      unit.status = "";
      unit.actionCooldownMs = 0;
      unit.actionLockRemainingMs = 0;
      unit.actionLockDurationMs = 0;
      unit.manaLockRemainingMs = 0;
      unit.manaLockDurationMs = 0;
      unit.shield = 0;
      unit.leniShield = 0;
      unit.witchShield = 0;
      unit.witchShieldRemainingMs = 0;
      unit.witchShieldDurationMs = 0;
      unit.assassinOpeningProtectionRemainingMs = 0;
      unit.assassinRearmReady = false;
      unit.assassinRearmReadyAt = 0;
      unit.precisionStunReadyAt = 0;
      unit.openingDiverTargetId = null;
      unit.focusTargetId = null;
      unit.forcedFocusTargetId = null;
      unit.killContributors = null;
      unit.hiddenAbsorbed = false;
    }
    refs.phase.textContent = "전투 처리 오류가 발생해 상태를 복구했습니다. 다시 전투를 시작할 수 있습니다.";
    render();
  }
}


  return {
    currentBossInfo,
    isBossRound,
    previewBossEnemies,
    simulate,
  };
}

