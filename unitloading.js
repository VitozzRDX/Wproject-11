import { State } from './state.js';
import { hexToPixel } from './hexUtils.js';
import { Rules } from './rules.js';

// Отрисованный размер юнита (в пикселях на сцене). Исходные гифки — 48×48;
// 46 даёт ~5% уменьшение. Все оверлеи, стакинг и центрирование используют эту константу.
export const UNIT_IMAGE_SIZE = 46;

// ---------------------------------------------------------------------------
// Цепочка наследования — единая для юнитов и оружия
// ---------------------------------------------------------------------------
const Unit             = { state: 'ready' };

// --- Ветвь: пехота (сама двигается, имеет morale) ---
const Infantry         = { ...Unit, category: 'infantry',
                                    broken: false,        // morale-broken (провалил MC, в rout)
                                    hasStartedMoving: false, movementCompleted: false,
                                    leaderBonus: 0, roadBonus: 1, usedWoodsRoad: false,
                                    pinned: false, wounded: false, exhausted: false, wasExhaustedLastTurn: false,
                                    doubleTime: false, assaultMovement: false,
                                    desperationMorale: false,
                                    mf_spent_in_current_hex: 0,
                                    smokeAttempted: false,   // сбрасывается в начале MPh (TODO при phase transitions)
                                    prepFired: false,        // отстрелялся в PFPh → блок мува в MPh + блок AFPh
                                    advFired: false,         // отстрелялся в AFPh → нельзя стрелять снова в AFPh
                                    mustRout: false,         // сломанный юнит, обязан раутиться в RtPh
                                    canRoutVoluntarily: false,   // 3.6: сломан, под DM, не обязан — может раутиться добровольно в этой RtPh
                                    advMoved: false,         // уже сделал Advance в этой APh → повторно нельзя
                                    inRouting: false,        // выбран как активный router (жёлтая рамка)
                                    keuIDsList: [],          // ids enemy с LoS до юнита при mustRout (persistent RtPh)
                                    shelterHexes: [],        // потенциальные укрытия для раута (RtPh cache)
                                    chosenShelter: null,     // {col,row} выбранного destination или null
                                    hexToHexesCostsMap: null,// Map — цены от юнита до каждого хекса (RtPh)
                                    routPathHexes: null,     // Set ключей коридора (заполняется в PickShelter)
                                    routMinCostToShelter: null, // Map — цены от каждого хекса до shelter'а (для Low Crawl)
                                    routComputed: false,     // флаг: SelectRouter уже отработал
                                    usedLowCrawl: false,     // ставится handler'ом LowCrawl (для F пока всегда false)
                                    kia: false,              // временный "KIA" визуал перед удалением юнита
                                    escortingRouter: null,   // id router'а которого сопровождает (для leader'а)
                                    selectedForAdvance: false, // выделен для advance-хода (APh)
                                    selectedForSetup: false,   // выделен в setup-фазе (пул или карта)
                                    inSetupPool: false,        // true пока юнит стоит в setup-панели (hex=null)
                                    ccSelected: false,         // выделен в CC-панели (CCPh)
                                    inMelee: false,            // Melee — CC не разрешён, гекс остаётся CC-hex
                                    transferSelected: false,   // выделен в transfer-панели (RPh)
                                    recoveryAttempted: false,  // юнит уже пытался recovery в этом RPh
                                    repairAttempted: false,    // юнит уже пытался repair в этом RPh
                                    selfRallyAttempted: false, // юнит уже пытался self-rally в этом RPh
                                    selfRallyHighlight: false, // подсветка eligible для self-rally (визуал через recoveryRect)
                                    selfRallySelected: false,  // юнит выбран для SelfRallyAttempt (selectRect)
                                    unitRallyAttempted: false, // юнит уже пытался unit-rally в этом RPh
                                    unitRallyHighlight: false, // подсветка eligible для unit-rally (recoveryRect)
                                    unitRallySelected: false,  // юнит выбран для UnitRallyAttempt (selectRect)
                                    dmRemovalHighlight: false, // подсветка — DM будет снят на NextPhase (RPh step h)
                                    DMkept: false };           // игрок кликнул по подсвеченному → DM остаётся
