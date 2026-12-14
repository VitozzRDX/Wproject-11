import { UIState } from './uiState.js';
import { hexToPixel, R } from './hexUtils.js';
import { TEMPLATES, loadImage, getImage, UNIT_IMAGE_SIZE } from './unitloading.js';

// Два слоя: uiLayer — screen-fixed (кнопки, крутилка); worldFxLayer — world-anchored (LoS, residual, smoke).
let uiLayer;
let worldFxLayer;
let ccLayer;                        // world-anchored, ПОД юнитами — только для CC-хекс подсветки
const losLines = [];
const rallyBottomPlankLines = [];           // красные линии от нижней планки Rally к юнитам
let rallyBottomPlankLinePoints = [];        // центры юнитов (мировые координаты), к которым ведут линии
let rallyBottomPlankCenter = null;          // центр нижней планки Rally в координатах экрана
let shelterChoiceNodes = [];    // линии и надписи выбора укрытия
let shelterLinesAnim = null;    // анимация пролёта линий
// Отображаемые тексты кнопок по их label-ключу. Используется в drawButton как источник
// текста по умолчанию (можно переопределить через def.text).
const BUTTON_TEXT = {
    NextPhase:       'NEXT PHASE',
    EndRout:         'End Rout',
    LowCrawl:        'Low Crawl',
    RollAmbush:      'Roll Ambush',
    StartCC:         'Roll Close Combat !',
    Confirm:         'Confirm',
    ConfirmCCDefend: 'Confirm',
    EndAttackerRecovery:  'End Attacker Recovery',
    EndDefenderRecovery:  'End Defender Recovery',
    EndAttackerRepair:    'End Attacker Repair',
    EndDefenderRepair:    'End Defender Repair',
    EndAttackerTransfer:  'End Attacker Transfer',
    EndDefenderTransfer:  'End Defender Transfer',
    EndAttackerSelfRally: 'End Attacker Self-Rally',
    EndDefenderSelfRally: 'End Defender Self-Rally',
    EndAttackerUnitRally: 'End Attacker Unit Rally',
    EndDefenderUnitRally: 'End Defender Unit Rally',
};

// Планки подфаз Rally на месте двух кнопок End… (y — как у кнопок подфазы).
// Значок на нижних планках Rally: белый силуэт солдат. Область рисунка внутри холста 192×192 вырезаем, чтобы не тратить место на прозрачные поля.
const RALLY_BOTTOM_ICON = './graf/asl_soldiers_white_centered_192x192(1).png';
const RALLY_BOTTOM_ICON_CROP = { x: 16, y: 43, width: 160, height: 106 };

const RALLY_PLANKS = {
    recoverySkipped: { y: 100, text: 'Rally Recovery Phase skipped - nothing to Recover' },
    recoveryEnded:   { y: 100, text: 'Rally Recovery ended' },
    repairSkipped:   { y: 150, text: 'Rally Repair Phase skipped - nothing to Repair' },
    repairEnded:     { y: 150, text: 'Rally Repair ended' },
    transferEnded:   { y: 200, text: 'Rally Transfer ended' },
    selfRallySkipped: { y: 250, text: 'Rally Self-Rally Phase skipped - nobody to Rally' },
    selfRallyEnded:   { y: 250, text: 'Rally Self-Rally ended' },
    unitRallySkipped: { y: 300, text: 'Rally Unit-Rally Phase skipped - nobody to Rally' },
    unitRallyEnded:   { y: 300, text: 'Rally Unit-Rally ended' },
    dmKeepChoose:     { bottomCenter: true, text: 'Choose which unit to keep DM' },
    recoveryChooseAttacker: { bottomCenter: true, text: 'Attacker choose Weapon to recover' },
    recoveryChooseDefender: { bottomCenter: true, text: 'Defender choose Weapon to recover' },
    repairChooseAttacker: { bottomCenter: true, text: 'Attacker choose Weapon to repair' },
    repairChooseDefender: { bottomCenter: true, text: 'Defender choose Weapon to repair' },
    selfRallyChooseAttacker: { bottomCenter: true, text: 'Attacker choose Unit to Self-Rally' },
    selfRallyChooseDefender: { bottomCenter: true, text: 'Defender choose Unit to Self-Rally' },
    unitRallyChooseAttacker: { bottomCenter: true, text: 'Attacker choose Unit to Unit-Rally' },
    unitRallyChooseDefender: { bottomCenter: true, text: 'Defender choose Unit to Unit-Rally' },
    transferChooseAttacker: { bottomCenter: true, text: 'Attacker choose Weapon to transfer' },
    transferChooseDefender: { bottomCenter: true, text: 'Defender choose Weapon to transfer' },
    routChooseShelter: { bottomCenter: true, text: 'Choose shelter for this unit' },
    routChooseAttacker: { bottomCenter: true, width: 420, text: 'Choose Attacker units that\nMust Rout (red line) and Voluntary Rout (blue line)' },
    routChooseDefender: { bottomCenter: true, width: 420, text: 'Choose Defender units that\nMust Rout (red line) and Voluntary Rout (blue line)' },
    rallyEnded:       { y: 350, text: 'Rally Phase is ended. Press NEXT PHASE', white: true },
};

// Геометрия VS-панелей CC (единая точка для drawCCAttackPanels и getCCConfirmButtonPos).
const CC_PANEL_X        = 10;     // выравнено с планкой «choose Close Combatants»
const CC_PANEL_Y        = 62;     // слот 0 — верхняя планка, слоты 1+ — VS-панели (общая сетка)
const CC_PANEL_PAD_X    = 10;
const CC_PANEL_PAD_Y    = 8;
const CC_PANEL_GAP      = 4;
const CC_PANEL_GAP_V    = 6;
const CC_PANEL_VS_W     = 30;
const CC_PANEL_OFFSET   = 3;
const CC_CONFIRM_GAP    = 8;
const CC_PANEL_HALF_W  = UNIT_IMAGE_SIZE * 3 + CC_PANEL_GAP * 2;
const CC_PANEL_TOTAL_W = CC_PANEL_HALF_W * 2 + CC_PANEL_VS_W + CC_PANEL_PAD_X * 2;
const CC_PANEL_H       = UNIT_IMAGE_SIZE + CC_PANEL_PAD_Y * 2;
const CC_PANEL_STEP_Y  = CC_PANEL_H + CC_PANEL_GAP_V;
const CC_CONFIRM_X     = CC_PANEL_X + CC_PANEL_TOTAL_W + CC_CONFIRM_GAP;

// Позиция Confirm-кнопки — справа от текущей активной VS-панели (последней).
// Позиция Confirm-кнопки — справа от панели в указанном слоте.
export function getCCConfirmButtonPos(slot) {
    return { x: CC_CONFIRM_X, y: CC_PANEL_Y + slot * CC_PANEL_STEP_Y };
}

const residualNodes = new Map();   // hexKey → Konva.Group для residual FP счётчиков
const routLegalNodes = [];         // Konva-ноды подсветки легальных rout-hex'ов (green)
const routShelterNodes = [];       // Konva-ноды подсветки потенциальных укрытий (blue)
const routPathNodes    = [];       // Konva-ноды подсветки коридора путей до укрытий (purple)
const ccHexNodes       = [];       // Konva-ноды подсветки CC-хексов (orange)
const setupBoundsNodes = [];       // Konva-ноды подсветки setup-зоны (зелёная заливка)
const groupPanelNodes = [];        // Konva-ноды панели групп (фон + иконки); чистим при redraw и hide
const targetPanelNodes = [];       // Konva-ноды панели целей по итогу огня
const ccAttackPanelsNodes = [];    // Konva-ноды горизонтальных VS-панелей CC-атак
let hoverFPNode = null;            // Konva.Text итогового FP у hex'а-цели при hover
const smokeNodes       = [];       // Konva-группы анимированного дыма (нужны для cleanAll + save/load)
const smokeByHex = {};   // "col-row" → { group, anim }: в гексе всегда не больше одного дыма

// 3×3 позиции точек на лицах 1-6. [col, row] где col/row ∈ {0,1,2}.
const DIE_PIPS = {
    1: [[1,1]],
    2: [[0,0],[2,2]],
    3: [[0,0],[1,1],[2,2]],
    4: [[0,0],[2,0],[0,2],[2,2]],
    5: [[0,0],[2,0],[1,1],[0,2],[2,2]],
    6: [[0,0],[2,0],[0,1],[2,1],[0,2],[2,2]],
};

