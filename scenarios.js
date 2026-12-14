// Общие визуалы карт сценария A — переиспользуются в A и A_snapshot.
const A_CARDVISUALS = [
    { // V — правая карта, rotation 180
      images: [
        './graf/base_layer.png',
        './graf/terrain_inside_1.png',
      ],
      overlayImages: [
        './graf/woods_outline.png',
        './graf/buildings_outline.png',
        './graf/hills_outline_1.png',
        './graf/orchard_outline_1.png',
        './graf/brush_outline.png',
      ],
      roadImage: './graf/roads_outline.png',
      x: 0, y: 0, width: 1800, height: 645, rotation: 180,
    },
    { // U — левая карта, rotation 0
      images: [
        './graf/bdu_base_layer.png',
        './graf/bdu_terrain_inside.png',
      ],
      overlayImages: [
        './graf/bdu_woods_outline.png',
        './graf/bdu_buildings_outline.png',
        './graf/bdu_hills_outline.png',
        './graf/bdu_orchard_outline.png',
        './graf/bdu_brush_outline.png',
      ],
      roadImage: './graf/bdu_roads_outline_1.png',
      x: -1800, y: 0, width: 1800, height: 645, rotation: 0,
    },
];

// Готовая расстановка юнитов для сценария A — сохраняется как snapshot
// на время разработки setup-фазы (A сам будет пустым, игрок расставит через UI).
const A_UNITS = [
      // --- German (defender) ---
      { templateId: 'ge_467', id: 'unit_01', side: 'defender', hex: { col: 38, row: 9 } },
      { templateId: 'ge_467', id: 'unit_02', side: 'defender', hex: { col: 38, row: 9 } },
      { templateId: 'ge_467', id: 'unit_03', side: 'defender', hex: { col: 38, row: 9 } },
      { templateId: 'ge_447', id: 'unit_04', side: 'defender', hex: { col: 29, row: 4 } },
      { templateId: 'ge_447', id: 'unit_05', side: 'defender', hex: { col: 29, row: 4 } },
      { templateId: 'ge_447', id: 'unit_06', side: 'defender', hex: { col: 29, row: 4 } },
      { templateId: 'ge_447', id: 'unit_07', side: 'defender', hex: { col: 39, row: 3 } },
      { templateId: 'ge_447', id: 'unit_08', side: 'defender', hex: { col: 39, row: 3 } },
      { templateId: 'ge_447', id: 'unit_09', side: 'defender', hex: { col: 39, row: 3 } },
      { templateId: 'ge_447', id: 'unit_10', side: 'defender', hex: { col: 45, row: 3 } },
      { templateId: 'ge_447', id: 'unit_15', side: 'defender', hex: { col: 45, row: 3 } },
      { templateId: 'ge_447', id: 'unit_16', side: 'defender', hex: { col: 49, row: 4 } },
      { templateId: 'ge_447', id: 'unit_12', side: 'defender', hex: { col: 43, row: 10 } },
      { templateId: 'ge_447', id: 'unit_13', side: 'defender', hex: { col: 46, row: 9 } },
      { templateId: 'ge_L81', id: 'unit_L81', side: 'defender', hex: { col: 38, row: 9 } },
      { templateId: 'ge_L80', id: 'unit_L80', side: 'defender', hex: { col: 29, row: 4 } },
      { templateId: 'ge_L70', id: 'unit_L70', side: 'defender', hex: { col: 39, row: 3 } },
      { templateId: 'ge_MMG', id: 'geMMG_vG8',   side: 'defender', possessorId: 'unit_01' },
      { templateId: 'ge_LMG', id: 'geLMG_vH2',   side: 'defender', possessorId: 'unit_07' },
      { templateId: 'ge_LMG', id: 'geLMG_uAC4',  side: 'defender', possessorId: 'unit_04' },
      { templateId: 'ge_LMG', id: 'geLMG_vH2_2', side: 'defender', possessorId: 'unit_08' },
      { templateId: 'ge_LMG', id: 'geLMG_drop_44_6', side: 'defender', hex: { col: 44, row: 6 }, possessorId: null },
      { templateId: 'ge_LMG', id: 'geLMG_drop_46_9', side: 'defender', hex: { col: 46, row: 9 }, possessorId: null },
      { templateId: 'ge_447', id: 'unit_17',           side: 'defender', hex: { col: 48, row: 3 } },
      { templateId: 'ge_LMG', id: 'geLMG_broken_48_3', side: 'defender', possessorId: 'unit_17', state: { broken: true } },
      { templateId: 'ge_LMG', id: 'geLMG_broken_43_10',side: 'defender', possessorId: 'unit_12', state: { broken: true } },
      // --- Russian (attacker) ---
      { templateId: 'so_426', id: 'unit_ru5', side: 'attacker', hex: { col: 25, row: 6 } },
      { templateId: 'so_426', id: 'unit_ru6', side: 'attacker', hex: { col: 25, row: 6 } },
      { templateId: 'so_426', id: 'unit_ru7', side: 'attacker', hex: { col: 25, row: 6 } },
      { templateId: 'so_426', id: 'unit_ru8', side: 'attacker', hex: { col: 24, row: 5 } },
      { templateId: 'so_426', id: 'unit_ru9', side: 'attacker', hex: { col: 24, row: 5 } },
      { templateId: 'so_426', id: 'unit_ru10', side: 'attacker', hex: { col: 24, row: 5 } },
      { templateId: 'so_426', id: 'unit_ru11', side: 'attacker', hex: { col: 24, row: 5 } },
      { templateId: 'so_L81', id: 'unit_ruL81', side: 'attacker', hex: { col: 25, row: 6 } },
      // --- American (attacker) ---
      { templateId: 'am_667', id: 'unit_am1', side: 'attacker', hex: { col: 48, row: 5 } },
      { templateId: 'am_667', id: 'unit_am2', side: 'attacker', hex: { col: 48, row: 5 } },
      { templateId: 'am_667', id: 'unit_am3', side: 'attacker', hex: { col: 48, row: 5 } },
      { templateId: 'am_667', id: 'unit_am4', side: 'attacker', hex: { col: 48, row: 4 } },
      { templateId: 'am_667', id: 'unit_am5', side: 'attacker', hex: { col: 48, row: 4 } },
      { templateId: 'am_667', id: 'unit_am6', side: 'attacker', hex: { col: 48, row: 4 } },
      { templateId: 'am_536', id: 'unit_am7', side: 'attacker', hex: { col: 48, row: 11 } },
      { templateId: 'am_536', id: 'unit_am8', side: 'attacker', hex: { col: 48, row: 11 } },
      { templateId: 'am_536', id: 'unit_am9', side: 'attacker', hex: { col: 48, row: 11 } },
      { templateId: 'am_536', id: 'unit_am10', side: 'attacker', hex: { col: 48, row: 10 } },
      { templateId: 'am_536', id: 'unit_am11', side: 'attacker', hex: { col: 48, row: 10 } },
      { templateId: 'am_L81', id: 'unit_amL81', side: 'attacker', hex: { col: 48, row: 11 } },
      { templateId: 'am_L81', id: 'unit_amL81_48_5', side: 'attacker', hex: { col: 48, row: 5 } },
      { templateId: 'am_MMG', id: 'amMMG_vQ4',  side: 'attacker', possessorId: 'unit_am1' },
];