const Squad            = { ...Infantry, type: 'squad', mf: 4, leaderBonus: 2, firingStatus: ' ', ipc: 3 };   // MMC
const Leader           = { ...Infantry, type: 'leader', mf: 6, quality: 'Elite', ipc: 1, directedFirers: null, firingStatus: ' ' };                    // SMC
const GermanSquad_1st   = { ...Squad,  nation: 'german',   quality: '1stLine' };
const SovietSquad_Elite = { ...Squad,  nation: 'soviet',   quality: 'Elite'   };
const AmericanSquad     = { ...Squad,  nation: 'american', quality: 'Elite'   };
const GermanLeader      = { ...Leader, nation: 'german' };
const SovietLeader      = { ...Leader, nation: 'soviet' };
const AmericanLeader    = { ...Leader, nation: 'american' };

// --- Ветвь: переносимые предметы (SW, guns) — требуют possessor ---
const CarriedItem      = { ...Unit, category: 'carried',
                                    possessorId: null,
                                    movedThisMPh: false,   // подобран/дропнут/пронесён в текущей MPh
                                    broken: false,         // weapon-jam / malfunction (B# сработал)
                                    transferSelected: false, // выделен в transfer-панели (RPh)
                                    recoveryHighlight: false }; // подсвечен как eligible для recovery (RPh)
const SW               = { ...CarriedItem, type: 'SW', firingStatus: ' ' };
const MG               = { ...SW, kind: 'MG' };

