// Отладочная расстановка сценария A — состояние на конец сетапа (кубик союзников = 6, цель VP 22).
// Кнопка «Debug Setup» в фазе сетапа подкладывает этот снимок под ключ сейва и грузит его обычным load().

// Запись юнита: [id, templateId, side, col, row, elr, possessorId (только для оружия)]
const INFANTRY = [
    ['ge_467_01','ge_467','defender',38,6,3], ['ge_467_02','ge_467','defender',38,6,3], ['ge_467_03','ge_467','defender',38,6,3],
    ['ge_447_01','ge_447','defender',38,4,3], ['ge_447_02','ge_447','defender',38,4,3], ['ge_447_03','ge_447','defender',38,4,3],
    ['ge_447_04','ge_447','defender',37,4,3], ['ge_447_05','ge_447','defender',37,4,3], ['ge_447_06','ge_447','defender',37,4,3],
    ['ge_447_07','ge_447','defender',37,5,3], ['ge_447_08','ge_447','defender',37,5,3], ['ge_447_09','ge_447','defender',37,5,3],
    ['ge_L81_01','ge_L81','defender',38,6,20], ['ge_L80_01','ge_L80','defender',37,4,20], ['ge_L70_01','ge_L70','defender',37,5,20],
    ['so_426_01','so_426','attacker',25,3,20], ['so_426_02','so_426','attacker',25,3,20], ['so_426_03','so_426','attacker',25,3,20],
    ['so_426_04','so_426','attacker',24,3,20], ['so_426_05','so_426','attacker',24,3,20], ['so_426_06','so_426','attacker',24,3,20],
    ['so_426_07','so_426','attacker',24,4,20], ['so_L81_01','so_L81','attacker',25,3,20],
    ['am_667_01','am_667','attacker',48,11,20], ['am_667_02','am_667','attacker',48,11,20], ['am_667_03','am_667','attacker',48,11,20],
    ['am_667_04','am_667','attacker',48,8,20], ['am_667_05','am_667','attacker',48,9,20], ['am_667_06','am_667','attacker',48,9,20],
    ['am_667_07','am_667','attacker',48,8,20], ['am_667_08','am_667','attacker',48,8,20],
    ['am_536_01','am_536','attacker',49,8,20], ['am_536_02','am_536','attacker',49,8,20],
    ['am_L92_01','am_L92','attacker',48,11,20], ['am_L81_01','am_L81','attacker',48,9,20],
];
const WEAPONS = [
    ['ge_MMG_01','ge_MMG','defender',38,6,20,'ge_467_03'], ['ge_LMG_01','ge_LMG','defender',37,5,20,'ge_447_09'],
    ['ge_LMG_02','ge_LMG','defender',37,4,20,'ge_447_06'], ['ge_LMG_03','ge_LMG','defender',38,4,20,'ge_447_03'],
    ['am_MMG_01','am_MMG','attacker',48,11,20,'am_667_01'],
];

// Собирает снимок в формате сейва. Картинки крутилки считаются от ширины окна — как в main.js.
export function buildDebugSetupSnapshot() {
    const units = {};
    for (const [id, templateId, side, col, row, elr] of INFANTRY) {
        units[id] = { id, templateId, side, category: 'infantry', hex: { col, row }, elr };
    }
    for (const [id, templateId, side, col, row, elr, possessorId] of WEAPONS) {
        units[id] = { id, templateId, side, category: 'carried', hex: { col, row }, elr, possessorId };
    }
    return {
        phase: 'rally',
        units,
        setupScenarioName: 'A',
        ui: {
            buttons: {
                NextPhase: { x: 10,  y: 10, label: 'NextPhase', text: 'NEXT PHASE' },
                Save:      { x: 160, y: 10, label: 'Save' },
                Load:      { x: 310, y: 10, label: 'Load' },
            },
            images: {
                turnphase:  { src: './graf/turnphase.gif', x: window.innerWidth - 170, y: 20, opacity: 1, scale: 0.8,
                              overlayPolygon: { sides: 8, radius: 53, rotation: 22.5, stroke: 'white', strokeWidth: 2 } },
                sideAllied: { src: './graf/turnphaseallied.gif', x: window.innerWidth - 135, y: 55, opacity: 0.5, scale: 0.8 },
                sideAxis:   { src: './graf/turnphaseaxis.gif',   x: window.innerWidth - 146, y: 44, opacity: 0.5, scale: 0.8 },
            },
        },
        // Поля State на конец сетапа. Остальные (группы, CC, раут и т.п.) уже в начальном состоянии.
        elr: { german: 3, soviet: 3 },
        setupSide: null, idsInSetupPool: [], setupSelectedUnits: [], setupDiceRolled: true,
        playerTurn: 1,
        alliedVP: 0, alliedVpTarget: 22, axisVP: 0, axisVpTarget: null,
    };
}