export const scenarios = {
  A: {
    hexmapModule: () => import('./hexmapBaked.js').then(m => m.hexMap),
    pixelsUrl:    './terrainPixels.json',
    cardVisuals: A_CARDVISUALS,
    units:       [],   // пусто — наполняется через setup-фазу
    disableSmoke: ['am_536'],   // templateId, у которых smoke отключён в этом сценарии
    selfRallyNations: ['soviet'],   // в этом сценарии отряды этих наций могут self rally
    // Сценарий 28 августа — orchard в сезоне (апрель-октябрь), блокирует LoS между разной elevation.
    setup: {
      whoSetsUpFirst: 'defender',
      sides: {
        // Ось: всё фиксировано, без куба.
        defender: {
          pool: [
            { templateId: 'ge_467', count: 3 },
            { templateId: 'ge_447', count: 9 },
            { templateId: 'ge_L81', count: 1 },   // 8-1
            { templateId: 'ge_L80', count: 1 },   // 8-0
            { templateId: 'ge_L70', count: 1 },   // 7-0
            { templateId: 'ge_MMG', count: 1 },
            { templateId: 'ge_LMG', count: 3 },
          ],
          bounds: { all: { col: [27, 43] } },
        },
        // Союзники: русские всегда в пуле + американцы по кубу.
        attacker: {
          pool: [
            { templateId: 'so_426', count: 7 },
            { templateId: 'so_L81', count: 1 },
          ],
          bounds: {
            byNation: {
              soviet:   { col: [21, 25] },
              american: { col: [48, 49] },
            },
          },
          diceRoll: {
            dice: 'd6',
            outcomes: {
              '1': [
                { templateId: 'am_667', count: 3 },
                { templateId: 'am_536', count: 9 },
                { templateId: 'am_226', count: 1 },
                { templateId: 'am_L92', count: 1 },   // 9-2
                { templateId: 'am_L81', count: 1 },   // 8-1
                { templateId: 'am_MMG', count: 1 },
              ],
              '2': [
                { templateId: 'am_667', count: 4 },
                { templateId: 'am_536', count: 8 },
                { templateId: 'am_L92', count: 1 },
                { templateId: 'am_L81', count: 1 },
                { templateId: 'am_MMG', count: 1 },
              ],
              '3': [
                { templateId: 'am_667', count: 5 },
                { templateId: 'am_536', count: 6 },
                { templateId: 'am_226', count: 1 },
                { templateId: 'am_L92', count: 1 },
                { templateId: 'am_L81', count: 1 },
                { templateId: 'am_MMG', count: 1 },
              ],
              '4': [
                { templateId: 'am_667', count: 6 },
                { templateId: 'am_536', count: 5 },
                { templateId: 'am_L92', count: 1 },
                { templateId: 'am_L81', count: 1 },
                { templateId: 'am_MMG', count: 1 },
              ],
              '5': [
                { templateId: 'am_667', count: 7 },
                { templateId: 'am_536', count: 3 },
                { templateId: 'am_226', count: 1 },
                { templateId: 'am_L92', count: 1 },
                { templateId: 'am_L81', count: 1 },
                { templateId: 'am_MMG', count: 1 },
              ],
              '6': [
                { templateId: 'am_667', count: 8 },
                { templateId: 'am_536', count: 2 },
                { templateId: 'am_L92', count: 1 },
                { templateId: 'am_L81', count: 1 },
                { templateId: 'am_MMG', count: 1 },
              ],
            },
          },
        },
      },
    },
    orchardInSeason: true,   // 28 августа — orchard в сезоне (апрель-октябрь)
    gameLength: 14,          // 7 full turns = 14 player turns
    playArea: { col: [21, 49], row: [1, 11] },   // границы; выход — элиминация юнита

    // Сценарный override базовой карты — для гексов, где печать карты отличается от hexmapBaked.
    terrainOverride: {
        "40-4": ["orchard"],
        "41-3": ["orchard"],
        "42-3": ["orchard"],
        "42-4": ["orchard"],
        "43-2": ["orchard"],
        "43-4": ["orchard"],
    },

    // Правило VP при эллиминации (вызывается движком).
    // Возвращает {allied: N, axis: M} — сколько очков начислить каждой стороне.
    vpOnElimination(unit, context, fullTurn, defaultVP) {
        const axisNations = new Set(['german', 'italian', 'japanese']);
        const killedSide = axisNations.has(unit.nation) ? 'axis' : 'allied';

        // С 5-го полного раунда немцы, вышедшие за южную границу (col < 21), VP не дают.
        if (context.cause === 'oob'
            && killedSide === 'axis'
            && context.hex && context.hex.col < this.playArea.col[0]
            && fullTurn >= 5) {
            return { allied: 0, axis: 0 };
        }

        // Остальные случаи — обычное правило: другая сторона получает ценность убитого.
        const vp = defaultVP(unit);
        if (killedSide === 'axis') return { allied: vp, axis: 0 };
        return { allied: 0, axis: vp };
    },
    winConditions: {
        side: 'allied',
        // Первое: автопобеда в конце TURN 4 за контроль hill/crest.
        autoAtTurn4: { type: 'hexControl', terrain: ['hill', 'crestLine'], minCount: 30 },
        // Второе: любое время — набрать VP-порог (устанавливается по стартовому броску).
        atGameEnd:   { type: 'vp', targets: { '1': 15, '2': 16, '3': 18, '4': 19, '5': 21, '6': 22 } },
    },
    hexControl: {
        "33-6": "axis",  "33-7": "axis",  "33-10": "axis",
        "34-6": "axis",  "34-7": "axis",  "34-8": "axis",  "34-10": "axis",
        "35-2": "axis",  "35-3": "axis",  "35-4": "axis",  "35-5": "axis",
        "35-6": "axis",  "35-7": "axis",  "35-8": "axis",  "35-9": "axis",  "35-10": "axis",
        "36-2": "axis",  "36-3": "axis",  "36-4": "axis",  "36-5": "axis",
        "36-6": "axis",  "36-7": "axis",  "36-8": "axis",  "36-9": "axis",  "36-10": "axis",
        "37-2": "axis",  "37-3": "axis",  "37-4": "axis",  "37-5": "axis",
        "37-6": "axis",  "37-7": "axis",  "37-8": "axis",  "37-9": "axis",
        "38-3": "axis",  "38-4": "axis",  "38-6": "axis",  "38-7": "axis",
        "38-8": "axis",  "38-9": "axis",
        "39-3": "axis",
    },
    activeRole: 'attacker',
    initialCamera: { x: 750, y: 0 },
    roadsUrl: './roadPixels.json',
  },

  // Snapshot: эталонная расстановка на момент до setup-фазы. Загружай через Game.loadScenario('A_snapshot').
  A_snapshot: {
    hexmapModule: () => import('./hexmapBaked.js').then(m => m.hexMap),
    pixelsUrl:    './terrainPixels.json',
    cardVisuals: A_CARDVISUALS,
    units:       A_UNITS,
    orchardInSeason: true,   // 28 августа — orchard в сезоне
    gameLength: 14,          // 7 full turns = 14 player turns
    activeRole: 'attacker',
    initialCamera: { x: 750, y: 0 },
    roadsUrl: './roadPixels.json',
  },

  B: {
    hexmapModule: () => import('./hexmapU_rot.js').then(m => m.hexMapU_rot),
    pixelsUrl:    './terrainPixelsU_rot.json',
    cardVisuals: [
      { // U повёрнутая — та же PNG, rotation 180
        images: [
          './graf/bdu_base_layer.png',
          './graf/bdu_terrain_inside.png',
        ],
        overlayImages: [
          './graf/bdu_woods_outline.png',
          './graf/bdu_buildings_outline.png',
          './graf/bdu_hills_outline.png',
          './graf/bdu_orchard_outline.png',
          './graf/bdu_brush_outline.png',
        ],
        roadImage: './graf/bdu_roads_outline_1.png',
        x: -1800, y: 0, width: 1800, height: 645, rotation: 180,
      },
    ],
    units: [
      // --- German (defender) в 17-6 ---
      { templateId: 'ge_467', id: 'unit_b1', side: 'defender', hex: { col: 17, row: 6 } },
      { templateId: 'ge_467', id: 'unit_b2', side: 'defender', hex: { col: 17, row: 6 } },
      { templateId: 'ge_467', id: 'unit_b3', side: 'defender', hex: { col: 17, row: 6 } },
      { templateId: 'ge_L80', id: 'unit_bL80', side: 'defender', hex: { col: 17, row: 6 } },
      { templateId: 'ge_LMG', id: 'geLMG_B17_6', side: 'defender', possessorId: 'unit_b1' },
      // --- Russian (attacker) в 13-7 ---
      { templateId: 'so_458', id: 'unit_b4', side: 'attacker', hex: { col: 13, row: 7 } },
      { templateId: 'so_458', id: 'unit_b5', side: 'attacker', hex: { col: 13, row: 7 } },
      { templateId: 'so_458', id: 'unit_b6', side: 'attacker', hex: { col: 13, row: 7 } },
      { templateId: 'so_L61', id: 'unit_bL61', side: 'attacker', hex: { col: 13, row: 7 } },
      { templateId: 'ru_LMG', id: 'ruLMG_B13_7', side: 'attacker', possessorId: 'unit_b4' },
      { templateId: 'ge_467', id: 'unit_b9', side: 'defender', hex: { col: 19, row: 6 } },
    ],
    orchardInSeason: false,
    activeRole: 'attacker',
    initialCamera: { x: 1800, y: 0 },
    roadsUrl: './roadPixelsU_rot.json',
  },
};