// ---------------------------------------------------------------------------
// Шаблоны — только уникальные цифры
// ---------------------------------------------------------------------------
export const TEMPLATES = {
  // German squads (chain: 468 → 467 → 447 → 436; 548 → 447 → 436)
  'ge_468': { ...GermanSquad_1st, quality: 'Elite',     firepower: 4, range: 6, morale: 8, brokenMorale: 8, src: './graf/ge468S.gif', brokenSrc: './graf/ge468Saeb.gif', halfSquad: 'ge_248', lowerQuality: 'ge_467' },
  'ge_548': { ...GermanSquad_1st, quality: 'Elite',     firepower: 5, range: 4, morale: 8, brokenMorale: 8, src: './graf/ge548S.gif', brokenSrc: './graf/ge468Saeb.gif', halfSquad: 'ge_238', lowerQuality: 'ge_447' },
  'ge_467': { ...GermanSquad_1st, quality: '1stLine',   firepower: 4, range: 6, morale: 7, brokenMorale: 7, src: './graf/ge467S.gif', brokenSrc: './graf/geh7b.gif',     halfSquad: 'ge_247', lowerQuality: 'ge_447', smokeExponent: 4 },
  'ge_447': { ...GermanSquad_1st, quality: '2ndLine',   firepower: 4, range: 4, morale: 7, brokenMorale: 7, src: './graf/ge447S.gif', brokenSrc: './graf/geh7b.gif',     halfSquad: 'ge_237', lowerQuality: 'ge_436' },
  'ge_436': { ...GermanSquad_1st, quality: 'Conscript', firepower: 4, range: 3, morale: 6, brokenMorale: 6, src: './graf/ge436S.gif', brokenSrc: './graf/geh6b.gif',     halfSquad: 'ge_236' },

  // German half-squads (chain: 248 → 247 → 237 → 236; 238 → 237 → 236)
  'ge_248': { ...GermanSquad_1st, quality: 'Elite',     firepower: 2, range: 4, morale: 8, brokenMorale: 8, size: 'halfSquad', src: './graf/ge248H.gif', brokenSrc: './graf/ge248Haeb.gif', lowerQuality: 'ge_247' },
  'ge_238': { ...GermanSquad_1st, quality: 'Elite',     firepower: 2, range: 3, morale: 8, brokenMorale: 8, size: 'halfSquad', src: './graf/ge238H.gif', brokenSrc: './graf/ge248Haeb.gif', lowerQuality: 'ge_237' },
  'ge_247': { ...GermanSquad_1st, quality: '1stLine',   firepower: 2, range: 4, morale: 7, brokenMorale: 7, size: 'halfSquad', src: './graf/ge247H.gif', brokenSrc: './graf/geh7b.gif',     lowerQuality: 'ge_237' },
  'ge_237': { ...GermanSquad_1st, quality: '2ndLine',   firepower: 2, range: 3, morale: 7, brokenMorale: 7, size: 'halfSquad', src: './graf/ge237H.gif', brokenSrc: './graf/geh7b.gif',     lowerQuality: 'ge_236' },
  'ge_236': { ...GermanSquad_1st, quality: 'Conscript', firepower: 2, range: 3, morale: 6, brokenMorale: 6, size: 'halfSquad', src: './graf/ge236H.gif', brokenSrc: './graf/geh6b.gif' },

  // Soviet squads (chain: 458 → 447 → 426; 628 → 527 → 426)
  'so_458': { ...SovietSquad_Elite, quality: 'Elite',     firepower: 4, range: 5, morale: 8, brokenMorale: 8, src: './graf/ru458S.gif', brokenSrc: './graf/ruH8b.gif', halfSquad: 'so_248', lowerQuality: 'so_447' },
  'so_628': { ...SovietSquad_Elite, quality: 'Elite',     firepower: 6, range: 2, morale: 8, brokenMorale: 8, src: './graf/ru628S.gif', brokenSrc: './graf/ruH8b.gif', halfSquad: 'so_328', lowerQuality: 'so_527' },
  'so_447': { ...SovietSquad_Elite, quality: '1stLine',   firepower: 4, range: 4, morale: 7, brokenMorale: 7, src: './graf/ru447S.gif', brokenSrc: './graf/ruh7b.gif', halfSquad: 'so_237', lowerQuality: 'so_426' },
  'so_527': { ...SovietSquad_Elite, quality: '1stLine',   firepower: 5, range: 2, morale: 7, brokenMorale: 7, src: './graf/ru527S.gif', brokenSrc: './graf/ruh7b.gif', halfSquad: 'so_227', lowerQuality: 'so_426' },
  'so_426': { ...SovietSquad_Elite, quality: 'Conscript', firepower: 4, range: 2, morale: 6, brokenMorale: 6, src: './graf/ru426S.gif', brokenSrc: './graf/ruh6b.gif', halfSquad: 'so_226' },

  // Soviet half-squads (chain: 248 → 237 → 226; 328 → 227 → 226)
  'so_248': { ...SovietSquad_Elite, quality: 'Elite',     firepower: 2, range: 4, morale: 8, brokenMorale: 8, size: 'halfSquad', src: './graf/ru248H.gif', brokenSrc: './graf/ruH8b.gif', lowerQuality: 'so_237' },
  'so_328': { ...SovietSquad_Elite, quality: 'Elite',     firepower: 3, range: 2, morale: 8, brokenMorale: 8, size: 'halfSquad', src: './graf/ru328H.gif', brokenSrc: './graf/ruH8b.gif', lowerQuality: 'so_227' },
  'so_237': { ...SovietSquad_Elite, quality: '1stLine',   firepower: 2, range: 3, morale: 7, brokenMorale: 7, size: 'halfSquad', src: './graf/ru237H.gif', brokenSrc: './graf/ruh7b.gif', lowerQuality: 'so_226' },
  'so_227': { ...SovietSquad_Elite, quality: '1stLine',   firepower: 2, range: 2, morale: 7, brokenMorale: 7, size: 'halfSquad', src: './graf/ru227H.gif', brokenSrc: './graf/ruh7b.gif', lowerQuality: 'so_226' },
  'so_226': { ...SovietSquad_Elite, quality: 'Conscript', firepower: 2, range: 2, morale: 6, brokenMorale: 6, size: 'halfSquad', src: './graf/ru226H.gif', brokenSrc: './graf/ruh6b.gif' },

  'ge_L91': { ...GermanLeader, morale: 9, brokenMorale: 9, leadershipModifier: -1, selfRally: true, src: './graf/geL91.gif', brokenSrc: './graf/geL91b.gif' },
  'ge_L81': { ...GermanLeader, morale: 8, brokenMorale: 8, leadershipModifier: -1, selfRally: true, src: './graf/geL81.gif', brokenSrc: './graf/geL81b.gif' },
  'ge_L80': { ...GermanLeader, morale: 8, brokenMorale: 8, leadershipModifier:  0, selfRally: true, src: './graf/geL80.gif', brokenSrc: './graf/geL80b.gif' },
  'ge_L70': { ...GermanLeader, morale: 7, brokenMorale: 7, leadershipModifier:  0, selfRally: true, src: './graf/geL70.gif', brokenSrc: './graf/geL70b.gif' },
  'so_L61': { ...SovietLeader, morale: 6, brokenMorale: 6, leadershipModifier: -1, selfRally: true, src: './graf/ruL61.gif', brokenSrc: './graf/ruL61b.gif' },
  'so_L81': { ...SovietLeader, morale: 8, brokenMorale: 8, leadershipModifier: -1, selfRally: true, src: './graf/ruL81.gif', brokenSrc: './graf/ruL81b.gif' },

  // American squads / HS (elr=20 explicit — не подвержены quality reduce в этом сценарии)
  'am_667': { ...AmericanSquad, quality: 'Elite',   firepower: 6, range: 6, morale: 7, brokenMorale: 7, smokeExponent: 3, elr: 20, lowerQuality: null, halfSquad: 'am_347', selfRally: true, underlinedFP: true, src: './graf/am667S.gif', brokenSrc: './graf/amc7b.gif' },
  'am_347': { ...AmericanSquad, quality: 'Elite',   firepower: 3, range: 4, morale: 7, brokenMorale: 7, size: 'halfSquad', underlinedFP: true, src: './graf/am347H.gif', brokenSrc: './graf/amc7b.gif' },
  'am_536': { ...AmericanSquad, quality: '2ndLine', firepower: 5, range: 3, morale: 6, brokenMorale: 6, smokeExponent: 2, elr: 20, lowerQuality: null, halfSquad: 'am_226', underlinedFP: true, src: './graf/am536S.gif', brokenSrc: './graf/amh6b.gif' },
  'am_226': { ...AmericanSquad, quality: '2ndLine', firepower: 2, range: 2, morale: 6, brokenMorale: 6, size: 'halfSquad', src: './graf/am226H.gif', brokenSrc: './graf/amh6b.gif' },

  // American leaders
  'am_L92': { ...AmericanLeader, morale: 9, brokenMorale: 9, leadershipModifier: -2, selfRally: true, src: './graf/amL92.gif', brokenSrc: './graf/amL92b.gif' },
  'am_L81': { ...AmericanLeader, morale: 8, brokenMorale: 8, leadershipModifier: -1, selfRally: true, src: './graf/amL81.gif', brokenSrc: './graf/amL81b.gif' },

  // --- Оружие ---
  'ru_LMG': { ...MG, nation: 'soviet', firepower: 2, range: 6, mgClass: 'LMG',
              breakdownNumber: 11, rof: 1, repairNumber: 2, portagePoints: 1,
              src: './graf/ruLMG.gif', brokenSrc: './graf/ruLMGb.gif' },
  'ru_HMG': { ...MG, nation: 'soviet', firepower: 6, range: 12, mgClass: 'HMG',
              breakdownNumber: 12, rof: 3, repairNumber: 3, portagePoints: 5,
              src: './graf/ruHMG.gif', brokenSrc: './graf/ruHMGb.gif' },
  'ge_HMG': { ...MG, nation: 'german', firepower: 7, range: 16, mgClass: 'HMG',
              breakdownNumber: 12, rof: 3, repairNumber: 3, portagePoints: 4,
              src: './graf/geHMG.gif', brokenSrc: './graf/geHMGb.gif' },
  'ge_LMG': { ...MG, nation: 'german', firepower: 3, range: 8, mgClass: 'LMG',
              breakdownNumber: 12, rof: 1, repairNumber: 1, portagePoints: 1,
              src: './graf/geLMG.gif', brokenSrc: './graf/geLMGb.gif' },
  'ge_MMG': { ...MG, nation: 'german', firepower: 5, range: 12, mgClass: 'MMG',
              breakdownNumber: 12, rof: 2, repairNumber: 2, portagePoints: 3,
              src: './graf/geMMG.gif', brokenSrc: './graf/geMMGb.gif' },
  'am_MMG': { ...MG, nation: 'american', firepower: 5, range: 12, mgClass: 'MMG',
              breakdownNumber: 12, rof: 2, repairNumber: 2, portagePoints: 3,
              src: './graf/amMMG.gif', brokenSrc: './graf/amMMGb.gif' },
};