// Собирает одну грань кубика: квадрат нужного цвета + точки (circles).
function _makeDie(x, y, size, fill, value, pipColor) {
    const g = new Konva.Group({ x, y });
    g.add(new Konva.Rect({
        x: 0, y: 0, width: size, height: size, fill, cornerRadius: 3,
        stroke: 'black', strokeWidth: 0.5,
    }));
    const frac = { 0: 0.25, 1: 0.5, 2: 0.75 };   // col/row → доля size
    const r = Math.round(size * 0.08);           // радиус точки
    for (const [c, row] of DIE_PIPS[value] ?? []) {
        g.add(new Konva.Circle({
            x: size * frac[c], y: size * frac[row],
            radius: r, fill: pipColor,
        }));
    }
    return g;
}

// Стрелка «›» для панели целей: шеврон по центру зазора gapW, по вертикали — по центру иконки.
function _drawTransitionChevron(gapX, iconY, gapW) {
    const cx = gapX + gapW / 2;                 // центр зазора по горизонтали
    const cy = iconY + UNIT_IMAGE_SIZE / 2;     // центр иконки по вертикали
    const halfW = 4;                            // полуширина шеврона
    const halfH = 7;                            // полувысота шеврона
    return new Konva.Line({
        points: [cx - halfW, cy - halfH, cx + halfW, cy, cx - halfW, cy + halfH],
        stroke: '#e0e0e0', strokeWidth: 2,
        lineCap: 'round', lineJoin: 'round',
        listening: false,
    });
}

export const RendererUI = {
    // Очищает residualFP-счётчики и LoS-линии на worldFxLayer + все .img-* на uiLayer.
    // Кнопки не трогаем — ими управляет UIState через add/remove.
    // Выбор укрытия: планка + пролёт линий + надписи. Пустой список — только убрать всё.
    drawShelterChoice(hexes) {
        RendererUI.removeShelterChoice();
        if (hexes.length === 0) return;
        RendererUI.drawRallyPlank('routChooseShelter');
        const worldPoints = hexes.map(hex => hexToPixel(hex.col, hex.row));
        RendererUI.flyShelterLines(worldPoints);
        RendererUI.drawShelterLabels(worldPoints);
    },

    // Красные линии: один пролёт от планки в гексы. Линии в uiLayer — стартуют от планки (экран).
    flyShelterLines(worldPoints) {
        const lines = worldPoints.map(() => new Konva.Line({ stroke: 'red', strokeWidth: 1, listening: false }));
        lines.forEach(line => uiLayer.add(line));
        shelterChoiceNodes.push(...lines);

        const FLIGHT_MS = 400;    // длительность пролёта
        const STOP_RADIUS = R * 0.87;   // круг, вписанный в гекс: линия гаснет на его краю
        shelterLinesAnim = new Konva.Animation(frame => {
            const progress = Math.min(1, frame.time / FLIGHT_MS);
            const head = Math.min(1, progress * 2);        // первая половина: голова идёт от планки к гексу
            const tail = Math.max(0, progress * 2 - 1);    // вторая половина: хвост уходит в гекс
            const fromX = rallyBottomPlankCenter.x;
            const fromY = rallyBottomPlankCenter.y - 18;   // верхний край планки
            lines.forEach((line, i) => {
                const centerX = worldPoints[i].x - uiLayer.x();   // мировая точка гекса → экранная
                const centerY = worldPoints[i].y - uiLayer.y();
                // Конец пути — не центр, а край круга: укорачиваем отрезок на STOP_RADIUS.
                const length = Math.hypot(centerX - fromX, centerY - fromY);
                const part = Math.max(0, (length - STOP_RADIUS) / length);
                const toX = fromX + (centerX - fromX) * part;
                const toY = fromY + (centerY - fromY) * part;
                line.points([
                    fromX + (toX - fromX) * tail, fromY + (toY - fromY) * tail,
                    fromX + (toX - fromX) * head, fromY + (toY - fromY) * head,
                ]);
                line.visible(progress < 1);
            });
            if (progress === 1) shelterLinesAnim.stop();   // пролёт закончен
        }, uiLayer);
        shelterLinesAnim.start();
    },

    // Белые надписи «shelter» в центрах гексов. worldFxLayer — выше юнитов и двигается вместе с картой.
    drawShelterLabels(worldPoints) {
        for (const point of worldPoints) {
            const label = new Konva.Text({
                x: point.x, y: point.y,
                text: 'shelter', fill: 'white', fontSize: 11, fontStyle: 'bold',
                shadowColor: 'black', shadowBlur: 2, shadowOffsetX: 1, shadowOffsetY: 1, shadowOpacity: 1,   // тень вместо обводки
                width: 60, offsetX: 30, offsetY: 7, align: 'center', listening: false,
            });
            worldFxLayer.add(label);
            shelterChoiceNodes.push(label);
        }
        worldFxLayer.batchDraw();
    },

    // Убирает всё, что показал drawShelterChoice.
    removeShelterChoice() {
        if (shelterLinesAnim !== null) {
            shelterLinesAnim.stop();
            shelterLinesAnim = null;
        }
        if (shelterChoiceNodes.length === 0) return;   // ничего не показывали
        shelterChoiceNodes.forEach(n => n.destroy());
        shelterChoiceNodes = [];
        RendererUI.removeRallyPlank('routChooseShelter');   // заодно перерисует uiLayer
        worldFxLayer.batchDraw();
    },

    clearAll() {
        RendererUI.removeShelterChoice();
        for (const [, node] of residualNodes) node.destroy();
        residualNodes.clear();
        losLines.forEach(l => l.destroy());
        losLines.length = 0;
        routLegalNodes.forEach(n => n.destroy());
        routLegalNodes.length = 0;
        routShelterNodes.forEach(n => n.destroy());
        routShelterNodes.length = 0;
        routPathNodes.forEach(n => n.destroy());
        routPathNodes.length = 0;
        ccHexNodes.forEach(n => n.destroy());
        ccHexNodes.length = 0;
        setupBoundsNodes.forEach(n => n.destroy());
        setupBoundsNodes.length = 0;
        smokeNodes.forEach(n => n.destroy());
        smokeNodes.length = 0;
        worldFxLayer?.batchDraw();
        // Удалить все .img-* (крутилка и другие персистентные UI-картинки)
        uiLayer?.getChildren(n => n.name()?.startsWith('img-')).forEach(n => n.destroy());
        // Удалить CC-панель если была.
        RendererUI.removeCCPanel();
        RendererUI.removeDice();
        uiLayer?.findOne('.turnText')?.destroy();
        uiLayer?.findOne('.hillCounter')?.destroy();
        uiLayer?.findOne('.vpCounter')?.destroy();
        uiLayer?.findOne('.axisVpCounter')?.destroy();
        RendererUI.removeGroupPanel();
        RendererUI.removeTargetPanel();
        RendererUI.removeCCAttackPanels();
        RendererUI.removeActiveSidePlank();
        RendererUI.removeRallyPlanks();
        uiLayer?.batchDraw();
    },

    init(ui, worldFx) {
        uiLayer      = ui;
        worldFxLayer = worldFx;
    },

    // ccLayer пересоздаётся при loadScenario, устанавливается отдельно от init.
    setCCLayer(cc) {
        ccLayer = cc;

        UIState.subscribe((action, label, data) => {
            if (action === 'add')            RendererUI.drawButton(data);
            if (action === 'remove')         RendererUI.removeButton(label);
            if (action === 'addImage')       RendererUI.drawImage(label, data);
            if (action === 'removeImage')    RendererUI.removeImage(label);
            if (action === 'rotateImage')    RendererUI.rotateImage(label, data.delta);
            if (action === 'changeBadge')    RendererUI.changeBadge(data.isAxis);
            if (action === 'fadeButton')     RendererUI.fadeButton(label);
            if (action === 'showSetupPanel') RendererUI.drawSetupPanel(data.bounds);
            if (action === 'hideSetupPanel') RendererUI.removeSetupPanel();
            if (action === 'setSetupBounds') RendererUI.drawSetupBounds(data.hexes);
            if (action === 'showDice')       RendererUI.drawDice(data.colored, data.white);
            if (action === 'hideDice')       RendererUI.removeDice();
            if (action === 'setTurnText')    RendererUI.drawTurnText(data.text);
            if (action === 'setHillControlText') RendererUI.drawHillControlText(data.text);
            if (action === 'setAlliedVPText')    RendererUI.drawAlliedVPText(data.text);
            if (action === 'setAxisVPText')      RendererUI.drawAxisVPText(data.text);
            if (action === 'showGroupPanel')     RendererUI.drawGroupPanel(data);
            if (action === 'hideGroupPanel')     RendererUI.removeGroupPanel();
            if (action === 'showTargetPanel')    RendererUI.drawTargetPanel(data.targets);
            if (action === 'hideTargetPanel')    RendererUI.removeTargetPanel();
            if (action === 'centerOnHex')        RendererUI.centerCameraOnHex(data.hex);
            if (action === 'setHoverFP')         RendererUI.drawHoverFP(data.hex, data.fp);
            if (action === 'clearHoverFP')       RendererUI.removeHoverFP();
            if (action === 'showCCAttackPanels') RendererUI.drawCCAttackPanels(data.panels);
            if (action === 'hideCCAttackPanels') RendererUI.removeCCAttackPanels();
            if (action === 'showActiveSidePlank') RendererUI.drawActiveSidePlank(data);
            if (action === 'hideActiveSidePlank') RendererUI.removeActiveSidePlank();
            if (action === 'showAmbushInfoPlank') RendererUI.drawAmbushInfoPlank(data);
            if (action === 'hideAmbushInfoPlank') RendererUI.removeAmbushInfoPlank();
            if (action === 'showRallyPlank')  RendererUI.drawRallyPlank(label);
            if (action === 'hideRallyPlanks') RendererUI.removeRallyPlanks();
            if (action === 'setRallyBottomPlankLines')  RendererUI.drawRallyBottomPlankLines(data.points);
            if (action === 'hideRallyPlank')  RendererUI.removeRallyPlank(label);
            if (action === 'flashLOS')       RendererUI.drawLOSLine(data.from, data.to, data.color);
            if (action === 'clearLOS')       RendererUI.clearLOS();
            if (action === 'flashHitPoints') RendererUI.drawHitPoints(data);
            if (action === 'setResidualFP')  RendererUI.drawResidualCounter(data.hex, data.fp);
            if (action === 'setSmoke')       RendererUI.drawSmoke(data.hex);
            if (action === 'clearSmoke')     RendererUI.removeSmoke(data.hex);
            if (action === 'setRoutLegalHexes') RendererUI.drawRoutLegalHexes(data.hexes);
            if (action === 'setRoutShelters')   RendererUI.drawRoutShelters(data.hexes);
            if (action === 'setShelterChoice')  RendererUI.drawShelterChoice(data.hexes);
            if (action === 'pressButton')       RendererUI.pressButton(data.label);
            if (action === 'setRoutPathHexes')  RendererUI.drawRoutPathHexes(data.hexes);
            if (action === 'setCCHexes')        RendererUI.drawCCHexes(data.hexes);
            if (action === 'showCCPanel')       RendererUI.drawCCPanel(data.units);
            if (action === 'hideCCPanel')       RendererUI.removeCCPanel();
            if (action === 'setCCPanelSelect')  RendererUI.updateCCPanelSelect(data.selectedIds);
            if (action === 'showTransferPanel')     RendererUI.drawTransferPanel(data.units);
            if (action === 'hideTransferPanel')     RendererUI.removeTransferPanel();
            if (action === 'setTransferPanelSelect') RendererUI.updateTransferPanelSelect(data.selectedIds);
        });

        // первичная отрисовка уже добавленных кнопок
        Object.values(UIState.buttons).forEach(def => RendererUI.drawButton(def));
    },

    clearLOS() {
        losLines.forEach(l => l.destroy());
        losLines.length = 0;
        worldFxLayer?.batchDraw();
    },

    drawLOSLine(from, to, color = 'red') {
        const line = new Konva.Line({
            points: [from.x, from.y, to.x, to.y],
            stroke: color,
            strokeWidth: 1,
            listening: false,
        });
        worldFxLayer.add(line);
        losLines.push(line);
        worldFxLayer.batchDraw();
    },

    // Простая анимация дыма — 4 полупрозрачных серых кружка, поднимаются и растворяются
    // со сдвигом фазы, чтобы дым всегда был "живой".
    drawSmoke(hex) {
        const { x, y } = hexToPixel(hex.col, hex.row);
        const group = new Konva.Group({ x, y, listening: false });

        const N = 8;   // погуще: 8 puff'ов вместо 4
        const puffs = [];
        for (let i = 0; i < N; i++) {
            const puff = new Konva.Circle({
                x: 0, y: 28,   // старт ещё ниже
                radius: 6,
                fill: '#888',
                opacity: 0.6,
            });
            group.add(puff);
            puffs.push(puff);
        }
        worldFxLayer.add(group);
        smokeNodes.push(group);

        // Каждый кружок проходит цикл ~2.5 сек: растёт, поднимается, покачивается, растворяется.
        // Фазы со сдвигом (i / N) — всегда несколько puff'ов на разных стадиях.
        const anim = new Konva.Animation((frame) => {
            const t = frame.time / 1000;
            puffs.forEach((puff, i) => {
                const phase = (t * 0.4 + i / N) % 1;
                const r     = 6 + phase * 18;
                const yOff  = 28 - phase * 46;   // старт ещё ниже (+28), поднимается до -18
                const alpha = (1 - phase) * 0.7;
                // Амплитуда покачивания растёт с фазой: маленькая у только что появившихся,
                // широкая у поднявшихся вверх
                const amp   = 5 + phase * 9;
                const xOff  = Math.sin(phase * Math.PI * 2 + i) * amp;
                puff.radius(r);
                puff.x(xOff);
                puff.y(yOff);
                puff.opacity(alpha);
            });
        }, worldFxLayer);
        anim.start();
        smokeByHex[`${hex.col}-${hex.row}`] = { group, anim };
        return { group, anim };
    },

    // Остановить анимацию и уничтожить рисунок дыма в одном гексе.
    removeSmoke(hex) {
        const key = `${hex.col}-${hex.row}`;
        const entry = smokeByHex[key];
        if (!entry) return;
        entry.anim.stop();
        entry.group.destroy();
        const i = smokeNodes.indexOf(entry.group);
        if (i !== -1) smokeNodes.splice(i, 1);   // убрать и из общего списка (его использует cleanAll)
        delete smokeByHex[key];
        worldFxLayer.batchDraw();
    },

    drawResidualCounter(hex, fp) {
        const key = `${hex.col},${hex.row}`;
        // удалить старый если есть (обновление или очистка)
        const old = residualNodes.get(key);
        if (old) { old.destroy(); residualNodes.delete(key); }

        if (fp <= 0) { worldFxLayer.batchDraw(); return; }

        const { x, y } = hexToPixel(hex.col, hex.row);
        const group = new Konva.Group({ x, y, listening: false });

        // Комиксный бёрст: 12 лучей, псевдо-рандомно неровные (seed от хекса — стабильно),
        // тонкая красная обводка, прозрачная заливка
        const seed = (hex.col * 31 + hex.row * 17) & 0xffff;
        let s = seed || 1;
        const rng = () => (s = (s * 9301 + 49297) % 233280) / 233280;

        const numPoints = 12;
        const outerR    = 30;
        const innerR    = 14;
        const jitter    = 6;
        const points    = [];
        for (let i = 0; i < numPoints * 2; i++) {
            const isOuter = i % 2 === 0;
            const baseR   = isOuter ? outerR : innerR;
            const r       = baseR + (rng() - 0.5) * jitter;
            const angle   = (i / (numPoints * 2)) * Math.PI * 2 - Math.PI / 2;
            points.push(r * Math.cos(angle), r * Math.sin(angle));
        }
        group.add(new Konva.Line({
            points,
            stroke:      'red',
            strokeWidth: 1,
            closed:      true,
        }));

        // Текст в три строки по центру звезды: Residual / Fire / число
        const lines      = ['Residual', 'Fire', String(fp)];
        const lineHeight = 8;
        const startY     = -(lines.length * lineHeight) / 2;
        lines.forEach((line, i) => {
            group.add(new Konva.Text({
                x: -30, y: startY + i * lineHeight,
                width: 60, height: lineHeight,
                text: line,
                fill: 'white',
                fontSize: 7,
                fontStyle: 'bold',
                align: 'center',
                verticalAlign: 'middle',
            }));
        });
        worldFxLayer.add(group);
        residualNodes.set(key, group);
        worldFxLayer.batchDraw();
    },

    // Подсветка легальных hex'ов для routing unit (RtPh): зелёные полупрозрачные ромбы.
    // Пустой массив → очистить подсветку.
    drawRoutLegalHexes(hexes) {
        routLegalNodes.forEach(n => n.destroy());
        routLegalNodes.length = 0;
        for (const h of hexes) {
            const { x, y } = hexToPixel(h.col, h.row);
            const node = new Konva.RegularPolygon({
                x, y, sides: 6, radius: R,
                fill: 'rgba(80,220,80,0.35)',
                stroke: 'rgba(30,180,30,0.9)',
                strokeWidth: 2,
                rotation: 30,
                listening: false,
            });
            worldFxLayer.add(node);
            routLegalNodes.push(node);
        }
        worldFxLayer.batchDraw();
    },

    // Подсветка потенциальных укрытий router'а (RtPh): синие полупрозрачные ромбы.
    // Пустой массив → очистить.
    drawRoutShelters(hexes) {
        routShelterNodes.forEach(n => n.destroy());
        routShelterNodes.length = 0;
        for (const h of hexes) {
            const { x, y } = hexToPixel(h.col, h.row);
            const node = new Konva.RegularPolygon({
                x, y, sides: 6, radius: R,
                fill: 'rgba(80,140,240,0.35)',
                stroke: 'rgba(30,80,200,0.9)',
                strokeWidth: 2,
                rotation: 30,
                listening: false,
            });
            worldFxLayer.add(node);
            routShelterNodes.push(node);
        }
        worldFxLayer.batchDraw();
    },

    // Подсветка коридора путей до shelter'ов (RtPh): фиолетовые полупрозрачные ромбы.
    // Пустой массив → очистить.
    drawRoutPathHexes(hexes) {
        routPathNodes.forEach(n => n.destroy());
        routPathNodes.length = 0;
        for (const h of hexes) {
            const { x, y } = hexToPixel(h.col, h.row);
            const node = new Konva.RegularPolygon({
                x, y, sides: 6, radius: R,
                fill: 'rgba(180,80,220,0.30)',
                stroke: 'rgba(140,30,180,0.9)',
                strokeWidth: 2,
                rotation: 30,
                listening: false,
            });
            worldFxLayer.add(node);
            routPathNodes.push(node);
        }
        worldFxLayer.batchDraw();
    },

    // Подсветка CC-хексов (CCPh): красные полупрозрачные ромбы, под юнитами.
    drawCCHexes(hexes) {
        ccHexNodes.forEach(n => n.destroy());
        ccHexNodes.length = 0;
        if (!ccLayer) return;
        for (const h of hexes) {
            const { x, y } = hexToPixel(h.col, h.row);
            const node = new Konva.RegularPolygon({
                x, y, sides: 6, radius: R,
                fill: 'rgba(220,20,20,0.35)',
                stroke: 'rgba(180,0,0,0.9)',
                strokeWidth: 2,
                rotation: 30,
                listening: false,
            });
            ccLayer.add(node);
            ccHexNodes.push(node);
        }
        ccLayer.batchDraw();
    },

    // Панель для CC-разрешения: вертикальный список Konva.Image юнитов из currentCCHex.
    // Каждая мини-группа имеет attr ccPanel=true + unitId для interpreter'а.
    drawCCPanel(units) {
        RendererUI.removeCCPanel();
        if (!units.length) return;

        const first = units[0].image;
        const uw = first.width;
        const uh = first.height;
        const gap = 4;
        const totalH = units.length * (uh + gap) - gap;
        const stage = uiLayer.getStage();
        const panelX = 1360;   // 1383 - 23 (половина ширины иконки); центр панели совпадёт с центром крутилки
        const panelY = 170;

        const panel = new Konva.Group({ x: panelX, y: panelY, name: 'ccPanel' });
        panel.add(new Konva.Rect({
            x: -8, y: -8, width: uw + 16, height: totalH + 16,
            fill: 'rgba(0,0,0,0.7)', cornerRadius: 4,
        }));

        units.forEach((u, i) => {
            const y = i * (uh + gap);
            const row = new Konva.Group({ x: 0, y, name: 'ccPanelRow' });
            row.setAttr('ccPanel', true);
            row.setAttr('unitId', u.id);
            const image = new Konva.Image({ image: u.image, x: 0, y: 0, width: uw, height: uh });
            image.setAttr('unitId', u.id);   // клик по image → interpreter возьмёт unitId
            const selRect = new Konva.Rect({
                x: 0, y: 0, width: uw, height: uh,
                stroke: 'red', strokeWidth: 1,
                visible: false,
                name: `ccPanelSelect-${u.id}`,
                listening: false,
            });
            row.add(image, selRect);
            panel.add(row);
        });

        uiLayer.add(panel);
        uiLayer.batchDraw();
    },

    removeCCPanel() {
        const panel = uiLayer?.findOne('.ccPanel');
        if (panel) { panel.destroy(); uiLayer.batchDraw(); }
    },

    // Панель для transfer weapons (RPh): аналог CC-панели, но attr transferPanel.
    drawTransferPanel(units) {
        RendererUI.removeTransferPanel();
        if (!units.length) return;

        const first = units[0].image;
        const uw = first.width;
        const uh = first.height;
        const gap = 4;
        const totalH = units.length * (uh + gap) - gap;
        const stage = uiLayer.getStage();
        const panelX = stage.width() - 122 - uw / 2 + 15;   // центр под крутилкой, плюс 15 px вправо (ручная подгонка)
        const panelY = 170;                                  // под крутилкой, на 30 px выше прежних 200 (ручная подгонка)

        const panel = new Konva.Group({ x: panelX, y: panelY, name: 'transferPanel' });
        panel.add(new Konva.Rect({
            x: -8, y: -8, width: uw + 16, height: totalH + 16,
            fill: 'rgba(0,0,0,0.7)', cornerRadius: 4,
        }));

        units.forEach((u, i) => {
            const y = i * (uh + gap);
            const row = new Konva.Group({ x: 0, y, name: 'transferPanelRow' });
            row.setAttr('transferPanel', true);
            row.setAttr('unitId', u.id);
            const image = new Konva.Image({ image: u.image, x: 0, y: 0, width: uw, height: uh });
            image.setAttr('unitId', u.id);
            const selRect = new Konva.Rect({
                x: 0, y: 0, width: uw, height: uh,
                stroke: 'red', strokeWidth: 1,
                visible: false,
                name: `transferPanelSelect-${u.id}`,
                listening: false,
            });
            row.add(image, selRect);
            panel.add(row);
        });

        uiLayer.add(panel);
        uiLayer.batchDraw();
    },

    updateTransferPanelSelect(selectedIds) {
        const panel = uiLayer?.findOne('.transferPanel');
        if (!panel) return;
        const set = new Set(selectedIds);
        panel.find('Rect').forEach(r => {
            const name = r.name() || '';
            if (!name.startsWith('transferPanelSelect-')) return;
            const uid = name.slice('transferPanelSelect-'.length);
            r.visible(set.has(uid));
        });
        uiLayer.batchDraw();
    },

    removeTransferPanel() {
        const panel = uiLayer?.findOne('.transferPanel');
        if (panel) { panel.destroy(); uiLayer.batchDraw(); }
    },

    // Setup-панель = только фон-подложка (Konva.Rect). Юниты в неё не входят —
    // они живут на uiLayer сами по себе, setupPhase позиционирует их напрямую.
    drawSetupPanel(bounds) {   // bounds: {x, y, w, h}
        RendererUI.removeSetupPanel();
        const rect = new Konva.Rect({
            x: bounds.x, y: bounds.y, width: bounds.w, height: bounds.h,
            fill: 'rgba(0,0,0,0.7)', cornerRadius: 4,
            name: 'setupPanel', listening: true,
        });
        uiLayer.add(rect);
        rect.moveToBottom();   // чтобы юниты поверх
        uiLayer.batchDraw();
    },

    removeSetupPanel() {
        const panel = uiLayer?.findOne('.setupPanel');
        if (panel) { panel.destroy(); uiLayer.batchDraw(); }
    },

    // Пара d6 (colored + white) под крутилкой. Клик скрывает.
    drawDice(colored, white) {
        RendererUI.removeDice();
        const DIE = 30, GAP = 6, PAD = 6;
        const w = PAD * 2 + DIE * 2 + GAP;
        const h = PAD * 2 + DIE;
        const stage = uiLayer.getStage();
        // Центруем под крутилкой (её центр ≈ stage.width() - 122).
        const x = stage.width() - 122 - w / 2 + 10;
        const y = 135;
        const group = new Konva.Group({ x, y, name: 'diceDisplay' });
        group.add(new Konva.Rect({ x: 0, y: 0, width: w, height: h, fill: 'rgba(0,0,0,0.7)', cornerRadius: 4 }));
        group.add(_makeDie(PAD,              PAD, DIE, 'red',   colored, 'white'));
        group.add(_makeDie(PAD + DIE + GAP,  PAD, DIE, 'white', white,   'black'));
        group.on('click', () => RendererUI.removeDice());
        uiLayer.add(group);
        uiLayer.batchDraw();
    },

    removeDice() {
        const d = uiLayer?.findOne('.diceDisplay');
        if (d) { d.destroy(); uiLayer.batchDraw(); }
    },

    // Счётчик Allied VP под hill-counter.
    drawAlliedVPText(text) {
        uiLayer?.findOne('.vpCounter')?.destroy();
        const stage = uiLayer.getStage();
        const t = new Konva.Text({
            x: stage.width() / 2 - 220, y: 2,   // чуть левее центра, Allied — слева от Axis
            width: 100,
            text, fill: 'white', fontSize: 12, fontStyle: 'bold',
            align: 'center',
            name: 'vpCounter',
            listening: false,
        });
        uiLayer.add(t);
        uiLayer.batchDraw();
    },

    // Рисует панель групп: число MF сверху, фон, иконки по координатам из layout.
    drawGroupPanel(layout) {
        RendererUI.removeGroupPanel();
        RendererUI.removeTargetPanel();   // новая группа заменяет target-панель
        // Число MF над панелью — для MG.
        if (layout.mf !== null && layout.mf !== undefined) {
            const mfText = new Konva.Text({
                x: layout.x, y: layout.y - 18,
                width: layout.w,
                text: `MF: ${layout.mf}`,
                fill: 'white', fontSize: 12, fontStyle: 'bold',
                align: 'center',
                name: 'groupPanelMF',
                listening: false,
            });
            uiLayer.add(mfText);
            groupPanelNodes.push(mfText);
        }
        // Число FP над панелью — для FG.
        if (layout.fp !== null && layout.fp !== undefined) {
            const fpText = new Konva.Text({
                x: layout.x, y: layout.y - 18,
                width: layout.w,
                text: `FP: ${layout.fp}`,
                fill: 'white', fontSize: 12, fontStyle: 'bold',
                align: 'center',
                name: 'groupPanelFP',
                listening: false,
            });
            uiLayer.add(fpText);
            groupPanelNodes.push(fpText);
        }
        // Фон панели.
        const bg = new Konva.Rect({
            x: layout.x, y: layout.y, width: layout.w, height: layout.h,
            fill: 'rgba(0,0,0,0.7)', cornerRadius: 4,
            name: 'groupPanel',
            listening: false,
        });
        uiLayer.add(bg);
        groupPanelNodes.push(bg);
        // Иконки — каждая со своей картинкой и позицией из items (payload несёт image ref).
        for (const it of layout.items) {
            if (!it.image) continue;
            const node = new Konva.Image({
                x: it.x, y: it.y,
                image: it.image,
                width: UNIT_IMAGE_SIZE, height: UNIT_IMAGE_SIZE,
                listening: false,
            });
            uiLayer.add(node);
            groupPanelNodes.push(node);
        }
        uiLayer.batchDraw();
    },

    // Снять панель групп — чистит все ноды из трекера.
    removeGroupPanel() {
        for (const n of groupPanelNodes) n.destroy();
        groupPanelNodes.length = 0;
        uiLayer?.batchDraw();
    },

    // Панель целей по итогу огня: по строке на цель, слева before-иконка, справа after.
    // Для KIA (after.kia=true) поверх after-иконки красная надпись «KIA».
    drawTargetPanel(targets) {
        RendererUI.removeTargetPanel();
        RendererUI.removeGroupPanel();   // панель групп прячется — её место занимает target-панель

        const PANEL_Y            = 250;
        const PANEL_RIGHT_MARGIN = 51;
        const PAD_X              = 10;
        const PAD_Y              = 8;
        const GAP_X              = 20;   // зазор before/after — в нём стрелка «›»
        const GAP_Y              = 4;    // зазор между строками

        const w = PAD_X * 2 + UNIT_IMAGE_SIZE * 2 + GAP_X;
        const h = targets.length * UNIT_IMAGE_SIZE
               + (targets.length - 1) * GAP_Y
               + PAD_Y * 2;
        const stage = uiLayer.getStage();
        const px = stage.width() - w - PANEL_RIGHT_MARGIN;
        const py = PANEL_Y;

        const bg = new Konva.Rect({
            x: px, y: py, width: w, height: h,
            fill: 'rgba(0,0,0,0.7)', cornerRadius: 4,
            name: 'targetPanel',
            listening: false,
        });
        uiLayer.add(bg);
        targetPanelNodes.push(bg);

        targets.forEach((t, idx) => {
            const iy = py + PAD_Y + idx * (UNIT_IMAGE_SIZE + GAP_Y);
            if (t.beforeImage) {
                const beforeNode = new Konva.Image({
                    x: px + PAD_X, y: iy,
                    image: t.beforeImage,
                    width: UNIT_IMAGE_SIZE, height: UNIT_IMAGE_SIZE,
                    listening: false,
                });
                uiLayer.add(beforeNode);
                targetPanelNodes.push(beforeNode);
            }
            const afterX = px + PAD_X + UNIT_IMAGE_SIZE + GAP_X;
            // Стрелка «›» между before и after — переход состояния.
            if (t.beforeImage && t.after) {
                const arrow = _drawTransitionChevron(afterX - GAP_X, iy, GAP_X);
                uiLayer.add(arrow);
                targetPanelNodes.push(arrow);
            }
            if (t.after && t.after.image) {
                const afterNode = new Konva.Image({
                    x: afterX, y: iy,
                    image: t.after.image,
                    width: UNIT_IMAGE_SIZE, height: UNIT_IMAGE_SIZE,
                    listening: false,
                });
                uiLayer.add(afterNode);
                targetPanelNodes.push(afterNode);
            }
            if (t.after && t.after.kia) {
                const kia = new Konva.Text({
                    x: afterX, y: iy,
                    width: UNIT_IMAGE_SIZE, height: UNIT_IMAGE_SIZE,
                    text: 'KIA',
                    fill: 'red', stroke: 'black', strokeWidth: 1,
                    fontSize: 16, fontStyle: 'bold',
                    align: 'center', verticalAlign: 'middle',
                    listening: false,
                });
                uiLayer.add(kia);
                targetPanelNodes.push(kia);
            }
            // Pinned-маркер поверх after-иконки (не рисуем для KIA — юнит уже уничтожен).
            if (t.after && t.after.pinned && !t.after.kia) {
                const pinW    = Math.round(UNIT_IMAGE_SIZE * 0.375);
                const pinH    = Math.round(UNIT_IMAGE_SIZE * 0.208);
                const pinFont = Math.round(UNIT_IMAGE_SIZE * 0.167);
                const pinBg = new Konva.Rect({
                    x: afterX, y: iy,
                    width: pinW, height: pinH,
                    fill: 'white',
                    listening: false,
                });
                const pinTxt = new Konva.Text({
                    x: afterX + 1, y: iy + 1,
                    text: 'pin', fill: 'red', fontSize: pinFont, fontStyle: 'bold',
                    listening: false,
                });
                uiLayer.add(pinBg, pinTxt);
                targetPanelNodes.push(pinBg, pinTxt);
            }
            // Wounded-маркер поверх after-иконки (белая полоса сверху, красный "+" и слово "wound").
            if (t.after && t.after.wounded && !t.after.kia) {
                const stripeH    = Math.round(UNIT_IMAGE_SIZE * 0.167);
                const stripeFont = Math.round(UNIT_IMAGE_SIZE * 0.146);
                const crossFont  = Math.round(UNIT_IMAGE_SIZE * 0.25);
                const wRect = new Konva.Rect({
                    x: afterX, y: iy,
                    width: UNIT_IMAGE_SIZE, height: stripeH,
                    fill: 'white',
                    listening: false,
                });
                const wCross = new Konva.Text({
                    x: afterX + 1, y: iy - 2,
                    text: '+', fill: 'red', fontSize: crossFont, fontStyle: 'bold',
                    listening: false,
                });
                const wText = new Konva.Text({
                    x: afterX, y: iy,
                    width: UNIT_IMAGE_SIZE, height: stripeH,
                    text: 'wound', fill: 'red', fontSize: stripeFont, fontStyle: 'bold',
                    align: 'center', verticalAlign: 'middle',
                    listening: false,
                });
                uiLayer.add(wRect, wCross, wText);
                targetPanelNodes.push(wRect, wCross, wText);
            }
        });
        uiLayer.batchDraw();
    },

    removeTargetPanel() {
        for (const n of targetPanelNodes) n.destroy();
        targetPanelNodes.length = 0;
        uiLayer?.batchDraw();
    },

    // Сдвигает stage так, чтобы hex оказался в центре viewport'а. uiLayer синхронизируется.
    centerCameraOnHex(hex) {
        const stage = uiLayer.getStage();
        const { x: wx, y: wy } = hexToPixel(hex.col, hex.row);
        stage.x(stage.width() / 2 - wx);
        stage.y(stage.height() / 2 - wy);
        uiLayer.x(-stage.x());
        uiLayer.y(-stage.y());
        stage.batchDraw();
    },

    // Горизонтальные VS-панели CC-атак: по одной строке на подтверждённую или in-progress атаку.
    // 3 слота слева + VS + 3 слота справа. Если юнитов >3 на сторону — накладываем с постоянным offset.
    drawCCAttackPanels(panels) {
        RendererUI.removeCCAttackPanels();

        const drawSide = (items, baseX, py) => {
            items.forEach((it, i) => {
                if (!it.image) return;
                const slotIdx     = Math.min(i, 2);
                const extraOffset = i > 2 ? (i - 2) * CC_PANEL_OFFSET : 0;
                const ix = baseX + slotIdx * (UNIT_IMAGE_SIZE + CC_PANEL_GAP) + extraOffset;
                const iy = py + CC_PANEL_PAD_Y;
                const node = new Konva.Image({
                    x: ix, y: iy, image: it.image,
                    width: UNIT_IMAGE_SIZE, height: UNIT_IMAGE_SIZE,
                    listening: false,
                });
                uiLayer.add(node);
                ccAttackPanelsNodes.push(node);
                if (it.kia) {
                    const kia = new Konva.Text({
                        x: ix, y: iy,
                        width: UNIT_IMAGE_SIZE, height: UNIT_IMAGE_SIZE,
                        text: 'KIA', fill: 'red', stroke: 'black', strokeWidth: 1,
                        fontSize: 16, fontStyle: 'bold',
                        align: 'center', verticalAlign: 'middle',
                        listening: false,
                    });
                    uiLayer.add(kia);
                    ccAttackPanelsNodes.push(kia);
                }
            });
        };

        panels.forEach(p => {
            const px = CC_PANEL_X;
            const py = CC_PANEL_Y + p.slot * CC_PANEL_STEP_Y;

            const bg = new Konva.Rect({
                x: px, y: py, width: CC_PANEL_TOTAL_W, height: CC_PANEL_H,
                fill: 'rgba(0,0,0,0.7)', cornerRadius: 4,
                name: 'ccAttackPanel', listening: false,
            });
            uiLayer.add(bg);
            ccAttackPanelsNodes.push(bg);

            const vs = new Konva.Text({
                x: px + CC_PANEL_PAD_X + CC_PANEL_HALF_W, y: py,
                width: CC_PANEL_VS_W, height: CC_PANEL_H,
                text: 'VS', fill: 'red', fontSize: 18, fontStyle: 'bold',
                align: 'center', verticalAlign: 'middle',
                listening: false,
            });
            uiLayer.add(vs);
            ccAttackPanelsNodes.push(vs);

            drawSide(p.left,  px + CC_PANEL_PAD_X,                                      py);
            drawSide(p.right, px + CC_PANEL_PAD_X + CC_PANEL_HALF_W + CC_PANEL_VS_W,    py);
        });
        uiLayer.batchDraw();
    },

    removeCCAttackPanels() {
        for (const n of ccAttackPanelsNodes) n.destroy();
        ccAttackPanelsNodes.length = 0;
        uiLayer?.batchDraw();
    },

    // Планка «[side] choose Close Combatants :» вместо RollAmbush (ambush без успеха).
    drawActiveSidePlank({ slot = 0, badge }) {
        const x = CC_PANEL_X;
        const y = CC_PANEL_Y + slot * CC_PANEL_STEP_Y;          // общая сетка слотов с VS-панелями
        const H    = CC_PANEL_H;              // та же высота что VS-панели
        const PAD  = CC_PANEL_PAD_X;
        const ICON = UNIT_IMAGE_SIZE;
        const W    = 280;                     // ширина — подогнано под текст

        const bg = new Konva.Rect({
            x, y, width: W, height: H,
            fill: 'rgba(255,255,255,0.7)', cornerRadius: 4,
            name: 'activeSidePlank', listening: false,
        });
        uiLayer.add(bg);

        const src = badge === 'axis' ? './graf/turnphaseaxis.gif' : './graf/turnphaseallied.gif';
        const img = getImage(src);            // из кэша (уже загружено для крутилки)
        if (img) {
            const scale = Math.min(ICON / img.width, ICON / img.height);   // уместить в ICON x ICON с сохранением пропорций
            const h = img.height * scale;
            const icon = new Konva.Image({
                x: x + PAD, y: y + (H - h) / 2,                            // центровка по реальной высоте
                image: img,
                scaleX: scale, scaleY: scale,
                name: 'activeSidePlank', listening: false,
            });
            uiLayer.add(icon);
        }

        const txt = new Konva.Text({
            x: x + PAD + ICON + 8, y,
            height: H,
            text: 'choose Close Combatants :',
            fill: 'black', fontSize: 14, fontStyle: 'bold',
            verticalAlign: 'middle',
            name: 'activeSidePlank', listening: false,
        });
        uiLayer.add(txt);
        uiLayer.batchDraw();
    },

    removeActiveSidePlank() {
        uiLayer?.find('.activeSidePlank').forEach(n => n.destroy());
        uiLayer?.batchDraw();
    },

    // Инфо-планка: 1 секунду после успешного Ambush, пишет "Ambush ! declares first".
    // Чёрный фон с прозрачностью, "Ambush !" красным. Выводится по центру экрана.
    drawAmbushInfoPlank({ badge }) {
        const H    = CC_PANEL_H;
        const PAD  = CC_PANEL_PAD_X;
        const ICON = UNIT_IMAGE_SIZE;
        const W    = 280;
        const x = (window.innerWidth - W) / 2;   // по X — центр экрана
        const y = CC_PANEL_Y;                    // по Y — вровень с choose-планкой (слот 0)

        const bg = new Konva.Rect({
            x, y, width: W, height: H,
            fill: 'rgba(0,0,0,0.7)', cornerRadius: 4,       // чёрный с прозрачностью
            name: 'ambushInfoPlank', listening: false,
        });
        uiLayer.add(bg);

        // "Ambush !" красным — слева
        const txtRed = new Konva.Text({
            x: x + PAD, y,
            height: H,
            text: 'Ambush !',
            fill: '#e03030', fontSize: 14, fontStyle: 'bold',
            verticalAlign: 'middle',
            name: 'ambushInfoPlank', listening: false,
        });
        uiLayer.add(txtRed);

        const src = badge === 'axis' ? './graf/turnphaseaxis.gif' : './graf/turnphaseallied.gif';
        const img = getImage(src);
        const iconX = x + PAD + txtRed.width() + 8;   // бейдж после "Ambush !"
        if (img) {
            const scale = Math.min(ICON / img.width, ICON / img.height);
            const h = img.height * scale;
            const icon = new Konva.Image({
                x: iconX, y: y + (H - h) / 2,
                image: img,
                scaleX: scale, scaleY: scale,
                name: 'ambushInfoPlank', listening: false,
            });
            uiLayer.add(icon);
        }

        // " declares first" белым — после бейджа
        const txtWhite = new Konva.Text({
            x: iconX + ICON + 8, y,
            height: H,
            text: ' declares first',
            fill: 'white', fontSize: 14, fontStyle: 'bold',
            verticalAlign: 'middle',
            name: 'ambushInfoPlank', listening: false,
        });
        uiLayer.add(txtWhite);

        uiLayer.batchDraw();
    },

    removeAmbushInfoPlank() {
        uiLayer?.find('.ambushInfoPlank').forEach(n => n.destroy());
        uiLayer?.batchDraw();
    },

    // Планка на месте двух кнопок подфазы Rally (x=10…300, высота 36 — как у кнопок).
    // Чёрный фон с прозрачностью (как у Ambush-планки), белый текст по центру в две строки.
    drawRallyPlank(key) {
        const { y, text, bottomCenter, white, width } = RALLY_PLANKS[key];
        const defaultBottomW = width !== undefined ? width : 330;   // у планки может быть своя ширина (длинный текст)
        const W = bottomCenter ? defaultBottomW : 290, H = 36;      // нижние планки шире — слева значок
        const px = bottomCenter ? (window.innerWidth - W) / 2 : 10;       // по центру экрана или у левого края
        const py = bottomCenter ? window.innerHeight - H - 70 : y;        // внизу с отступом 70 px или фиксированный y
        if (bottomCenter) rallyBottomPlankCenter = { x: px + W / 2, y: py + H / 2 };   // запоминаем для линий
        const bg = new Konva.Rect({
            x: px, y: py, width: W, height: H,
            fill: white ? 'rgba(255,255,255,0.9)' : (bottomCenter ? '#000' : 'rgba(0,0,0,0.7)'), cornerRadius: 4,   // нижняя планка непрозрачная
            name: `rallyPlank rallyPlank-${key}`, listening: false,      // второе имя — для удаления по ключу
        });
        // Значок слева и сдвиг текста вправо — только у нижних планок.
        const ICON_H = H - 8;
        const iconScale = ICON_H / RALLY_BOTTOM_ICON_CROP.height;
        const iconW = RALLY_BOTTOM_ICON_CROP.width * iconScale;
        const textX = bottomCenter ? px + 8 + iconW + 8 : px;                       // текст правее значка
        const textW = bottomCenter ? W - (8 + iconW + 8) - 8 : W;
        const txt = new Konva.Text({
            x: textX, y: py, width: textW, height: H,
            text, fill: white ? '#000' : '#fff', fontSize: 12, align: 'center', verticalAlign: 'middle',
            name: `rallyPlank rallyPlank-${key}`, listening: false,
        });
        uiLayer.add(bg);
        uiLayer.add(txt);
        if (bottomCenter) {
            const icon = getImage(RALLY_BOTTOM_ICON);
            if (icon) uiLayer.add(new Konva.Image({
                image: icon, crop: RALLY_BOTTOM_ICON_CROP,
                x: px + 8, y: py + 4,
                width: iconW, height: ICON_H,
                name: `rallyPlank rallyPlank-${key}`, listening: false,      // те же имена, чтобы убираться вместе с планкой
            }));
        }
        uiLayer.batchDraw();
    },

    removeRallyPlanks() {
        if (!uiLayer) return;
        rallyBottomPlankLinePoints = [];
        rallyBottomPlankCenter = null;
        RendererUI.refreshRallyBottomPlankLines();   // точек нет — линии стираются
        uiLayer.find('.rallyPlank').forEach(n => n.destroy());
        uiLayer.batchDraw();
    },

    // Убирает одну планку по ключу (имя ноды 'rallyPlank-<key>').
    removeRallyPlank(key) {
        if (!uiLayer) return;
        uiLayer.find(`.rallyPlank-${key}`).forEach(n => n.destroy());
        uiLayer.batchDraw();
    },

    // Рисует красные линии от центра нижней планки Rally к точкам. Вызывается при входе в DM-removal / Recovery и при смене набора целей.
    drawRallyBottomPlankLines(points) {
        rallyBottomPlankLinePoints = points;
        RendererUI.refreshRallyBottomPlankLines();
    },

    // Перерисовывает красные линии от нижней планки Rally к юнитам с нуля.
    // Вызывается: из drawRallyBottomPlankLines (вход в DM-removal / Recovery и смена набора целей), из scrollLoop (камера сдвинулась)
    // и из removeRallyPlanks (конец Rally, точек уже нет — линии просто стираются).
    refreshRallyBottomPlankLines() {
        // 1. Стираем линии, нарисованные предыдущим вызовом этого же метода.
        //    Проще нарисовать заново, чем двигать существующие. При первом вызове стирать нечего.
        rallyBottomPlankLines.forEach(l => l.destroy());
        rallyBottomPlankLines.length = 0;

        // 2. Планки на экране нет — линии не нужны (после стирания выше слой остаётся чистым).
        if (!rallyBottomPlankCenter) { worldFxLayer.batchDraw(); return; }

        // 3. Начало линии — центр планки. Планка лежит в uiLayer и привязана к экрану,
        //    а линии рисуются в worldFxLayer, который двигается вместе с картой.
        //    uiLayer сдвинут на минус сдвиг камеры (main.js: uiLayer.x(-stage.x())),
        //    поэтому «экранная точка + uiLayer.x()» = та же точка в мировых координатах.
        const fromX = rallyBottomPlankCenter.x + uiLayer.x();
        const fromY = rallyBottomPlankCenter.y + uiLayer.y();

        // 4. Концы линий — rallyBottomPlankLinePoints: центры юнитов в мировых координатах.
        //    Их считает engine (_dmKeepLinePoints / _rallyRecoveryLinePoints), передаёт через UIState.setRallyBottomPlankLines,
        //    а drawRallyBottomPlankLines кладёт в rallyBottomPlankLinePoints перед вызовом этого метода.
        //    По одной красной линии толщиной 1, как у LoS; listening:false — клики проходят сквозь линию.
        for (const p of rallyBottomPlankLinePoints) {
            // Цвет из точки (например синий для can rout), иначе красный по умолчанию.
            const color = p.color !== undefined ? p.color : 'red';
            const line = new Konva.Line({
                points: [fromX, fromY, p.x, p.y],
                stroke: color, strokeWidth: 1, listening: false,
            });
            worldFxLayer.add(line);
            rallyBottomPlankLines.push(line);   // запоминаем, чтобы стереть при следующем вызове
        }

        // 5. Один раз перерисовываем слой после всех линий.
        worldFxLayer.batchDraw();
    },

    // Текст итогового FP у левого-верхнего угла hex'а (world-anchored на worldFxLayer).
    drawHoverFP(hex, fp) {
        RendererUI.removeHoverFP();
        if (!worldFxLayer) return;
        const { x, y } = hexToPixel(hex.col, hex.row);
        hoverFPNode = new Konva.Text({
            x: x - R, y: y - R,
            text: String(fp),
            fill: 'white', stroke: 'black', strokeWidth: 2, fillAfterStrokeEnabled: true,
            fontSize: 20, fontStyle: 'bold',
            listening: false,
        });
        worldFxLayer.add(hoverFPNode);
        worldFxLayer.batchDraw();
    },

    removeHoverFP() {
        if (hoverFPNode) { hoverFPNode.destroy(); hoverFPNode = null; }
        worldFxLayer?.batchDraw();
    },

    // Счётчик Axis VP под Allied-счётчиком.
    drawAxisVPText(text) {
        uiLayer?.findOne('.axisVpCounter')?.destroy();
        const stage = uiLayer.getStage();
        const t = new Konva.Text({
            x: stage.width() / 2 - 110, y: 2,   // сразу справа от Allied, всё ещё левее центра
            width: 100,
            text, fill: 'white', fontSize: 12, fontStyle: 'bold',
            align: 'center',
            name: 'axisVpCounter',
            listening: false,
        });
        uiLayer.add(t);
        uiLayer.batchDraw();
    },

    // Счётчик контроля hill-гексов под кубиками.
    drawHillControlText(text) {
        uiLayer?.findOne('.hillCounter')?.destroy();
        const stage = uiLayer.getStage();
        const t = new Konva.Text({
            x: stage.width() / 2 + 50, y: 2,    // центр блока на center+170, симметрично Allied (center-170); сдвинут влево т.к. width вырос
            width: 240,                          // хватит на "Hill Control : AXIS [N] / ALLY [N]" в одну строку
            text, fill: 'white', fontSize: 12, fontStyle: 'bold',
            align: 'center',
            name: 'hillCounter',
            listening: false,
        });
        uiLayer.add(t);
        uiLayer.batchDraw();
    },

    // Текст номера turn'а под крутилкой (центровка под её центром).
    drawTurnText(text) {
        uiLayer?.findOne('.turnText')?.destroy();
        const stage = uiLayer.getStage();
        const t = new Konva.Text({
            x: stage.width() - 162 + 10,   // ширина 80, центр над крутилкой +10
            y: 2,                           // над крутилкой (верх крутилки y=20)
            width: 80,
            text, fill: 'white', fontSize: 14, fontStyle: 'bold',
            align: 'center',
            name: 'turnText',
            listening: false,
        });
        uiLayer.add(t);
        uiLayer.batchDraw();
    },

    // Подсветка легальной setup-зоны (зелёные hex'ы на worldFxLayer).
    // Передача пустого массива очищает подсветку.
    drawSetupBounds(hexes) {
        for (const n of setupBoundsNodes) n.destroy();
        setupBoundsNodes.length = 0;
        for (const hex of hexes) {
            const { x, y } = hexToPixel(hex.col, hex.row);
            const node = new Konva.RegularPolygon({
                x, y, sides: 6, radius: R, rotation: 30,
                fill: 'rgba(0,200,0,0.18)', listening: false,
            });
            worldFxLayer.add(node);
            setupBoundsNodes.push(node);
        }
        worldFxLayer.batchDraw();
    },

    // Обновить visibility selectRect'ов в панели по списку выделенных.
    updateCCPanelSelect(selectedIds) {
        const panel = uiLayer?.findOne('.ccPanel');
        if (!panel) return;
        const set = new Set(selectedIds);
        panel.find('Rect').forEach(r => {
            const name = r.name() || '';
            if (!name.startsWith('ccPanelSelect-')) return;
            const uid = name.slice('ccPanelSelect-'.length);
            r.visible(set.has(uid));
        });
        uiLayer.batchDraw();
    },

    drawHitPoints(points) {
        points.forEach(p => {
            const circle = new Konva.Circle({
                x: p.x, y: p.y,
                radius: 3,
                fill: 'lime',
                listening: false,
            });
            worldFxLayer.add(circle);
            losLines.push(circle);   // точка блока LoS стирается вместе с LoS-линиями (clearLOS / clearAll)
        });
        worldFxLayer.batchDraw();
    },

    drawButton({ x, y, label, text }) {
        RendererUI.removeButton(label);
        const W = /^End(Attacker|Defender)/.test(label) ? 140 : 120;   // кнопки End… подфаз Rally шире, на них длинные подписи
        const group = new Konva.Group({ x, y, name: `btn-${label}` });
        group.setAttr('buttonLabel', label);                           // идентификатор для interpreter
        const rect  = new Konva.Rect({
            width: W, height: 36, fill: '#333', cornerRadius: 4,
            stroke: 'white', strokeWidth: 1,
        });
        let displayText;
        if (text !== undefined && text !== null)      displayText = text;                 // text передан вызывающим — показываем его
        else if (BUTTON_TEXT[label] !== undefined)    displayText = BUTTON_TEXT[label];   // есть запись в таблице — показываем её
        else                                          displayText = label;                // ничего нет — показываем сам label (имя кнопки)
        const txt = new Konva.Text({
            text: displayText,
            fill: '#fff',
            width: W, height: 36, align: 'center', verticalAlign: 'middle',
        });
        group.add(rect, txt);

        group.on('mousedown', () => RendererUI.pressButton(label));

        uiLayer.add(group);
        uiLayer.batchDraw();
    },

    // Анимация нажатия кнопки (мышь и пробел): вдавить на 4% со сдвигом вниз и отпустить.
    pressButton(label) {
        const group = uiLayer.findOne(`.btn-${label}`);
        if (!group) return;
        group.to({
            scaleX: 0.96, scaleY: 0.96, offsetY: 2, duration: 0.06,
            onFinish: () => {
                if (group.getLayer()) group.to({ scaleX: 1, scaleY: 1, offsetY: 0, duration: 0.1 });
            },
        });
    },

    removeButton(label) {
        const btn = uiLayer.findOne(`.btn-${label}`);
        if (btn) { btn.destroy(); uiLayer.batchDraw(); }
    },

    async drawImage(name, { src, x, y, opacity = 1, listening = false, scale = 1, stroke = null, strokeWidth = 0, overlayPolygon = null }) {
        RendererUI.removeImage(name);
        const img = await new Promise((res, rej) => {
            const i = new Image();
            i.onload = () => res(i);
            i.onerror = rej;
            i.src = src;
        });
        // pivot в центре — чтобы rotation крутил вокруг центра, а не угла
        const node = new Konva.Image({
            image: img,
            x: x + img.width / 2,
            y: y + img.height / 2,
            offsetX: img.width / 2,
            offsetY: img.height / 2,
            scaleX: scale, scaleY: scale,
            opacity, listening,
            stroke, strokeWidth,
            name: `img-${name}`,
        });
        uiLayer.add(node);
        // Значки стороны всегда лежат поверх крутилки, в каком бы порядке ни загрузились картинки.
        if (name === 'sideAllied' || name === 'sideAxis') {
            node.moveToTop();
        }
        if (name === 'turnphase') {
            const allied = uiLayer.findOne('.img-sideAllied');
            const axis   = uiLayer.findOne('.img-sideAxis');
            if (allied) allied.moveToTop();
            if (axis)   axis.moveToTop();
        }
        if (name === 'turnphase') {
            console.log(`[turnphase] center = (${node.x()}, ${node.y()}), img ${img.width}x${img.height}`);
        }
        // Опциональный многоугольник поверх картинки — например кантик вокруг круглой гифки.
        // overlayPolygon: { sides, radius, rotation?, stroke, strokeWidth }
        if (overlayPolygon) {
            const poly = new Konva.RegularPolygon({
                x: node.x(), y: node.y(),
                sides: overlayPolygon.sides,
                radius: overlayPolygon.radius,
                rotation: overlayPolygon.rotation ?? 0,
                stroke: overlayPolygon.stroke, strokeWidth: overlayPolygon.strokeWidth,
                listening: false,
                name: `img-${name}-overlay`,
            });
            uiLayer.add(poly);
        }
        uiLayer.batchDraw();
    },

    removeImage(name) {
        const node    = uiLayer.findOne(`.img-${name}`);
        const overlay = uiLayer.findOne(`.img-${name}-overlay`);
        if (node)    node.destroy();
        if (overlay) overlay.destroy();
        uiLayer.batchDraw();
    },

    rotateImage(name, delta) {
        const node    = uiLayer.findOne(`.img-${name}`);
        const overlay = uiLayer.findOne(`.img-${name}-overlay`);
        if (!node) return;
        node.to({ rotation: node.rotation() + delta, duration: 0.4 });
        if (overlay) overlay.to({ rotation: overlay.rotation() + delta, duration: 0.4 });
    },

    // Показывает соответствующий значок стороны (axis или allied) поверх крутилки.
    changeBadge(isAxis) {
        const allied = uiLayer?.findOne('.img-sideAllied');
        const axis   = uiLayer?.findOne('.img-sideAxis');
        allied?.visible(!isAxis);
        axis?.visible(isAxis);
        uiLayer?.batchDraw();
    },

    // Делает кнопку полупрозрачной и неактивной (без удаления из UIState.buttons).
    fadeButton(label) {
        const btn = uiLayer?.findOne(`.btn-${label}`);
        if (!btn) return;
        // Серый тон + снятие кантика — «мёртвая» кнопка.
        const rect = btn.findOne('Rect');
        const text = btn.findOne('Text');
        if (rect) { rect.fill('#555'); rect.stroke(null); rect.strokeWidth(0); }
        if (text) text.fill('#888');
        btn.opacity(0.6);
        btn.listening(false);
        uiLayer.batchDraw();
    },
};