const IMAGE_CACHE = {};   // src → HTMLImageElement (готовая картинка)

// Асинхронный loader с кэшем. Повторный вызов отдаёт тот же результат мгновенно.
export function loadImage(src) {
    if (IMAGE_CACHE[src]) return Promise.resolve(IMAGE_CACHE[src]);
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload  = () => { IMAGE_CACHE[src] = img; resolve(img); };
        img.onerror = () => reject(new Error(`Failed to load image: ${src}`));
        img.src = src;
    });
}

// Синхронный геттер: возвращает уже-загруженную картинку из кэша или null.
export function getImage(src) {
    return IMAGE_CACHE[src] ?? null;
}

// Прогреть кэш всеми картинками TEMPLATES (src + brokenSrc). Один раз на старте.
export function preloadAllTemplateImages() {
    const imagePaths = [];
    for (const tpl of Object.values(TEMPLATES)) {
        if (tpl.src)       imagePaths.push(tpl.src);
        if (tpl.brokenSrc) imagePaths.push(tpl.brokenSrc);
    }
    return Promise.all(imagePaths.map(path => loadImage(path)));
}

// Прогреть кэш UI-картинок (бэйджи сторон и т.п.). Один раз на старте.
export function preloadUIImages() {
    return Promise.all([
        loadImage('./graf/turnphaseallied.gif'),
        loadImage('./graf/turnphaseaxis.gif'),
        loadImage('./graf/asl_soldiers_white_centered_192x192(1).png'),   // значок нижних планок Rally
    ]);
}

// ---------------------------------------------------------------------------
// Создание одного юнита
// ---------------------------------------------------------------------------
async function createUnit(data, layer) {

  // Scenario-override: если текущий сценарий отключает smoke для этого templateId — обнуляем SE.
  // Применяется единожды на входе — независимо от пути (setup, scenario-snapshot, HS-замена, respawn).
  if (State.currentScenario?.disableSmoke?.includes(data.templateId)) {
      data.smokeExponent = null;
  }

  // Scenario-override: отряды (squad/HS) указанных наций могут делать self rally в этом сценарии.
  // Лидеры уже selfRally по шаблону. Применяется на любом пути создания юнита (setup, HS-замена, respawn).
  const scen = State.currentScenario;
  if (scen && scen.selfRallyNations && scen.selfRallyNations.includes(data.nation) && data.type === 'squad') {
      data.selfRally = true;
  }

  // Все оверлеи рассчитываются от единой константы UNIT_IMAGE_SIZE — чтобы сохранять пропорции
  // (эталон 48×48). Коэффициенты ниже выведены из текущих значений оверлеев.
  const w = UNIT_IMAGE_SIZE;
  const h = UNIT_IMAGE_SIZE;
  const stripeH        = Math.round(h * 0.167);   // полоса moved/active/ff/af (8 при h=48)
  const stripeFont     = Math.round(h * 0.146);   // текст на полосе (7)
  const cxOffset       = Math.round(w * 0.25);    // смещение CX от правого края (12)
  const cxFont         = Math.round(h * 0.167);   // 8
  const pinW           = Math.round(w * 0.375);   // 18
  const pinH           = Math.round(h * 0.208);   // 10
  const pinFont        = Math.round(h * 0.167);   // 8
  const dmWidth        = Math.round(w * 0.708);   // 34
  const dmFont         = Math.round(h * 0.188);   // 9
  const woundCrossFont = Math.round(h * 0.25);    // 12
  const kiaSize        = Math.round(h * 0.333);   // 16

  // группа = картинка + индикатор moved
  const group = new Konva.Group({ x: data.x, y: data.y });
  const image = new Konva.Image({
    image: data.image, x: 0, y: 0, width: w, height: h,
    // Тень без блюра — создаёт приподнятость стопки; у юнитов снизу падает на hex-фон.
    // Тень падает ↘ — вниз-право.
    shadowColor: 'black', shadowOffsetX: 1, shadowOffsetY: 1, shadowOpacity: 0.5,
  });

  const movedRect = new Konva.Rect({
    x: 0, y: h - stripeH,
    width: w, height: stripeH,
    fill: 'red',
    visible: false,
    name: 'movedRect',
  });

  const movedText = new Konva.Text({
    x: 0, y: h - stripeH,
    width: w, height: stripeH,
    text: 'moved', fill: 'white', fontSize: stripeFont,
    align: 'center', verticalAlign: 'middle',
    visible: false,
    name: 'movedText',
  });

  const activeRect = new Konva.Rect({
    x: 0, y: h - stripeH,
    width: w, height: stripeH,
    fill: 'goldenrod',
    visible: false,
    name: 'activeRect',
  });

  const activeText = new Konva.Text({
    x: 0, y: h - stripeH,
    width: w, height: stripeH,
    text: 'active', fill: 'white', fontSize: stripeFont,
    align: 'center', verticalAlign: 'middle',
    visible: false,
    name: 'activeText',
  });

  const selectRect = new Konva.Rect({
  x: 0, y: 0,
  width: w, height: h,
  stroke: 'red',
  strokeWidth: 1,
  visible: false,
  name: 'selectRect',
  listening: false,
});

  // Красная рамка на unpossessed оружии в RPh, помечающая eligible-hex для recovery.
  const recoveryRect = new Konva.Rect({
    x: 0, y: 0,
    width: w, height: h,
    stroke: 'red',
    strokeWidth: 2,
    visible: false,
    name: 'recoveryRect',
    listening: false,
  });

const addToMovementGroupRect = new Konva.Rect({
    x: 0, y: 0,
  width: w, height: h,
  stroke: 'red',
  strokeWidth: 1,
  visible: false,
  name: 'addToMovementGroupRect',
  listening: false,
});

const addToFireGroupRect = new Konva.Rect({
      x: 0, y: 0,
  width: w, height: h,
  stroke: 'red',
  strokeWidth: 1,
  visible: false,
  name: 'addToFireGroupRect',
  listening: false,
});

const cxText = new Konva.Text({
    x: w - cxOffset, y: 1,
    text: 'CX', fill: 'red', fontSize: cxFont, fontStyle: 'bold',
    visible: false,
    name: 'cxText',
    listening: false,
});

const pinBg = new Konva.Rect({
    x: 0, y: 0,
    width: pinW, height: pinH,
    fill: 'white',
    visible: false,
    name: 'pinBg',
    listening: false,
});

const pinText = new Konva.Text({
    x: 1, y: 1,
    text: 'pin', fill: 'red', fontSize: pinFont, fontStyle: 'bold',
    visible: false,
    name: 'pinText',
    listening: false,
});

const dmText = new Konva.Text({
    x: (w - dmWidth) / 2, y: (h - stripeH) / 2 + 2,
    width: dmWidth, height: stripeH,
    text: 'DM+4', fill: 'red', fontSize: dmFont, fontStyle: 'bold',
    align: 'center', verticalAlign: 'middle',
    visible: false,
    name: 'dmText',
    listening: false,
});

const woundedRect = new Konva.Rect({
    x: 0, y: 0,
    width: w, height: stripeH,
    fill: 'white',
    visible: false,
    name: 'woundedRect',
    listening: false,
});
const woundedCross = new Konva.Text({
    x: 1, y: -2,
    text: '+', fill: 'red', fontSize: woundCrossFont, fontStyle: 'bold',
    visible: false,
    name: 'woundedCross',
    listening: false,
});
const woundedText = new Konva.Text({
    x: 0, y: 0,
    width: w, height: stripeH,
    text: 'wound', fill: 'red', fontSize: stripeFont, fontStyle: 'bold',
    align: 'center', verticalAlign: 'middle',
    visible: false,
    name: 'woundedText',
    listening: false,
});

const ffRect = new Konva.Rect({
    x: 0, y: h - stripeH,
    width: w, height: stripeH,
    fill: 'white',
    visible: false,
    name: 'ffRect',
    listening: false,
});
const ffText = new Konva.Text({
    x: 0, y: h - stripeH,
    width: w, height: stripeH,
    text: 'first fire', fill: 'red', fontSize: stripeFont, fontStyle: 'bold',
    align: 'center', verticalAlign: 'middle',
    visible: false,
    name: 'ffText',
    listening: false,
});
const ffBigText = new Konva.Text({
    x: 0, y: 0,
    width: w, height: h,
    text: 'FF', fill: 'red', fontSize: Math.floor(w * 0.7), fontStyle: 'bold',
    align: 'center', verticalAlign: 'middle',
    visible: false,
    name: 'ffBigText',
    listening: false,
});

const pfText = new Konva.Text({
    x: 0, y: 0,
    width: w, height: h,
    text: 'PF', fill: 'orange', fontSize: Math.floor(w * 0.5), fontStyle: 'bold',
    align: 'center', verticalAlign: 'middle',
    visible: false,
    name: 'pfText',
    listening: false,
});

const afRect = new Konva.Rect({
    x: 0, y: h - stripeH,
    width: w, height: stripeH,
    fill: 'white',
    visible: false,
    name: 'afRect',
    listening: false,
});
const afText = new Konva.Text({
    x: 0, y: h - stripeH,
    width: w, height: stripeH,
    text: 'fired', fill: 'red', fontSize: stripeFont, fontStyle: 'bold',
    align: 'center', verticalAlign: 'middle',
    visible: false,
    name: 'afText',
    listening: false,
});

const kiaText = new Konva.Text({
    x: 0, y: (h - kiaSize) / 2,
    width: w, height: kiaSize,
    text: 'KIA', fill: 'red', fontSize: kiaSize, fontStyle: 'bold',
    align: 'center', verticalAlign: 'middle',
    visible: false,
    name: 'kiaText',
    listening: false,
});

const mustRoutRect = new Konva.Rect({
    x: 0, y: 0,
    width: w, height: h,
    stroke: 'red',
    strokeWidth: 1,
    dash: [4, 3],
    visible: false,
    name: 'mustRoutRect',
    listening: false,
});

const inRoutingRect = new Konva.Rect({
    x: 0, y: 0,
    width: w, height: h,
    stroke: 'red',
    strokeWidth: 1,
    visible: false,
    name: 'inRoutingRect',
    listening: false,
});

    group.add(image, movedRect, movedText, activeRect, activeText, selectRect, recoveryRect, addToMovementGroupRect, addToFireGroupRect, cxText, pinBg, pinText, dmText, woundedRect, woundedCross, woundedText, ffRect, ffText, ffBigText, pfText, afRect, afText, mustRoutRect, inRoutingRect, kiaText);
    
    const unit = { ...data, node: group };

    group.setAttr('unitId', unit.id);
    image.setAttr('unitId', unit.id);   // клики попадают на image — нужен и тут
    movedRect.listening(false);          // декоративные — клики не ловят
    movedText.listening(false);
    activeRect.listening(false);
    activeText.listening(false);
    selectRect.listening(false);
    recoveryRect.listening(false);
      addToMovementGroupRect.listening(false);
      addToFireGroupRect.listening(false);


    State.addUnit(unit);
    layer.add(group);

    // Синхронно грузим broken-картинку, чтобы флип в будущем сработал без тайминговых гонок.
    if (data.brokenSrc) unit.brokenImage = await loadImage(data.brokenSrc);

    return unit;

}

// ---------------------------------------------------------------------------
// Создаём и загружаем все юниты сценария
// ---------------------------------------------------------------------------
export async function createAndLoadUnits(layer, scenarioUnits) {
    for (const record of scenarioUnits) {
        const tmpl = TEMPLATES[record.templateId];

        // Для carried с possessorId hex берётся от possessor'а
        const resolvedHex = record.possessorId
            ? State.units[record.possessorId]?.hex
            : record.hex;

        const template = {
            ...tmpl,
            id: record.id,
            templateId: record.templateId,   // имя шаблона на самом юните — нужно для save/load чтобы пересоздать того же типа
            side: record.side,   // 'attacker' | 'defender' — из сценария
            hex: resolvedHex,
            path: [{ hex: resolvedHex, isRoad: Rules._isRoadHex(resolvedHex) }],
            baseMF: tmpl.mf,     // сохраняем template MF для reset между фазами
            ...(record.state || {}),   // scenario-level overrides (broken, desperationMorale, cx, ...)
        };
        if (record.possessorId) template.possessorId = record.possessorId;

        // ELR per-unit: юниты без lowerQuality (Conscript, leader) не подвержены quality reduce
        template.elr = tmpl.lowerQuality ? (State.elr[tmpl.nation] ?? 3) : 20;

        // Всегда грузим нормальный спрайт в unit.image (нужен для flip-обратно после repair).
        // Если юнит стартует broken — отдельно показываем broken-спрайт в Konva.Image.
        const image    = await loadImage(template.src);
        const { x, y } = hexToPixel(resolvedHex.col, resolvedHex.row);
        const cx       = x - UNIT_IMAGE_SIZE / 2;   // центруем по отрисованному размеру, а не native
        const cy       = y - UNIT_IMAGE_SIZE / 2;
        await createUnit({ ...template, image, x: cx, y: cy }, layer);
        if (template.broken && tmpl.brokenSrc) {
            // brokenImage уже лежит на юните (загружен внутри createUnit); для broken-at-start
            // показываем сломанную сторону в Konva.Image, но нормальная остаётся в unit.image.
            State.units[record.id].node.findOne('Image').image(State.units[record.id].brokenImage);
        }

        // Прогнать overrides через State.setUnit чтобы renderer/подписчики подхватили
        // визуалы (dm rect, mustRout border и т.д.). Пропускаем broken — image уже
        // создан из brokenSrc, а renderer.broken делает flip-анимацию которая тут не нужна.
        if (record.state) {
            for (const [k, v] of Object.entries(record.state)) {
                if (k === 'broken') continue;
                State.setUnit(record.id, k, v);
            }
        }

        // предзагрузка half-squad картинок (для мгновенной замены)
        const hsId = tmpl.halfSquad;
        if (hsId) {
            const hs = TEMPLATES[hsId];
            if (hs.src) loadImage(hs.src);
            if (hs.brokenSrc) loadImage(hs.brokenSrc);
        }
    }
}

// Создать юнит из шаблона в указанном гексе — для замены на HS и т.п.
export async function spawn_unit(templateId, id, hex, layer, side = null) {
    const template = { ...TEMPLATES[templateId], id, templateId, hex, side,
                       path: hex ? [{ hex, isRoad: Rules._isRoadHex(hex) }] : [],   // пул: hex=null, path пустой
                       baseMF: TEMPLATES[templateId].mf };
    template.elr   = template.lowerQuality ? (State.elr[template.nation] ?? 3) : 20;
    const image    = await loadImage(template.src);
    const { x, y } = hex ? hexToPixel(hex.col, hex.row) : { x: 0, y: 0 };   // пул: позицию ставит setupPhase.refreshSetupPanel
    const cx       = x - UNIT_IMAGE_SIZE / 2;   // центруем по отрисованному размеру
    const cy       = y - UNIT_IMAGE_SIZE / 2;
    return await createUnit({ ...template, image, x: cx, y: cy }, layer);
}
