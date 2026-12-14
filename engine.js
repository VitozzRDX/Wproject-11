import { State } from './state.js';
import { Rules } from './rules.js';
import { PhaseManager } from './phase_manager.js';
import { pixelToHex, hexToPixel, hexLabel, hexDistance, isSameHex, isAdjacent, calcNearestHexes, bfsHexes, dijkstraHexes, reconstructPath, COL_COUNT, ROW_COUNT } from './hexUtils.js';
import { terrainAt } from './cards.js';
import { UIState } from './uiState.js';
import { spawn_unit, TEMPLATES, UNIT_IMAGE_SIZE } from './unitloading.js';
import { getLastHit } from './terrainLOS.js';
import { flipReplaceUnit, raiseToTop, shakeNode } from './renderer.js';
import { getCCConfirmButtonPos } from './rendererUI.js';
import { recalculateHex, recalculateHexInstant } from './positioning.js';
import { save, load, hasSave } from './saveLoad.js';
import { initSetupSide, applyDiceRoll, placeFromPool, returnToPool, instantUnitMoveFromHexToHex, refreshSetupPanel } from './setupPhase.js';
import { gameLog } from './gameLog.js';
import { buildDebugSetupSnapshot } from './debugSetup.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

const handlers = {
    // SELECT_UNIT: (ctx) => {
    //     console.log('SELECTED UNIT',ctx.unitId);
    //     // Отменяем селекшн предыдущего юнита перед выбором нового
    //     if (State.selected !== null) {
    //         State.setUnit(State.selected, 'selected', false);
    //     }
    //     State.selected = ctx.unitId;
    //     State.setUnit(ctx.unitId, 'selected', true);
    //     _addToMovementGroup(ctx.unitId);
    //     _addToFireGroup(ctx.unitId);
    // },
    addToMovingGroup: (ctx) => {
        _addToMovementGroup(ctx.unitId);
    },
    addToFireGroup: (ctx) => {
        _addToFireGroup(ctx.unitId);
    },

    // Hover по hex'у в огневой фазе — пересчитать и показать FP всей FG по этой цели.
    HoverFireTarget: (ctx) => {
        const hex   = ctx.hex;
        const phase = PhaseManager.getPhase();
        const firePhases = ['prepFire', 'advancingFire', 'defensiveFire', 'movement'];
        if (!firePhases.includes(phase) || !State.fireGroup.length) {
            UIState.clearHoverFP();
            return;
        }
        let targets = [];
        if (phase === 'movement')                                   targets = _movedTargetsInHex(hex);
        else if (phase === 'prepFire' || phase === 'advancingFire') targets = _defenderInfantryInHex(hex);
        else if (phase === 'defensiveFire')                         targets = _attackerInfantryInHex(hex);
        if (!targets.length) { UIState.clearHoverFP(); return; }
        const units = State.fireGroup.map(id => State.units[id]);
        const fp = units.reduce((s, u) => s + Rules.calcFirepower(u, hex), 0);
        UIState.setHoverFP(hex, fp);
    },

    // Dbl-клик по инфантри в MPh — добавляем всех инфантри своей стороны этого гекса в MG.
    // Оружие не трогаем — оно переедет вместе с possessor'ом.
    dblClickAddingToMovingGroup: (unit) => {
        if (unit.side !== 'attacker') return;   // MPh — только attacker
        for (const u of _ownUnitsInHex(unit.hex, 'attacker', ['infantry'])) {
            _addToMovementGroup(u.id);
        }
    },

    // Dbl-клик в фазу огня — добавляем всех юнитов своей стороны (инфантри + оружие) в FG.
    dblClickAddingToFireGroup: (unit) => {
        const phase = PhaseManager.getPhase();
        const firingSide = (phase === 'prepFire' || phase === 'advancingFire') ? 'attacker' : 'defender';
        if (unit.side !== firingSide) return;
        for (const u of _ownUnitsInHex(unit.hex, firingSide, ['infantry', 'carried'])) {
            _addToFireGroup(u.id);
        }
    },

    Save: () => save(),
    Load: async () => { await load(); },
    // Отладка: расстановка на конец сетапа. Снимок временно подкладывается
    // под ключ сейва, грузится обычным load(), затем прежний сейв возвращается.
    DebugSetup: async () => {
        const KEY = 'wproject11.save';
        const previousSave = localStorage.getItem(KEY);
        localStorage.setItem(KEY, JSON.stringify(buildDebugSetupSnapshot()));
        await load();
        if (previousSave !== null) {
            localStorage.setItem(KEY, previousSave);
        } else {
            localStorage.removeItem(KEY);
        }
    },

    RollDice: () => {
        // MVP: простой d6.
        const roll = Math.floor(Math.random() * 6) + 1;
        console.log(`[Setup] ${State.setupSide} dice=${roll}`);
        applyDiceRoll(roll);
    },

    // Setup: клик по own-юниту (в пуле или на карте) — одиночный выбор.
    SetupToggleSelect: (ctx) => {
        const newId = ctx.unitId;
        if (State.setupSelectedUnits.includes(newId)) return;   // тот же — ничего
        _clearSetupSelection();
        State.setupSelectedUnits = [newId];
        State.setUnit(newId, 'selectedForSetup', true);
        refreshSetupBoundsHighlight();
    },

    // Setup: dblclick в пуле — выбрать до 3 юнитов того же templateId. На карте не работает.
    // Оружие (carried) пропускаем — оно по одному, батч не нужен.
    dblClickSetupSelect: (unit) => {
        if (!unit.inSetupPool) return;
        if (unit.category === 'carried') return;
        const tpl = unit.templateId;
        const picks = State.idsInSetupPool
            .filter(id => State.units[id].templateId === tpl)
            .slice(0, 3);
        _clearSetupSelection();
        State.setupSelectedUnits = picks;
        for (const id of picks) State.setUnit(id, 'selectedForSetup', true);
        refreshSetupBoundsHighlight();
        console.log(`[Setup] dbl-select ${picks.length} × ${tpl}`);
    },

    // Setup: клик по гексу при выбранных юнитах. Пул → поставить всех; карта (1 юнит) → перенести.
    // Проверяем занят ли гекс противником и влезет ли по правилам стакинга (макс 3 отряда).
    SetupPlaceOrMoveOnHex: (ctx) => {
        const hex = pixelToHex(ctx.pos.x, ctx.pos.y);
        const uids = State.setupSelectedUnits;
        if (!_canPlaceAtHex(uids, hex)) return;   // отказ — выделение сохраняется
        for (const uid of uids) {
            const u = State.units[uid];
            if (u.inSetupPool) placeFromPool(uid, hex);
            else               instantUnitMoveFromHexToHex(uid, hex);
        }
        console.log(`[Setup] placed/moved ${uids.length} unit(s) → (${hex.col},${hex.row})`);
        _clearSetupSelection();
    },

    // Setup: прикрепить выбранное оружие к инфантри (работает только для одного выбранного).
    SetupAttachWeapon: (ctx) => {
        if (State.setupSelectedUnits.length !== 1) return;
        const weaponId = State.setupSelectedUnits[0];
        const infantryId = ctx.unitId;
        const weapon = State.units[weaponId];
        const infantry = State.units[infantryId];
        weapon.possessorId = infantryId;
        _clearSetupSelection();
        if (weapon.inSetupPool) {
            placeFromPool(weaponId, infantry.hex);
        } else if (!isSameHex(weapon.hex, infantry.hex)) {
            instantUnitMoveFromHexToHex(weaponId, infantry.hex);
        }
        console.log(`[Setup] attached ${weaponId} to ${infantryId}`);
    },

    // Setup: клик по фону панели + выбранный юнит на карте → вернуть в пул.
    // Dblclick в карту не работает, поэтому выбор на карте всегда 1 юнит.
    SetupReturnToPool: () => {
        const uid = State.setupSelectedUnits[0];
        _clearSetupSelection();
        returnToPool(uid);
        console.log(`[Setup] returned ${uid} to pool`);
    },

    EndSetupSide: () => {
        const first = State.currentScenario.setup.whoSetsUpFirst;
        const current = State.setupSide;
        UIState.removeButton('EndSetupSide');
        if (State.setupSelectedUnits.length > 0) _clearSetupSelection();
        if (current === first) {
            // Текущая сторона — та, что ходила первой. Переключаемся на вторую.
            const nextSide = first === 'defender' ? 'attacker' : 'defender';
            initSetupSide(nextSide);
        } else {
            // Отработали обе стороны — выходим в rally.
            State.setupSide = null;
            State.idsInSetupPool = [];
            UIState.hideSetupPanel();
            UIState.addButton('NextPhase', { x: 10, y: 10, label: 'NextPhase', text: 'NEXT PHASE' });
            UIState.setTurnText(`TURN 1 / ${Math.ceil(State.currentScenario.gameLength / 2)}`);
            PhaseManager.setPhase('rally');
            console.log('[Setup] done → rally');
        }
    },

    MOVE: (ctx) => {

        const targetHex = pixelToHex(ctx.pos.x, ctx.pos.y);

            // Ждём выбор UseWoods/UseRoad — любой клик по карте игнорируем до нажатия кнопки.
    if (State.pendingMove) return;
        // Woods-Road — отложить мув, спросить игрока
        if (Rules._hasWoodsRoad(targetHex) && !State.pendingMove) {
            State.pendingMove = { targetHex };
            UIState.addButton('UseWoods', { x: 10, y: 180, label: 'UseWoods' });
            UIState.addButton('UseRoad',  { x: 10, y: 220, label: 'UseRoad' });
            return;
        }

        _executeMove(targetHex, null);
    },
    UseWoods: () => {
        if (!State.pendingMove) return;
        _executeMove(State.pendingMove.targetHex, 'forest');
    },
    UseRoad: () => {
        if (!State.pendingMove) return;
        _executeMove(State.pendingMove.targetHex, 'dirtRoad');
    },
    DESELECT_ALL: () => {
        // RtPh: ESC снимает выбор раутящегося юнита.
        if (PhaseManager.getPhase() === 'rout' && State.routingUnit !== null) {
            _deselectRouter();
            return;
        }
        // если ждём выбор Woods-Road — отменяем, но MG не сбрасываем
        if (State.pendingMove) {
            gameLog('ESC — Woods/Road choice cancelled');
            State.pendingMove = null;
            UIState.removeButton('UseWoods');
            UIState.removeButton('UseRoad');
            return;
        }
        // Активная панель целей — Esc в первую очередь гасит её.
        if (State.lastGroupInteracted === 'targets') {
            gameLog('ESC — target panel closed');
            State.lastGroupInteracted = null;
            UIState.hideTargetPanel();
            return;
        }
        // Rally, DM-removal: ESC — игрок закончил выбор; невыбранные потеряют DM на NextPhase.
        if (State.rallySubPhase === 'dmRemoval' && Object.values(State.units).some(u => u.dmRemovalHighlight)) {
            gameLog('ESC — DM choice finished, the rest lose DM at NextPhase');
            _finishSubRallyPhaseDMChoice();
            return;
        }
        // Rally, Recovery: ESC — игрок закончил Recovery своей стороны (то же, что кнопка End).
        if (State.rallySubPhase === 'recovery' && Object.values(State.units).some(w => w.category === 'carried' && w.recoveryHighlight)) {
            gameLog(`ESC — ${State.rallySide} Recovery ended`);
            if (State.rallySide === 'attacker') handlers.EndAttackerRecovery();
            else                                 handlers.EndDefenderRecovery();
            return;
        }
        // Rally, Repair: ESC — игрок закончил Repair своей стороны (то же, что кнопка End).
        if (State.rallySubPhase === 'repair' && Object.values(State.units).some(w => w.category === 'carried' && w.recoveryHighlight)) {
            gameLog(`ESC — ${State.rallySide} Repair ended`);
            if (State.rallySide === 'attacker') handlers.EndAttackerRepair();
            else                                 handlers.EndDefenderRepair();
            return;
        }
        // Rally, Transfer: ESC — игрок закончил Transfer своей стороны (то же, что нажать её кнопку End).
        if (State.rallySubPhase === 'transfer') {
            // Какая кнопка End сейчас относится к ходящей стороне.
            let endButtonName;
            if (State.rallySide === 'attacker') endButtonName = 'EndAttackerTransfer';
            else                                 endButtonName = 'EndDefenderTransfer';

            // Кнопка есть в интерфейсе — значит Transfer этой стороны уже начался и ещё не закончен.
            // Если кнопки нет, значит идёт пауза перед началом подфазы, и ESC ничего не делает.
            const endButtonIsActive = UIState.buttons[endButtonName] !== undefined;

            if (endButtonIsActive) {
                gameLog(`ESC — ${State.rallySide} Transfer ended`);
                if (State.rallySide === 'attacker') handlers.EndAttackerTransfer();
                else                                 handlers.EndDefenderTransfer();
                return;
            }
        }
        // Rally, Self-Rally: ESC — игрок закончил Self-Rally своей стороны (то же, что кнопка End).
        if (State.rallySubPhase === 'selfRally' && Object.values(State.units).some(u => u.category === 'infantry' && u.selfRallyHighlight)) {
            gameLog(`ESC — ${State.rallySide} Self-Rally ended`);
            if (State.rallySide === 'attacker') handlers.EndAttackerSelfRally();
            else                                 handlers.EndDefenderSelfRally();
            return;
        }
        // Rally, Unit-Rally: ESC — игрок закончил Unit-Rally своей стороны (то же, что нажать её кнопку End).
        if (State.rallySubPhase === 'unitRally') {
            // Какая кнопка End сейчас относится к ходящей стороне.
            let endButtonName;
            if (State.rallySide === 'attacker') endButtonName = 'EndAttackerUnitRally';
            else                                 endButtonName = 'EndDefenderUnitRally';

            // Кнопка есть в интерфейсе — значит Unit-Rally этой стороны уже начался и ещё не закончен.
            // Если кнопки нет, значит идёт пауза перед началом подфазы, и ESC ничего не делает.
            const endButtonIsActive = UIState.buttons[endButtonName] !== undefined;

            if (endButtonIsActive) {
                gameLog(`ESC — ${State.rallySide} Unit-Rally ended`);
                if (State.rallySide === 'attacker') handlers.EndAttackerUnitRally();
                else                                 handlers.EndDefenderUnitRally();
                return;
            }
        }
        // CCPh: Esc сбрасывает текущую не-подтверждённую VS-строку (пулы активной declaring стороны)
        // + снимает ccSelected со всех текущих выбранных. Confirm-нутые VS-строки не трогаем.
        if (PhaseManager.getPhase() === 'closeCombat' && State.ccSelectedIds.length > 0) {
            gameLog('ESC — CC selection cleared');
            for (const uid of State.ccSelectedIds) {
                State.setUnit(uid, 'ccSelected', false);
            }
            State.ccSelectedIds = [];
            if (State.ccDefenderDeclaring) {
                State.ccDefenderAttackers = [];
                State.ccDefenderDefenders = [];
            } else {
                State.ccAttackerAttackers = [];
                State.ccAttackerDefenders = [];
            }
            UIState.setCCPanelSelect([]);
            _refreshCCConfirmButton();   // Confirm должен снова стать неактивным
            _refreshCCPanels();          // текущая VS-строка исчезнет, main-панель получит юнитов обратно
            return;
        }
        if (State.fireGroup.length > 0) {
            gameLog('ESC — Fire Group cleared');
            for (const unitId of State.fireGroup) {
                State.setUnit(unitId, 'inFireGroup', false);
            }
            State.fireGroup = [];
            State.fireGroupHexesArray = [];
            _refreshGroupPanel();   // FG очищена — панель покажет MG (если есть) или скроется
            return;
        }
        if (State.movementGroup.length > 0) {
            gameLog('ESC — Move Group cleared');
            // отмена деклараций AM/DT для юнитов которые ещё не двинулись
            for (const id of State.movementGroup) {
                const u = State.units[id];
                if (u.hasStartedMoving) continue;
                if (u.assaultMovement) {
                    State.setUnit(id, 'assaultMovement', false);
                }
                if (u.doubleTime) {
                    State.setUnit(id, 'mf', u.mf - 2);
                    State.setUnit(id, 'doubleTime', false);
                    State.setUnit(id, 'exhausted', false);
                }
            }

            // копируем текущую MG в original_group ДО очистки, но только если текущая MG
            // не является подмножеством прежней original_group — иначе потеряем контекст
            // большой стопки для будущих split-ходов.
            if (State.original_group.length === 0
                || !State.movementGroup.every(id => State.original_group.includes(id))) {
                State.original_group = [...State.movementGroup];
            }
            for (const unitId of State.movementGroup) {
                _setInMovementGroup(unitId, false);
            }
            State.movementGroup = [];
            State.movementStackHex = null;
            UIState.removeButton('DoubleTime');
            UIState.removeButton('AssaultMovement');
            UIState.removeButton('PlaceSmoke');
            UIState.removeButton('Drop');
            UIState.removeButton('Recover');
            _refreshGroupPanel();   // MG очищена — панель скроется (или покажет FG, если успела появиться)
            return;
        }
        // APh: сбросить выбранного для advance.
        if (State.advanceSelected) {
            gameLog('ESC — advance selection cleared');
            State.setUnit(State.advanceSelected, 'selectedForAdvance', false);
            State.advanceSelected = null;
            return;
        }
        // Setup: сбросить выбранных (из пула или с карты).
        if (State.setupSelectedUnits.length > 0) {
            _clearSetupSelection();
            return;
        }
    },
    
    Fire: async (ctx) => _handleFire(ctx),

    SelectRouter: (ctx) => {
        const uid = ctx.unitId;

        // Снять жёлтую рамку с прежнего router'а (если это не тот же юнит).
        if (State.routingUnit && State.routingUnit !== uid) {
            State.setUnit(State.routingUnit, 'inRouting', false);
        }
        State.routingUnit = uid;
        _refreshRoutChoose();   // юнит выполняет раут — планка и линии убираются
        State.setUnit(uid, 'inRouting', true);
        const u = State.units[uid];

        // Уже считали для этого юнита в этом RtPh — просто перерисовать по кэшу.
        if (u.routComputed) {
            UIState.addButton('EndRout',  { x: 20, y: 100, label: 'EndRout' });
            _redrawRoutOverlay(u);
            return;
        }

        // Первый выбор — считаем всё с нуля.
        State.setUnit(uid, 'mf', 6);
        if (u.canRoutVoluntarily) gameLog(`Rout: ${uid} routs voluntarily (broken, under DM)`);   // лог добровольного раута

        // Раут: юнит бросает каждое оружие тяжелее своей грузоподъёмности, остальное уносит с собой.
        _dropOverweightWeaponsForRout(u);

        // 1. KEU-список (merge со стартовым — при первом клике не должен прирасти).
        const keuIDs = _updateKEUList(u, u.keuIDsList);
        State.setUnit(uid, 'keuIDsList', keuIDs);
        const keuUnits = _keuUnitsOf(keuIDs);

        // 2. Карта MF-цен от юнита до каждого достижимого легального хекса в бюджете 6.
        const hexToHexesCostsMap = Rules.calc_hex_to_every_hex_dist_map(u.hex, keuUnits, 6);

        // 3. Nearest-by-MF shelter'ы (пустой массив если ни один не достижим).
        const { nearest: nearestShelters, further } = Rules.selectShelters(hexToHexesCostsMap, uid, State.units, u.hex, keuUnits);
        const shelters = [...nearestShelters, ...further];

        // Лог: откуда взялись укрытия — KEU, цены в MF и какой уровень.
        const shelterText = list => list
            .map(s => `${hexLabel(s.col, s.row)} (${hexToHexesCostsMap.get(`${s.col},${s.row}`)} MF, ${hexDistance(u.hex, s)} hex)`)
            .join(', ');
        const keuText = keuUnits.map(k => `#${k.id} at ${hexLabel(k.hex.col, k.hex.row)} (${hexDistance(u.hex, k.hex)} hex)`).join(', ');
        gameLog(`Rout: #${uid} (${hexLabel(u.hex.col, u.hex.row)}) KEU in LoS: ${keuText.length > 0 ? keuText : 'none'}`);
        if (nearestShelters.length === 0) {
            gameLog(`    no woods/building reachable within 6 MF (path may not shorten range to KEU) — free rout`);
        } else {
            const nearestCost = hexToHexesCostsMap.get(`${nearestShelters[0].col},${nearestShelters[0].row}`);
            gameLog(`    nearest shelters (cheapest, ${nearestCost} MF):`);
            // По строке на укрытие: можно ли проигнорировать и из-за какого врага.
            for (const s of nearestShelters) {
                const keu = Rules.findKeuNotFarther(s, u.hex, keuUnits);
                const verdict = keu !== undefined
                    ? `may be ignored — not farther from #${keu.id} than the start hex (${hexDistance(u.hex, keu.hex)} → ${hexDistance(s, keu.hex)} hex)`
                    : `cannot be ignored — farther from every KEU than the start hex`;
                gameLog(`    ${hexLabel(s.col, s.row)}: ${verdict}`);
            }
            if (further.length > 0) {
                gameLog(`    all nearest shelters may be ignored — added: ${shelterText(further)}`);
            } else {
                const someCannotBeIgnored = nearestShelters.some(s => Rules.findKeuNotFarther(s, u.hex, keuUnits) === undefined);
                const reason = someCannotBeIgnored ? 'at least one nearest shelter cannot be ignored' : 'no other shelter within 6 MF';
                gameLog(`    no next tier: ${reason}`);
            }
        }

        // Кэшируем на юните.
        State.setUnit(uid, 'hexToHexesCostsMap', hexToHexesCostsMap);
        State.setUnit(uid, 'shelterHexes',       shelters);
        _clearCorridor(u);
        State.setUnit(uid, 'routComputed',       true);

        console.log(`[RtPh] selected ${uid}, MF=6, KEU=[${keuIDs.join(',')}], shelters=${shelters.length}`);

        UIState.addButton('EndRout',  { x: 20, y: 100, label: 'EndRout' });    // единственный способ завершить рут
        _redrawRoutOverlay(State.units[uid]);
    },

    PickShelter: (ctx) => {
        const unit = State.units[State.routingUnit];
        if (!unit) return;

        const clickedHex = pixelToHex(ctx.pos.x, ctx.pos.y);
        if (!(unit.shelterHexes || []).some(s => isSameHex(s, clickedHex))) return;

        const keuUnits = _keuUnitsOf(unit.keuIDsList);
        _buildCorridor(unit, clickedHex, keuUnits, unit.mf, unit.hexToHexesCostsMap);

        console.log(`[RtPh] ${unit.id} chose shelter (${clickedHex.col},${clickedHex.row}), corridor=${unit.routPathHexes.size}`);
        _redrawRoutOverlay(unit);
    },

    // async — только чтобы дождаться sleep(300) в _handleInterdiction перед показом
    // результата interdiction'а (анимация мува = Konva tween 0.3с, чтобы не "рвать" юнит).
    RoutMove: async (ctx) => {
        const unit = State.units[State.routingUnit];
        if (unit.pinned) return;   // pinned не раутится, только EndRout

        const targetHex = pixelToHex(ctx.pos.x, ctx.pos.y);
        if (!isLegalRoutStep(unit, targetHex)) return;

        const isWoodsRoad = Rules._hasWoodsRoad(targetHex);
        if (unit.mf < Rules.checkCost(targetHex, unit.hex, isWoodsRoad ? 'forest' : null)) return;

        await _endSuspendedRouts(unit.id);   // шагнул другой юнит: отложенные закончили раут
        _applyRoutMove(unit, targetHex, isWoodsRoad);
        gameLog(`Rout: #${unit.id} → ${hexLabel(targetHex.col, targetHex.row)} (MF left ${unit.mf})`);
        _updateRoutKEU(unit);

        if (unit.usedLowCrawl) {
            gameLog(`    no Interdiction: Low Crawl`);
        } else if (!_isOpenGround(unit.hex)) {
            gameLog(`    no Interdiction: not Open Ground`);
        } else {
            if (await _handleInterdiction(unit)) return;
        }

        if (_checkReachedShelter(unit, targetHex)) return;
        if (unit.mf === 0) { await handlers.EndRout(); return; }   // все MF потрачены

        _recomputeCorridor(unit);
        _redrawRoutOverlay(unit);
    },

    EscortWithLeader: (ctx) => {
        const leaderId = ctx.unitId;
        const routerId = State.routingUnit;
        const leader = State.units[leaderId];
        const router = State.units[routerId];
        // Сопровождать может только Good Order лидер.
        if (leader.broken) {
            gameLog(`Escort: ${leaderId} is broken — cannot escort ${routerId}`);
            return;
        }
        // Лидер должен быть той же стороны, что и раутящийся юнит (в Melee в гексе могут быть враги).
        if (leader.side !== router.side) {
            gameLog(`Escort: ${leaderId} is an enemy leader — cannot escort ${routerId}`);
            return;
        }
        const current = State.units[leaderId].escortingRouter;
        if (current === routerId) {
            State.setUnit(leaderId, 'escortingRouter', null);
            console.log(`[RtPh] leader ${leaderId} escort cancelled`);
            gameLog(`Escort: ${leaderId} escort cancelled`);
        } else {
            State.setUnit(leaderId, 'escortingRouter', routerId);
            console.log(`[RtPh] leader ${leaderId} escorts ${routerId}`);
            gameLog(`Escort: ${leaderId} escorts ${routerId}`);
        }
    },

    ArmLowCrawl: () => {
        State.pendingLowCrawl = true;
        UIState.removeButton('LowCrawl');
        console.log('[LowCrawl] armed — click a destination hex (1 hex, all MF, no interdiction)');
    },

    // RtPh: отказ стороны от добровольного раута — снимаем canRoutVoluntarily у её юнитов.
    // Сторона — та, что сейчас на планке: attacker, пока у него есть кандидаты, иначе defender.
    SkipVoluntaryRout: () => {
        const voluntary = Object.values(State.units).filter(u => u.canRoutVoluntarily === true);
        const side = voluntary.some(u => u.side === 'attacker') ? 'attacker' : 'defender';
        for (const u of voluntary) {
            if (u.side !== side) continue;
            State.setUnit(u.id, 'canRoutVoluntarily', false);
        }
        gameLog(`Rout: ${side} skips voluntary rout`);
        _refreshRoutChoose();   // планка перейдёт к следующей стороне (или скроется)
    },

    EndRout: async () => {
        const unit = State.units[State.routingUnit];
        if (!unit) return;

        // Eliminate: остался adjacent к unbroken enemy.
        const adjacentEnemy = _adjacentUnbrokenEnemy(unit);
        if (adjacentEnemy) {
            console.log(`[RtPh] ${unit.id} eliminated: ends adjacent to unbroken ${adjacentEnemy.id}`);
            await _killUnit(unit.id, { cause: 'rout', hex: unit.hex });
            _finalizeRoutState();
            return;
        }
        // Eliminate: обязан был раутиться, но не двинулся ни разу.
        if (unit.mustRout) {
            console.log(`[RtPh] ${unit.id} eliminated: failed to rout (never moved)`);
            await _killUnit(unit.id, { cause: 'rout', hex: unit.hex });
            _finalizeRoutState();
            return;
        }
        console.log(`[RtPh] ${unit.id} rout ended (safe)`);
        _finalizeRout(unit);
    },

    SelectCCHex: (ctx) => {
        const hex = pixelToHex(ctx.pos.x, ctx.pos.y);
        if (!State.ccHexes.some(h => isSameHex(h, hex))) return;
        // Уже Melee-hex (разрешён в этой CCPh) → повторный клик игнорируем.
        const alreadyMelee = Object.values(State.units).some(u =>
            u.category === 'infantry' && isSameHex(u.hex, hex) && u.inMelee
        );
        if (alreadyMelee) return;
        State.currentCCHex = hex;
        State.ccSelectedIds = [];
        State.ccAttackerAttackers = [];
        State.ccAttackerDefenders = [];
        State.ccAttackerList = [];
        State.ccDefenderAttackers = [];
        State.ccDefenderDefenders = [];
        State.ccDefenderList = [];
        State.ccDefenderDeclaring = false;
        const units = Object.values(State.units).filter(u =>
            u.category === 'infantry' && isSameHex(u.hex, hex)
        );
        // Запомнить всех участников hex'а и их before-снимок — панель результатов строится в _finalizeCCHex.
        State.ccHexParticipants = units.map(u => u.id);
        State.ccBeforeSnap = _snapshotTargetsBeforeFireEffect(State.ccHexParticipants);
        _refreshCCPanels();   // стартовая отрисовка: все юниты в main-панели, VS-строки пусты
        // UIState.addButton('Confirm', { x: 20, y: 100, label: 'Confirm' });
        // UIState.fadeButton('Confirm');   // активна только когда есть пара attacker+target в пулах
        State.ambushSide = null;
        State.ccAmbushRound = null;
        // Ambush eligible: woods/building hex, и никто из юнитов не в Melee (Melee = reinforcing, не ambush).
        const anyInMelee = Object.values(State.units).some(u =>
            u.category === 'infantry' && isSameHex(u.hex, hex) && u.inMelee
        );
        if (Rules.isAmbushEligibleHex(hex) && !anyInMelee) {
            State.ambushPending = true;
            UIState.addButton('RollAmbush', { x: 10, y: 66, label: 'RollAmbush', text: 'Roll Ambush' });
        }
        console.log(`[CCPh] selected hex (${hex.col},${hex.row}), units=${units.length}`);
        // Лог: гекс выбран, перечислены все пехотинцы в нём
        gameLog(`CC: hex ${hexLabel(hex.col, hex.row)} selected — ${units.map(u => `${u.id} (${u.side})`).join(', ')}`);
    },

    RollAmbush: () => {
        State.ambushPending = false;
        State.ambushSide = Rules.rollAmbush(State.currentCCHex, State.units);
        console.log(`[Ambush] result: ${State.ambushSide ?? 'none'}`);
        // Лог: результат броска Ambush
        if (State.ambushSide) gameLog(`CC: Ambush! ${State.ambushSide} declares first`);
        else                  gameLog('CC: Ambush failed');

        UIState.removeButton('RollAmbush');
        if (!State.ambushSide) {
            UIState.showActiveSidePlank({ slot: 0, badge: _currentDeclaringBadge() });
            return;   // нет успеха → обычный флоу
        }
        State.ccAmbushRound = 'round 1';
        State.ccDefenderDeclaring = (State.ambushSide === 'defender');
        State.ccSelectedIds = [];

        // Инфо-планка висит 3 секунды поверх всего (не блокируя сборку остального интерфейса).
        UIState.showAmbushInfoPlank({ badge: _currentDeclaringBadge() });
        setTimeout(() => UIState.hideAmbushInfoPlank(), 3000);

        // Сразу строим обычный интерфейс для раунда 1.
        UIState.showActiveSidePlank({ slot: 0, badge: _currentDeclaringBadge() });
        UIState.addButton('StartCC', {     x: 10,
    y: window.innerHeight - 96,   label: 'StartCC', text: 'Roll Close Combat !' });
    _correct_StartCC_text_button();   // списки ещё пустые → переключит на 'Skip Combat Roll'
        console.log(`[Ambush] ${State.ambushSide} declares first`);
    },

    CCToggleUnit: (ctx) => {
        const uid = ctx.unitId;
        if (State.ccSelectedIds.includes(uid)) return;   // уже был выбран
        const u = State.units[uid];
        switch (State.ccDefenderDeclaring) {
            case false:   // AttackerDeclaring
                if (u.side === 'attacker') State.ccAttackerAttackers.push(uid);
                else                       State.ccAttackerDefenders.push(uid);
                break;
            case true:    // DefenderDeclaring
                if (u.side === 'defender') State.ccDefenderAttackers.push(uid);
                else                       State.ccDefenderDefenders.push(uid);
                break;
        }
        State.ccSelectedIds.push(uid);
        State.setUnit(uid, 'ccSelected', true);
        UIState.setCCPanelSelect(_allCurrentSelected());
        _refreshCCConfirmButton();
        _refreshCCPanels();   // юнит ушёл из main-панели в in-progress VS
    },

    Confirm: () => {
        const confirmed = State.ccDefenderDeclaring
            ? _confirmAttackFromPools(State.ccDefenderAttackers, State.ccDefenderDefenders, State.ccDefenderList)
            : _confirmAttackFromPools(State.ccAttackerAttackers, State.ccAttackerDefenders, State.ccAttackerList);
        if (!confirmed) return;

        for (const uid of [...confirmed.attackers, ...confirmed.targets]) {
            State.setUnit(uid, 'ccSelected', false);
        }
        UIState.setCCPanelSelect([]);
        // Лог: заявлена CC-атака
        gameLog(`CC: ${State.ccDefenderDeclaring ? 'defender' : 'attacker'} declares [${confirmed.attackers}] → [${confirmed.targets}]`);
        console.log('[CCPh] atk:', State.ccAttackerList.map(a => `[${a.attackers}]→[${a.targets}]`).join(' | '),
                    '| def:', State.ccDefenderList.map(a => `[${a.attackers}]→[${a.targets}]`).join(' | '));
        _refreshCCConfirmButton();
        _refreshCCPanels();   // новая атака залочена → добавить её VS-строку, обновить main
        _correct_StartCC_text_button();   // в ambush-раунде кнопка StartCC уже на экране — обновить её подпись
        // Auto-swap в defender declare только в non-ambush.
        // Если в main-панели не осталось обеих сторон — attacker больше не может сформировать
        // новую пару (нужны и свои, и чужие в hex'е). Значит он распределил всех кого хотел.
        // sidesLeft.size === 0 — всех использовал; === 1 — остались только свои или только чужие.
        // Non-ambush: после первой Confirm показываем StartDefenderCC. Свап — строго по её клику.
        if (!State.ccAmbushRound && State.ccAttackerList.length >= 1) {
            UIState.addButton('StartDefenderCC', { x: 20, y: window.innerHeight - 96, label: 'StartDefenderCC' });
        }
    },

    StartDefenderCC: () => {
        _swapToDefenderDeclare();
        console.log('[CCPh] attacker chose to end declaring → defender declares');
    },

    ConfirmCCDefend: () => {
        const confirmed = _confirmAttackFromPools(
            State.ccDefenderAttackers, State.ccDefenderDefenders, State.ccDefenderList
        );
        if (!confirmed) return;
        for (const uid of [...confirmed.attackers, ...confirmed.targets]) {
            State.setUnit(uid, 'ccSelected', false);
        }
        UIState.setCCPanelSelect([]);
        // Лог: заявлена CC-атака
        gameLog(`CC: defender declares [${confirmed.attackers}] → [${confirmed.targets}]`);
        console.log('[CCPh] def confirm:',
            State.ccDefenderList.map(a => `[${a.attackers}]→[${a.targets}]`).join(' | '));
        _refreshCCConfirmButton();
        _refreshCCPanels();   // новая defender-атака залочена → добавить VS-строку, обновить main
        _correct_StartCC_text_button();   // non-ambush: StartCC на экране после swap — обновить подпись
    },

    StartCC: async () => {
        if (State.ccAmbushRound) await _resolveAmbushRound();
        else                     await _result_of_CC_in_hex();
    },

    EndAttackerRecovery: () => {
        // Attacker закончил → defender. Если defender'у нечего рекаверить — auto-skip через _enterRecoveryForCurrentSide.
        State.rallySide = 'defender';
        _hideRecoveryChoose();   // планка «choose Weapon to recover» и линии — до входа стороны defender
        _clearRecoveryState();
        UIState.fadeButton('EndAttackerRecovery');
        _enterRecoveryForCurrentSide();
    },

    EndDefenderRecovery: () => {
        // Обе стороны прошли Recovery → переход в Repair-подфазу, снова с attacker'а.
        _hideRecoveryChoose();   // планка «choose Weapon to recover» и линии
        _clearAllRecoveryHighlights();
        _clearRecoveryState();
        State.rallySubPhase = 'repair';
        State.rallySide = 'attacker';
        if (UIState.buttons['EndDefenderRecovery']) {   // кнопки были — подфаза завершена штатно (а не пропущена у обеих сторон)
            UIState.removeButton('EndAttackerRecovery');   // вместо двух погасших кнопок — планка «ended»
            UIState.removeButton('EndDefenderRecovery');
            UIState.showRallyPlank('recoveryEnded');
            _afterRallyDelay(_enterRepairForCurrentSide);   // планка «ended» держится, потом Repair
        } else {
            _enterRepairForCurrentSide();                   // пропущено у обеих — сразу в Repair
        }
    },

    EndAttackerRepair: () => {
        // Attacker закончил → defender. Если нечего ремонтировать — auto-skip через _enterRepairForCurrentSide.
        State.rallySide = 'defender';
        _hideRepairChoose();   // планка «choose Weapon to repair» и линии — до входа стороны defender
        _clearRepairState();
        _clearAllRecoveryHighlights();   // снять подсветку старых eligible-weapons attacker'а
        UIState.fadeButton('EndAttackerRepair');
        _enterRepairForCurrentSide();
    },

    EndDefenderRepair: () => {
        // Обе стороны прошли Repair → переход в Transfer-подфазу.
        _hideRepairChoose();   // планка «choose Weapon to repair» и линии
        _clearAllRecoveryHighlights();
        _clearRepairState();
        State.rallySubPhase = 'transfer';
        State.rallySide = 'attacker';
        if (UIState.buttons['EndDefenderRepair']) {   // кнопки были — подфаза завершена штатно (а не пропущена у обеих сторон)
            UIState.removeButton('EndAttackerRepair');   // вместо двух погасших кнопок — планка «ended»
            UIState.removeButton('EndDefenderRepair');
            UIState.showRallyPlank('repairEnded');
            _afterRallyDelay(startSubRallyTransfer);   // планка «ended» держится, потом Transfer
        } else {
            startSubRallyTransfer();                   // пропущено у обеих — сразу
        }
    },

    SelectRepairHex: (ctx) => {
        // Клик валиден только если в hex есть подсвеченное (eligible) broken оружие.
        const hex = pixelToHex(ctx.pos.x, ctx.pos.y);
        const hasEligible = Object.values(State.units).some(weapon =>
            weapon.category === 'carried' && weapon.recoveryHighlight && isSameHex(weapon.hex, hex)
        );
        if (!hasEligible) return;
        State.repairHex = hex;
        UIState.addButton('RepairAttempt', { x: 310, y: 150, label: 'RepairAttempt' });
        console.log(`[Repair] hex (${hex.col},${hex.row}) selected`);
    },

    RepairAttempt: async () => {
        // Ищем сломанные орудия в выбранном гексе — кандидаты на попытку ремонта.
        const brokenWeapons = Object.values(State.units).filter(weapon =>
            weapon.category === 'carried' && weapon.broken && isSameHex(weapon.hex, State.repairHex)
        );
        for (const weapon of brokenWeapons) {
            const possessor = State.units[weapon.possessorId];
            // Possessor своей стороны, Good Order, не израсходовал action, нация совпадает.
            if (possessor.side !== State.rallySide) continue;
            if (possessor.broken || possessor.pinned) continue;
            if (possessor.repairAttempted) continue;
            if (weapon.nation !== possessor.nation) continue;

            State.setUnit(possessor.id, 'repairAttempted', true);
            const { result, dr } = Rules.rollRepairAttempt(weapon);
            if (result === 'repaired') {
                State.setUnit(weapon.id, 'broken', false);
                console.log(`[Repair] ${possessor.id} repaired ${weapon.id} (dr=${dr})`);
                gameLog(`    Repair #${weapon.id} ${weapon.type}: dr ${dr} <= repair number ${weapon.repairNumber} → repaired by #${possessor.id}`);
            } else if (result === 'eliminated') {
                console.log(`[Repair] ${weapon.id} permanently eliminated (dr=6)`);
                gameLog(`    Repair #${weapon.id} ${weapon.type}: dr 6 → permanently eliminated`);
                await _killUnit(weapon.id, { cause: 'repair', hex: weapon.hex });
            } else {
                console.log(`[Repair] ${possessor.id} failed to repair ${weapon.id} (dr=${dr})`);
                gameLog(`    Repair #${weapon.id} ${weapon.type}: dr ${dr} > repair number ${weapon.repairNumber} → failed`);
            }
        }
        _clearRepairState();
        _refreshRepairHighlights();
        UIState.setRallyBottomPlankLines(_rallyRecoveryLinePoints());   // линии к оружию, которое осталось
        _autoEndRepairIfNoneLeft();
    },

    SelectRecoveryHex: (ctx) => {
        // Клик валиден только если в гексе есть хотя бы одно подсвеченное оружие.
        const hex = pixelToHex(ctx.pos.x, ctx.pos.y);
        const hasEligible = Object.values(State.units).some(w =>
            w.category === 'carried' && w.recoveryHighlight && isSameHex(w.hex, hex)
        );
        if (!hasEligible) return;
        State.recoveryHex = hex;
        UIState.addButton('RecoveryAttempt', { x: 310, y: 100, label: 'RecoveryAttempt' });
        console.log(`[Recovery] hex (${hex.col},${hex.row}) selected`);
    },

    RecoveryAttempt: () => {
        // Целевое оружие — первое unpossessed carried в выбранном гексе.
        const weapon = Object.values(State.units).find(w =>
            w.category === 'carried' && !w.possessorId && isSameHex(w.hex, State.recoveryHex)
        );
        if (!weapon) { _clearRecoveryState(); return; }

        // Перебор всех eligible пехотинцев в гексе. Каждый расходует свой RPh-action; первый успех останавливает.
        const candidates = Object.values(State.units).filter(u =>
            u.category === 'infantry' &&
            u.side === State.rallySide &&
            !u.broken && !u.pinned &&
            !u.recoveryAttempted &&
            isSameHex(u.hex, State.recoveryHex)
        );
        let recovered = false;
        for (const u of candidates) {
            State.setUnit(u.id, 'recoveryAttempted', true);
            const { success } = Rules.rollRecoverAttempt(u);
            if (success) {
                State.setUnit(weapon.id, 'possessorId', u.id);
                recalculateHex(weapon.hex);
                console.log(`[Recovery] ${u.id} recovered ${weapon.id}`);
                gameLog(`    #${u.id} ${u.type} recovered weapon #${weapon.id}`);
                recovered = true;
                break;
            }
        }
        if (!recovered) console.log(`[Recovery] all units failed in hex (${State.recoveryHex.col},${State.recoveryHex.row})`);
        if (!recovered) gameLog(`    nobody recovered weapon #${weapon.id} in hex ${State.recoveryHex.col}-${State.recoveryHex.row}`);
        _clearRecoveryState();
        _refreshRecoveryHighlights();
        UIState.setRallyBottomPlankLines(_rallyRecoveryLinePoints());   // линии к оружию, которое осталось
        _autoEndRecoveryIfNoneLeft();
    },

    EndAttackerTransfer: () => {
        // Attacker закончил Transfer → defender.
        State.rallySide = 'defender';
        _hideTransferChoose();   // планка «choose Weapon to transfer» и линии — до входа стороны defender
        State.transferHex = null;
        _clearTransferSelection();
        UIState.hideTransferPanel();
        UIState.fadeButton('EndAttackerTransfer');
        UIState.addButton('EndDefenderTransfer', { x: 160, y: 200, label: 'EndDefenderTransfer' });
        console.log('[RPh] defender transfer starts');
        gameLog('Rally: defender Transfer');
        _showTransferChoose();
    },

    EndDefenderTransfer: () => {
        // Обе стороны прошли Transfer → переход в Self-Rally подфазу.
        _hideTransferChoose();   // планка «choose Weapon to transfer» и линии
        State.transferHex = null;
        _clearTransferSelection();
        UIState.hideTransferPanel();
        State.rallySubPhase = 'selfRally';
        State.rallySide = 'attacker';
        UIState.removeButton('EndAttackerTransfer');   // вместо двух погасших кнопок — планка «ended»
        UIState.removeButton('EndDefenderTransfer');
        UIState.showRallyPlank('transferEnded');
        _afterRallyDelay(_enterSelfRallyForCurrentSide);   // планка держится, потом Self-Rally
    },

    EndAttackerSelfRally: () => {
        // Attacker закончил → defender. Если defender'у некого раллить — auto-skip.
        State.rallySide = 'defender';
        _hideSelfRallyChoose();   // планка «choose Unit to Self-Rally» и линии — до входа стороны defender
        _clearSelfRallyState();
        _clearAllSelfRallyHighlights();
        UIState.fadeButton('EndAttackerSelfRally');
        _enterSelfRallyForCurrentSide();
    },

    EndDefenderSelfRally: () => {
        // Обе стороны прошли Self-Rally → переход в Unit-Rally подфазу.
        _hideSelfRallyChoose();   // планка «choose Unit to Self-Rally» и линии
        _clearAllSelfRallyHighlights();
        _clearSelfRallyState();
        State.rallySubPhase = 'unitRally';
        State.rallySide = 'attacker';
        if (UIState.buttons['EndDefenderSelfRally']) {   // кнопки были — подфаза завершена штатно
            UIState.removeButton('EndAttackerSelfRally');   // вместо двух погасших кнопок — планка «ended»
            UIState.removeButton('EndDefenderSelfRally');
            UIState.showRallyPlank('selfRallyEnded');
            _afterRallyDelay(_enterUnitRallyForCurrentSide);   // планка «ended» держится, потом Unit-Rally
        } else {
            _enterUnitRallyForCurrentSide();                   // пропущено у обеих — сразу
        }
    },

    SelectSelfRallyUnit: (ctx) => {
        // Снимаем прежний выбор (если был), помечаем новый.
        if (State.selfRallyUnit) State.setUnit(State.selfRallyUnit, 'selfRallySelected', false);
        State.selfRallyUnit = ctx.unitId;
        State.setUnit(ctx.unitId, 'selfRallySelected', true);
        UIState.addButton('SelfRallyAttempt', { x: 310, y: 250, label: 'SelfRallyAttempt' });
    },

    EndAttackerUnitRally: () => {
        State.rallySide = 'defender';
        _hideUnitRallyChoose();   // планка «choose Unit to Unit-Rally» и линии — до входа стороны defender
        _clearUnitRallyState();
        _clearAllUnitRallyHighlights();
        UIState.fadeButton('EndAttackerUnitRally');
        _enterUnitRallyForCurrentSide();
    },

    EndDefenderUnitRally: () => {
        // Обе стороны прошли Unit-Rally → переход в DM-removal подфазу (step h правил).
        _hideUnitRallyChoose();   // планка «choose Unit to Unit-Rally» и линии
        _clearAllUnitRallyHighlights();
        _clearUnitRallyState();
        if (UIState.buttons['EndDefenderUnitRally']) {      // кнопки были — подфаза завершена штатно
            UIState.removeButton('EndAttackerUnitRally');   // вместо двух погасших кнопок — планка «ended»
            UIState.removeButton('EndDefenderUnitRally');
            UIState.showRallyPlank('unitRallyEnded');
            _afterRallyDelay(_enterDMRemoval);              // планка «ended» держится, потом DM-removal
        } else {
            _enterDMRemoval();                              // пропущено у обеих — сразу
        }
    },

    ToggleKeepDM: (ctx) => {
        // Клик по подсвеченному DM-юниту: снимаем подсветку и помечаем "оставить DM".
        State.setUnit(ctx.unitId, 'dmRemovalHighlight', false);
        State.setUnit(ctx.unitId, 'DMkept', true);
        UIState.setRallyBottomPlankLines(_dmKeepLinePoints());   // линия к выбранному юниту исчезает
        if (_dmKeepLinePoints().length === 0) _finishSubRallyPhaseDMChoice();   // выбран последний — линий нет
        console.log(`[RPh DM] ${ctx.unitId} opt-keep DM`);
        gameLog(`    #${ctx.unitId} ${State.units[ctx.unitId].type}: keeps DM`);
    },

    SelectUnitRallyUnit: (ctx) => {
        if (State.unitRallyUnit) State.setUnit(State.unitRallyUnit, 'unitRallySelected', false);
        State.unitRallyUnit = ctx.unitId;
        State.setUnit(ctx.unitId, 'unitRallySelected', true);
        UIState.addButton('UnitRallyAttempt', { x: 310, y: 300, label: 'UnitRallyAttempt' });
    },

    UnitRallyAttempt: async () => {
        const u = State.units[State.unitRallyUnit];
        // Good Order лидеры в том же hex (эквивалент single-hex FG для calcLeadershipDRM).
        const leadersInHex = Object.values(State.units).filter(l =>
            l.id !== u.id &&   // раллимый юнит (в т.ч. сломанный лидер) сам не руководит
            l.type === 'leader' && l.side === u.side &&
            !l.broken && !l.pinned && isSameHex(l.hex, u.hex)
        );
        const leaderDRM = Rules.calcLeadershipDRM(leadersInHex);
        const { pass, originalTwelve } = Rules.rollRallyAttempt(u, { leaderDRM, kind: 'UnitRally' });
        State.setUnit(u.id, 'unitRallyAttempted', true);

        if (pass) {
            State.setUnit(u.id, 'broken', false);
            _refreshMovementBudget(u);   // остаток MF после раута не переносится в MPh
            if (u.desperationMorale) gameLog(`    #${u.id} ${u.type}: DM removed`);
            if (u.desperationMorale) State.setUnit(u.id, 'desperationMorale', false);
        } else if (originalTwelve) {
            console.log(`[UnitRally] ${u.id} original 12 → CR`);
            gameLog(`    #${u.id} ${u.type}: original 12 → Casualty Reduction`);
            if (u.halfSquad) _replace_unit(u.id, u.halfSquad, u.id);
            else             await _killUnit(u.id, { cause: 'rally-cr', hex: u.hex });
        }
        _clearUnitRallyState();
        _refreshUnitRallyHighlights();
        const points = _rallyUnitRallyLinePoints();   // после попытки набор юнитов мог сократиться
        if (points.length === 0) _hideUnitRallyChoose();   // раллить некого — планки нет, остаётся кнопка End
        else                     UIState.setRallyBottomPlankLines(points);
    },

    SelfRallyAttempt: async () => {
        const u = State.units[State.selfRallyUnit];
        const { pass, originalTwelve } = Rules.rollRallyAttempt(u, { selfPenalty: 1, kind: 'SelfRally' });
        State.setUnit(u.id, 'selfRallyAttempted', true);
        // Если это attacker's extra MMC (не selfRally) — пометить use бонусного слота.
        if (!u.selfRally && State.rallySide === 'attacker') State.attackerExtraMMCUsed = true;

        if (pass) {
            State.setUnit(u.id, 'broken', false);
            _refreshMovementBudget(u);   // остаток MF после раута не переносится в MPh
            if (u.desperationMorale) gameLog(`    #${u.id} ${u.type}: DM removed`);
            if (u.desperationMorale) State.setUnit(u.id, 'desperationMorale', false);
        } else if (originalTwelve) {
            // Casualty Reduction: squad → HS, HS/leader → eliminated.
            console.log(`[SelfRally] ${u.id} original 12 → CR`);
            gameLog(`    #${u.id} ${u.type}: original 12 → Casualty Reduction`);
            if (u.halfSquad) _replace_unit(u.id, u.halfSquad, u.id);
            else             await _killUnit(u.id, { cause: 'rally-cr', hex: u.hex });
        }
        _clearSelfRallyState();
        _refreshSelfRallyHighlights();
        UIState.setRallyBottomPlankLines(_rallySelfRallyLinePoints());   // линии к юнитам, которые остались
        _autoEndSelfRallyIfNoneLeft();
    },

    SelectTransferHex: (ctx) => {
        const hex = pixelToHex(ctx.pos.x, ctx.pos.y);
        const unitsInClickedHex = Object.values(State.units).filter(u => isSameHex(u.hex, hex));
        if (!unitsInClickedHex.some(u => u.category === 'infantry' && u.side === State.rallySide)) return;
        _clearTransferSelection();
        State.transferHex = hex;
        UIState.showTransferPanel(unitsInClickedHex);
        console.log(`[RPh] transfer panel opened at (${hex.col},${hex.row}), items=${unitsInClickedHex.length}`);
    },

    TransferPanelClick: (ctx) => {
        const u = State.units[ctx.unitId];
        if (u.category === 'carried') {
            if (State.idTransferSelectedUnit) State.setUnit(State.idTransferSelectedUnit, 'transferSelected', false);
            State.idTransferSelectedUnit = u.id;
            State.setUnit(u.id, 'transferSelected', true);
        } else if (u.category === 'infantry') {
            if (u.side !== State.rallySide) return;
            if (u.broken || u.pinned) return;
            if (State.idUnitToGetWeapon) State.setUnit(State.idUnitToGetWeapon, 'transferSelected', false);
            State.idUnitToGetWeapon = u.id;
            State.setUnit(u.id, 'transferSelected', true);
        }
        UIState.setTransferPanelSelect([State.idTransferSelectedUnit, State.idUnitToGetWeapon].filter(Boolean));
        _applyTransferIfReady();
    },

    SelectForAdvance: (ctx) => {
        let uid = ctx.unitId;
        let u = State.units[uid];
        // Клик на weapon → берём его possessor'а.
        if (u.category === 'carried' && u.possessorId) { uid = u.possessorId; u = State.units[uid]; }
        if (u.category !== 'infantry') return;   // только Infantry
        if (u.broken || u.pinned) return;         // только Good Order unpinned
        // Юнит уже сделал Advance в этой фазе — второй раз нельзя.
        if (u.advMoved) {
            gameLog(`Advance: ${uid} already advanced this phase`);
            return;
        }

        // Toggle
        if (State.advanceSelected === uid) {
            State.advanceSelected = null;
            State.setUnit(uid, 'selectedForAdvance', false);
            return;
        }
        if (State.advanceSelected) State.setUnit(State.advanceSelected, 'selectedForAdvance', false);
        State.advanceSelected = uid;
        State.setUnit(uid, 'selectedForAdvance', true);
        console.log(`[APh] selected ${uid}`);
    },

    Advance: (ctx) => {
        const uid = State.advanceSelected;
        if (!uid) return;
        const unit = State.units[uid];
        const targetHex = pixelToHex(ctx.pos.x, ctx.pos.y);
        if (!isAdjacent(unit.hex, targetHex)) return;

        if (!Rules.checkOverstack(targetHex, [uid], State.units)) {
            console.log(`[APh] ${uid}: overstack в (${targetHex.col},${targetHex.row}) — отказ`);
            return;
        }

        const isWoodsRoad = Rules._hasWoodsRoad(targetHex);
        const cost = Rules.checkCost(targetHex, unit.hex, isWoodsRoad ? 'dirtRoad' : null);   // Woods-Road автоматически как road (1 MF)
        const effectiveMF = unit.mf - Rules._portageExcess(unit, State.units, [uid]);          // MF за вычетом portage excess

        if (cost > effectiveMF) { console.log(`[APh] ${uid}: cost ${cost} > mf ${effectiveMF}`); return; }
        if (cost === effectiveMF && unit.exhausted) {
            console.log(`[APh] ${uid}: CX не может advance в hex стоящий все MF`);
            return;
        }
        if (cost === effectiveMF) {
            State.setUnit(uid, 'exhausted', true);   // cost === mf → становимся CX
            console.log(`[APh] ${uid} становится CX`);
            gameLog(`Advance: ${uid} becomes CX`);
        }

        State.setUnit(uid, 'hex', targetHex);
        // Possessed weapons едут с possessor'ом.
        Object.values(State.units).forEach(w => {
            if (w.category === 'carried' && w.possessorId === uid) {
                State.setUnit(w.id, 'hex', targetHex);
            }
        });
        State.setUnit(uid, 'selectedForAdvance', false);
        State.setUnit(uid, 'advMoved', true);   // Advance в этой фазе сделан + полоска moved
        State.advanceSelected = null;
        console.log(`[APh] ${uid} advanced to (${targetHex.col},${targetHex.row})`);
        // Лог: юнит сделал Advance в гекс
        gameLog(`Advance: ${uid} → ${hexLabel(targetHex.col, targetHex.row)}`);
        _markCCHexIfEnemyPresent(unit, targetHex);
        _updateHexControl(targetHex);
        _refreshDMAdjacency();   // A3.5
        _eliminateIfOutOfBounds(uid);
    },

    NextPhase: async () => {
        const prevPhase = PhaseManager.getPhase();
        const p = PhaseManager.next();
        UIState.rotateImage('turnphase', -45);   // 1/8 оборота против часовой (одна грань)
        console.log(`[phase] → ${p}`);
        _refreshMeleeFlags();   // после каждой завершённой фазы снимаем inMelee там, где Melee уже нет

        // Начало MPh (A8.2): CX снимается с attacker-юнитов, но переносим его в флаг-память,
        // чтобы в этой MPh заблокировать DT тем, кто был CX в прошлой MPh.
        if (p === 'movement') _applyMPhStartCXCleanup();
        if (p === 'movement') _resetPathsForNewMPh();   // путь считается заново: дор. бонус — только за эту MPh

        // Конец RPh: полный cleanup — recovery + transfer state, все кнопки RPh, action-флаги юнитов.
        if (prevPhase === 'rally') {
            // DM-Removal финализация (step h): убираем DM у всех, кроме adjacent-врагу и явно оставленных игроком.
            for (const u of Object.values(State.units)) {
                if (!u.desperationMorale) continue;
                const adjacentEnemy = Object.values(State.units).some(e =>
                    e.category === 'infantry' && e.side !== u.side && isAdjacent(u.hex, e.hex)
                );
                if (adjacentEnemy) continue;
                if (u.DMkept) continue;
                State.setUnit(u.id, 'desperationMorale', false);
                console.log(`[RPh DM] ${u.id} DM removed`);
                gameLog(`    #${u.id} ${u.type}: DM removed`);
            }
            for (const u of Object.values(State.units)) {
                if (u.dmRemovalHighlight) State.setUnit(u.id, 'dmRemovalHighlight', false);
                if (u.DMkept)             State.setUnit(u.id, 'DMkept', false);
            }

            State.rallySide = null;
            State.rallySubPhase = null;
            State.transferHex = null;
            _clearTransferSelection();
            _clearAllRecoveryHighlights();
            _clearRecoveryState();
            // Сбросить action-per-RPh флаги у всех юнитов, чтобы в следующей RPh можно было снова пытаться.
            for (const u of Object.values(State.units)) {
                if (u.recoveryAttempted) State.setUnit(u.id, 'recoveryAttempted', false);
                if (u.repairAttempted)   State.setUnit(u.id, 'repairAttempted', false);
            }
            _clearRepairState();
            UIState.removeButton('EndAttackerTransfer');
            UIState.removeButton('EndDefenderTransfer');
            UIState.removeButton('EndAttackerRecovery');
            UIState.removeButton('EndDefenderRecovery');
            UIState.hideRallyPlanks();      // планка живёт до конца Rally, как раньше жили погасшие кнопки
            UIState.removeButton('EndAttackerRepair');
            UIState.removeButton('EndDefenderRepair');
            UIState.removeButton('EndAttackerSelfRally');
            UIState.removeButton('EndDefenderSelfRally');
            UIState.removeButton('SelfRallyAttempt');
            UIState.hideTransferPanel();
            // SelfRally cleanup
            for (const u of Object.values(State.units)) {
                if (u.selfRallyAttempted) State.setUnit(u.id, 'selfRallyAttempted', false);
                if (u.selfRallyHighlight) State.setUnit(u.id, 'selfRallyHighlight', false);
                if (u.selfRallySelected)  State.setUnit(u.id, 'selfRallySelected', false);
            }
            State.attackerExtraMMCUsed = false;
            State.selfRallyUnit = null;
            // UnitRally cleanup
            for (const u of Object.values(State.units)) {
                if (u.unitRallyAttempted) State.setUnit(u.id, 'unitRallyAttempted', false);
                if (u.unitRallyHighlight) State.setUnit(u.id, 'unitRallyHighlight', false);
                if (u.unitRallySelected)  State.setUnit(u.id, 'unitRallySelected', false);
            }
            State.unitRallyUnit = null;
            UIState.removeButton('EndAttackerUnitRally');
            UIState.removeButton('EndDefenderUnitRally');
            UIState.removeButton('UnitRallyAttempt');
        }

        // ВАЖНО: rally entry перенесён вниз (после CCPh side-swap) — иначе refresh считает по старым сторонам.

        // Конец MPh: сбросить hasStartedMoving, movementCompleted и wasExhaustedLastTurn (все скоуп-MPh).
        if (prevPhase === 'movement') {
            for (const u of Object.values(State.units)) {
                if (u.hasStartedMoving)      State.setUnit(u.id, 'hasStartedMoving', false);
                if (u.movementCompleted)     State.setUnit(u.id, 'movementCompleted', false);
                if (u.wasExhaustedLastTurn)  State.setUnit(u.id, 'wasExhaustedLastTurn', false);
                if (u.doubleTime)            State.setUnit(u.id, 'doubleTime', false);
                if (u.smokeAttempted)        State.setUnit(u.id, 'smokeAttempted', false);   // попытка дыма — одна на MPh
            }
        }

        // Конец MPh: убрать все Residual FP counters с карты.
        if (prevPhase === 'movement') {
            for (const key of Object.keys(State.residualFP)) {
                const [col, row] = key.split(',').map(Number);
                UIState.setResidualFP({ col, row }, 0);
            }
            State.residualFP = {};
            console.log('[MPh end] cleared Residual FP counters');
            _removeSmokeGrenades();   // дым от гранат живёт только до конца той MPh, где поставлен

            // Очистить movementGroup / movementStackHex — иначе правило MOVE (у него нет phase-check)
            // срабатывает в следующих фазах при любом клике по гексу/кнопке.
            for (const id of State.movementGroup) _setInMovementGroup(id, false);
            State.movementGroup = [];
            State.movementStackHex = null;
            State.moved_movement_group = null;
            State.original_group = [];
            State.splitted_group = [];
            State.mfspent = false;
            // Кнопки MG — тоже убрать (как при Escape), иначе висят в следующей фазе.
            UIState.removeButton('DoubleTime');
            UIState.removeButton('AssaultMovement');
            UIState.removeButton('PlaceSmoke');
            UIState.removeButton('Drop');
            UIState.removeButton('Recover');
            _refreshGroupPanel();   // MG очищена при смене фазы — панель должна скрыться
            UIState.hideTargetPanel();   // target-панель (если осталась от огня в MPh) — скрыть
        }

        // Правило DFPh: убрать все First/Final Fire counters в конце фазы.
        if (prevPhase === 'defensiveFire') {
            for (const u of Object.values(State.units)) {
                if (u.firingStatus !== undefined && u.firingStatus !== ' ') {
                    State.setUnit(u.id, 'firingStatus', ' ');
                }
                if (u.directedFirers) State.setUnit(u.id, 'directedFirers', null);   // правило 3.4: новый Player Turn, руководство лидера свободно
            }
            console.log('[DFPh end] cleared First/Final Fire counters');
        }

        // Правило AFPh: убрать все Prep Fire и Adv Fire counters в конце фазы.
        // Плюс сбросить movedThisMPh у оружий (нужен был для AFPh MMG/HMG-check).
        if (prevPhase === 'advancingFire') {
            for (const u of Object.values(State.units)) {
                if (u.prepFired) State.setUnit(u.id, 'prepFired', false);
                if (u.advFired)  State.setUnit(u.id, 'advFired', false);
                if (u.category === 'carried' && u.movedThisMPh) State.setUnit(u.id, 'movedThisMPh', false);
            }
            console.log('[AFPh end] cleared Prep Fire and Adv Fire markers');
        }

        // Вход в RtPh: пометить всех, кто обязан раутиться (3.6). Плюс закэшировать на юните:
        //   keuIDsList  — enemy с LoS до юнита (для правила "не сокращать range");
        //   shelterHexes — потенциальные укрытия (woods/building) в радиусе 6, не хуже старта.
        // Вход в RtPh: пометить обязанных раутиться + кэш стартового KEU-списка.
        // Shelter'ы и коридор НЕ считаем — это делается при SelectRouter.
        // Вход в CCPh — просто перерисовать список CC-хексов (собран Advance handler'ом).
        if (p === 'closeCombat') {
            UIState.setCCHexes(State.ccHexes ?? []);
            console.log(`[CCPh] ${(State.ccHexes ?? []).length} CC хексов`);
        }
        // Выход из CCPh — очистить.
        if (prevPhase === 'closeCombat') {
            // Снять Pin со всех — Pin counters убираются в конце CCPh.
            for (const u of Object.values(State.units)) {
                if (u.pinned) State.setUnit(u.id, 'pinned', false);
            }
            for (const u of Object.values(State.units)) {
                if (u.ccSelected) State.setUnit(u.id, 'ccSelected', false);
            }
            for (const u of Object.values(State.units)) {
                if (u.ccSelected) State.setUnit(u.id, 'ccSelected', false);
            }
            State.ccHexes = [];
            State.currentCCHex = null;
            State.ccSelectedIds = [];
            State.ccAttackerAttackers = [];
            State.ccAttackerDefenders = [];
            State.ccAttackerList = [];
            State.ccDefenderAttackers = [];
            State.ccDefenderDefenders = [];
            State.ccDefenderList = [];
            State.ccDefenderDeclaring = false;
            State.ambushSide = null;
            State.ccAmbushRound = null;
            State.ccBeforeSnap = null;
            State.ccHexParticipants = null;
            UIState.setCCHexes([]);
            UIState.hideCCPanel();
            UIState.hideCCAttackPanels();
            UIState.hideActiveSidePlank();
            UIState.removeButton('Confirm');
            UIState.removeButton('ConfirmCCDefend');
            UIState.removeButton('StartDefenderCC');
            UIState.removeButton('RollAmbush');
            UIState.removeButton('StartCC');
            // 3.9 Turn Record: attacker ↔ defender.
            for (const u of Object.values(State.units)) {
                State.setUnit(u.id, 'side', u.side === 'attacker' ? 'defender' : 'attacker');
            }
            console.log('[Turn] sides swapped: attacker ↔ defender');
            // Переключить значок стороны по нации нового attacker'а.
            const AXIS = new Set(['german', 'italian', 'japanese']);
            const attackerUnit = Object.values(State.units).find(u => u.side === 'attacker' && u.category === 'infantry');
            UIState.changeBadge(AXIS.has(attackerUnit?.nation));
            // 3.9 Turn Record: +1 player-turn, обновить UI, проверить END.
            State.playerTurn++;
            const fullTurn = Math.ceil(State.playerTurn / 2);
            const totalFullTurns = Math.ceil(State.currentScenario.gameLength / 2);
            UIState.setTurnText(`TURN ${fullTurn} / ${totalFullTurns}`);
            _checkWinConditions();
            if (State.playerTurn > State.currentScenario.gameLength) {
                console.log('[Scenario] game over');
            }
        }

        // Вход в RPh: старт Recovery-подфазы у attacker'а. Подсветить eligible weapons на карте.
        // Должен идти ПОСЛЕ CCPh side-swap, иначе refresh посчитает по старым сторонам.
        if (p === 'rally') {
            State.rallySide = 'attacker';
            State.rallySubPhase = 'recovery';
            _enterRecoveryForCurrentSide();
        }

        // Вход в APh: сбросить MF для attacker Good Order Infantry (фаза даёт свежий MF).
        if (p === 'advance') {
            for (const u of Object.values(State.units)) {
                if (u.category !== 'infantry') continue;
                if (u.side !== 'attacker') continue;
                if (u.broken) continue;
                _refreshMovementBudget(u);   // MF + бонусы лидера/дороги
            }
            console.log('[APh] MF reset for attacker Good Order infantry');
        }

        if (p === 'rout') {
            for (const u of Object.values(State.units)) {
                const cause = Rules.mustRoutCause(u, State.units, State.orchardInSeason);
                if (cause !== null) {
                    State.setUnit(u.id, 'mustRout', true);
                    const keu = Rules.buildKEUList(u, State.units, State.orchardInSeason);
                    State.setUnit(u.id, 'keuIDsList', keu.map(k => k.id));
                    console.log(`[RtPh] ${u.id} must rout, KEU=[${keu.map(k => k.id).join(',')}]`);
                    // Лог: кто обязан раутиться и почему.
                    const why = cause.kind === 'adjacent'
                        ? `adjacent to unbroken enemy #${cause.enemyId}`
                        : `in Open Ground, in normal range and LoS of Good Order #${cause.enemyId}`;
                    gameLog(`Rout: #${u.id} ${u.type} (${u.hex.col}-${u.hex.row}) MUST rout — ${why}`);
                } else if (u.category === 'infantry' && u.broken && u.desperationMorale) {
                    // 3.6 Voluntary Rout: сломан и под DM, но не обязан — может раутиться по желанию.
                    State.setUnit(u.id, 'canRoutVoluntarily', true);
                    gameLog(`Rout: #${u.id} ${u.type} (${u.hex.col}-${u.hex.row}) may rout voluntarily — broken, under DM, no mandatory cause`);
                } else if (u.category === 'infantry' && u.broken) {
                    gameLog(`Rout: #${u.id} ${u.type} (${u.hex.col}-${u.hex.row}) cannot rout — broken but not under DM`);
                }
            }
            _refreshRoutChoose();   // вход в RtPh — планка «Choose Attacker Units to Rout» + линии
        }

        // Выход из RtPh: снять все rout-поля + overlay.
        if (prevPhase === 'rout') {
            await _endSuspendedRouts(null);       // все начатые и не законченные рауты
            await _eliminateMustRoutFailures();   // кто не выполнил mustRout — KIA
            for (const u of Object.values(State.units)) {
                if (u.mustRout)              State.setUnit(u.id, 'mustRout', false);
                if (u.keuIDsList?.length)    State.setUnit(u.id, 'keuIDsList', []);
                if (u.shelterHexes?.length)  State.setUnit(u.id, 'shelterHexes', []);
                if (u.chosenShelter)         State.setUnit(u.id, 'chosenShelter', null);
                if (u.hexToHexesCostsMap)    State.setUnit(u.id, 'hexToHexesCostsMap', null);
                if (u.routPathHexes)         State.setUnit(u.id, 'routPathHexes', null);
                if (u.routMinCostToShelter)  State.setUnit(u.id, 'routMinCostToShelter', null);
                if (u.routComputed)          State.setUnit(u.id, 'routComputed', false);
                if (u.inRouting)             State.setUnit(u.id, 'inRouting', false);
                if (u.usedLowCrawl)          State.setUnit(u.id, 'usedLowCrawl', false);
                if (u.canRoutVoluntarily)    State.setUnit(u.id, 'canRoutVoluntarily', false);
                if (u.escortingRouter)       State.setUnit(u.id, 'escortingRouter', null);
            }
            State.routingUnit = null;
            // Выход из RtPh — убрать планку Rout и её линии.
            UIState.hideRallyPlank('routChooseAttacker');
            UIState.hideRallyPlank('routChooseDefender');
            UIState.setRallyBottomPlankLines([]);
            State.pendingLowCrawl = false;
            UIState.setRoutLegalHexes([]);
            UIState.setRoutShelters([]);
            UIState.setShelterChoice([]);
            UIState.setRoutPathHexes([]);
            UIState.removeButton('EndRout');
            UIState.removeButton('LowCrawl');
            UIState.removeButton('SkipVoluntaryRout');
            console.log('[RtPh end] cleared all rout state');
        }

        // Выход из APh — сбросить selection.
        if (prevPhase === 'advance') {
            for (const u of Object.values(State.units)) {
                if (u.selectedForAdvance) State.setUnit(u.id, 'selectedForAdvance', false);
                if (u.assaultMovement)    State.setUnit(u.id, 'assaultMovement', false);
                if (u.advMoved)           State.setUnit(u.id, 'advMoved', false);   // сброс отметки и полоски
            }
            State.advanceSelected = null;
        }
    },
    DoubleTime: () => {
        if (!Rules.checkIfDoubleTimeForMovementGroupIsValid(State.movementGroup, State.units)) return;
        State.movementGroup.forEach(id => {
            State.setUnit(id, 'mf', State.units[id].mf + 2);
            State.setUnit(id, 'doubleTime', true);
            State.setUnit(id, 'exhausted', true);
        });
        UIState.removeButton('DoubleTime');
        UIState.removeButton('AssaultMovement');
        _refreshGroupPanel();   // mf вырос на +2 — обновить число в панели
    },
    AssaultMovement: () => {
        if (!Rules.checkIfAssaultMovementForMovementGroupIsValid(State.movementGroup, State.units)) return;
        State.movementGroup.forEach(id => {
            State.setUnit(id, 'assaultMovement', true);
        });
        UIState.removeButton('AssaultMovement');
        UIState.removeButton('DoubleTime');
    },
    Drop: () => {
        if (!Rules.checkDropCapability(State.movementGroup, State.units)) return;
        for (const posId of State.movementGroup) {
            let dropped = false;
            Object.values(State.units).forEach(unit => {
                if (unit.category !== 'carried' || unit.possessorId !== posId) return;
                State.setUnit(unit.id, 'possessorId', null);
                State.setUnit(unit.id, 'movedThisMPh', true);
                State.setUnit(unit.id, 'inMovementGroup', false);
                dropped = true;
            });
            if (dropped) recalculateHex(State.units[posId].hex);
        }
        UIState.removeButton('Drop');
    },

    PlaceSmoke: () => {
        State.pendingSmoke = true;
        console.log('[smoke] выбор хекса: свой (1 MF) или соседний (2 MF)');
        UIState.removeButton('PlaceSmoke');
    },

    Drop: () => {
        if (!Rules.checkDropCapability(State.movementGroup, State.units)) return;
        for (const posId of State.movementGroup) {
            let dropped = false;
            Object.values(State.units).forEach(w => {
                if (w.category !== 'carried' || w.possessorId !== posId) return;
                State.setUnit(w.id, 'possessorId', null);
                State.setUnit(w.id, 'movedThisMPh', true);
                State.setUnit(w.id, 'inMovementGroup', false);
                dropped = true;
            });
            if (dropped) recalculateHex(State.units[posId].hex);
        }
        _refreshMGButtons();
    },

    Recover: () => {
        const cand = Rules.findRecoverCandidate(State.movementGroup, State.units);
        if (!cand) return;
        const u = State.units[cand.unitId];

        _expend_mf(cand.unitId, 1);

        const { success } = Rules.rollRecoverAttempt(u);
        if (success) {
            State.setUnit(cand.weaponId, 'possessorId', cand.unitId);
            State.setUnit(cand.weaponId, 'movedThisMPh', true);
            State.setUnit(cand.weaponId, 'inMovementGroup', true);
            recalculateHex(u.hex);
        }
        _refreshMGButtons();
    },

    PlaceSmokeTarget: (ctx) => {
        State.pendingSmoke = false;   // сброс — один клик = одна попытка (успех или отмена)
        const targetHex = pixelToHex(ctx.pos.x, ctx.pos.y);

        const firstId = State.movementGroup[0];
        if (!firstId) return;
        const currentHex = State.units[firstId].hex;
        const dist = hexDistance(currentHex, targetHex);

        let mfCost;
        if (dist === 0)      mfCost = 1;
        else if (dist === 1) mfCost = 2;
        else {
            console.log(`[smoke] хекс (${targetHex.col},${targetHex.row}) слишком далеко — отмена`);
            _refreshMGButtons();   // отказ — вернуть кнопку PlaceSmoke
            return;
        }

        // Нельзя ставить дым в гекс, где уже лежит дым такого же или более высокого уровня — отказ без броска и без траты MF.
        if (Rules.smokeLevelInHex(targetHex) >= Rules.SMOKE_LEVEL.smokeGrenade) {
            gameLog(`Smoke: hex ${hexLabel(targetHex.col, targetHex.row)} already has smoke of equal or higher level — placement not allowed`);
            _refreshMGButtons();   // отказ — вернуть кнопку PlaceSmoke
            return;
        }

        const results = Rules.rollSmokePlacementAttempts(State.units, State.movementGroup, mfCost);
        // Никто не бросал — ни у кого в группе не хватает MF на этот гекс (свой гекс 1 MF, соседний 2 MF).
        if (Object.keys(results).length === 0) {
            gameLog(`Smoke: no unit in Move Group has ${mfCost} MF to place smoke in hex ${hexLabel(targetHex.col, targetHex.row)} (own hex costs 1 MF, adjacent hex 2 MF)`);
            _refreshMGButtons();   // отказ — вернуть кнопку PlaceSmoke
            return;
        }
        let anySuccess = false;

        for (const [id, r] of Object.entries(results)) {
            _expend_mf(id, mfCost);
            State.setUnit(id, 'smokeAttempted', true);
            // Лог: бросок на дым этого юнита
            gameLog(`Smoke: ${id} dr ${r.rawDr}${r.cx ? ' +1 CX' : ''} = ${r.drmDr} vs SE ${r.smokeExponent} → ${r.success ? 'success' : 'failed'}`);
            if (r.success) anySuccess = true;
            if (r.mfEnded) {
                State.setUnit(id, 'mf', 0);
                State.setUnit(id, 'movementCompleted', true);
                console.log(`[smoke] ${id}: original dr=6 → MPh ended`);
                // Лог: исходная шестёрка заканчивает движение юнита
                gameLog(`Smoke: ${id} rolled original 6 — its MPh ends`);
                // Движение закончено — юнит выходит из группы, иначе при ходе группы он пойдёт с ней.
                _setInMovementGroup(id, false);
                // Убираем этот юнит из списка группы движения: оставляем в списке всех, кроме него.
                const groupWithoutThisUnit = State.movementGroup.filter(unitIdInGroup => unitIdInGroup !== id);
                State.movementGroup = groupWithoutThisUnit;
            }
        }
        if (State.movementGroup.length === 0) State.movementStackHex = null;   // группа опустела
        _refreshGroupPanel();   // панель группы — без выбывших юнитов
        _refreshMGButtons();    // после траты MF на дым пересчитать кнопки: AM/DoubleTime исчезнут, если кто-то уже тратил MF

        if (anySuccess) _place_Smoke_if_possible(targetHex);
    },
}

// Общий пайплайн огня для всех фаз (MPh DFF, PFPh prep, DFPh Final Fire).
// Structure: сначала формируем sub-FGs + рисуем LoS-визуал; затем switch по фазе
// с pre-checks и loop по sub-FG (у каждой фазы свой target getter и пост-обработка).
// Setup: проверка возможности поставить/перенести группу юнитов в hex.
// Запрет — пехота противника в гексе, выход за setup-зону, или переполнение стопки.
function _canPlaceAtHex(uids, hex) {
    const hasEnemyInfantry = Object.values(State.units).some(u =>
        u.hex && isSameHex(u.hex, hex) && u.category === 'infantry' && u.side !== State.setupSide
    );
    if (hasEnemyInfantry) {
        console.log(`[Setup] нельзя — в (${hex.col},${hex.row}) юниты противника`);
        return false;
    }
    // Setup-зона: каждый из выбранных должен быть легальным в целевом hex по bounds.
    for (const uid of uids) {
        const u = State.units[uid];
        if (!_isHexInSetupZone(u.nation, hex)) {
            console.log(`[Setup] (${hex.col},${hex.row}) вне зоны расстановки для ${u.id} (${u.nation})`);
            return false;
        }
    }
    // checkOverstack сам правильно считает: mg-члены едут в target как 1 отряд каждый,
    // non-mg засчитываются только если уже стоят в target.
    if (!Rules.checkOverstack(hex, uids, State.units)) {
        console.log(`[Setup] overstack в (${hex.col},${hex.row}) — макс 3 отряда / 4 лидера`);
        return false;
    }
    return true;
}

// Разрешён ли hex для юнита данной нации по bounds-правилам сцены.
// bounds формат (в сценарии):
//   { all: { col:[minCol,maxCol], row:[minRow,maxRow] } }   — одна зона для всей стороны
//   { byNation: { nation: { col, row } } }                  — разные зоны по нации юнита
// col и row — опциональные; отсутствие поля = нет ограничения по этой оси.
function _isHexInSetupZone(nation, hex) {
    const sideCfg = State.currentScenario.setup.sides[State.setupSide];
    if (!sideCfg.bounds) return true;
    let zone;
    if (sideCfg.bounds.byNation) zone = sideCfg.bounds.byNation[nation];
    else                         zone = sideCfg.bounds.all;
    if (!zone) return false;
    if (zone.col) {
        const [minCol, maxCol] = zone.col;
        if (hex.col < minCol || hex.col > maxCol) return false;
    }
    if (zone.row) {
        const [minRow, maxRow] = zone.row;
        if (hex.row < minRow || hex.row > maxRow) return false;
    }
    return true;
}

// Все hex'ы карты, легальные для юнита данной нации — для подсветки зоны.
function _hexesInSetupZoneForNation(nation) {
    const hexes = [];
    for (let col = 0; col < 2 * COL_COUNT - 1; col++) {
        for (let row = 1; row <= ROW_COUNT + 1; row++) {
            if (_isHexInSetupZone(nation, { col, row })) hexes.push({ col, row });
        }
    }
    return hexes;
}

// Пересчитать подсветку setup-зоны по текущему выделению. Caller гарантирует непустой setupSelectedUnits.
export function refreshSetupBoundsHighlight() {
    const unit = State.units[State.setupSelectedUnits[0]];
    UIState.setSetupBounds(_hexesInSetupZoneForNation(unit.nation));
}

// Снять выделение setup со всех выбранных юнитов + вернуть их на законные позиции.
// Юниты во время выделения «липли» к курсору — после снятия выделения надо вернуть
// пул-юнитов в их места на панели, а карта-юнитов — в их стеки.
function _clearSetupSelection() {
    // Собираем hex'ы на карте для пересчёта стеков + флаг «пересобрать панель».
    const hexesToRestore = new Set();
    let poolTouched = false;
    for (const id of State.setupSelectedUnits) {
        const u = State.units[id];
        if (u.inSetupPool) poolTouched = true;
        else if (u.hex) hexesToRestore.add(`${u.hex.col},${u.hex.row}`);
        State.setUnit(id, 'selectedForSetup', false);   // снять красную рамку
    }

    // Обнуляем состояние выделения.
    State.setupSelectedUnits = [];
    UIState.setSetupBounds([]);   // погасить подсветку setup-зоны

    // Один вызов refreshSetupPanel ставит ВСЕ пул-юниты на их места.
    if (poolTouched) refreshSetupPanel();
    // Для каждого затронутого hex на карте — пересчёт стека без tween.
    for (const key of hexesToRestore) {
        const [col, row] = key.split(',').map(Number);
        recalculateHexInstant({ col, row });
    }
}

const AXIS_NATIONS = new Set(['german', 'italian', 'japanese']);

// Какая сторона у юнита (определяется нацией).
function _unitSide(u) {
    return AXIS_NATIONS.has(u.nation) ? 'axis' : 'allied';
}

// Чистая проверка: hex за границами игровой зоны сценария.
function _isOutOfBounds(hex) {
    const area = State.currentScenario && State.currentScenario.playArea;
    if (!area) return false;
    return hex.col < area.col[0] || hex.col > area.col[1]
        || hex.row < area.row[0] || hex.row > area.row[1];
}

// Ценность юнита в VP. Без привязки к стороне — просто «сколько стоит».
function _calcUnitVP(u) {
    if (u.type === 'squad')  return u.size === 'halfSquad' ? 1 : 2;
    if (u.type === 'leader') {
        const lm = u.leadershipModifier;
        if (lm <= -1)              return 2;
        if (lm === 0 || lm === 1)  return 1;
    }
    return 0;
}

// Начислить очки стороне. В State пишем всегда.
// UI обновляем только если у этой стороны задана цель — её ставит сценарий.
function _grantVP(side, amount) {
    if (!amount) return;
    if (side === 'allied') {
        State.alliedVP = State.alliedVP + amount;
        if (State.alliedVpTarget === null) return;
        UIState.setAlliedVPText(`VP: ${State.alliedVP} / ${State.alliedVpTarget}`);
    } else {
        State.axisVP = State.axisVP + amount;
        if (State.axisVpTarget === null) return;
        UIState.setAxisVPText(`VP: ${State.axisVP} / ${State.axisVpTarget}`);
    }
}

// Правило VP при эллиминации. Сначала спрашиваем сценарий.
// Если сценарий не задал своё правило — работает дефолт: другая сторона получает ценность убитого.
function _vpOnElimination(unit, context) {
    const scen = State.currentScenario;
    const fullTurn = Math.ceil(State.playerTurn / 2);
    if (scen && typeof scen.vpOnElimination === 'function') {
        return scen.vpOnElimination(unit, context, fullTurn, _calcUnitVP);
    }
    const killedSide = _unitSide(unit);
    const vp = _calcUnitVP(unit);
    if (killedSide === 'axis') return { allied: vp, axis: 0 };
    return { allied: 0, axis: vp };
}

// Если юнит оказался в hex за пределами игровой зоны — элиминировать его (с VP по сценарию).
async function _eliminateIfOutOfBounds(unitId) {
    const u = State.units[unitId];
    if (!u || !u.hex) return;
    if (!_isOutOfBounds(u.hex)) return;
    console.log(`[OOB] ${unitId} (${u.hex.col},${u.hex.row}) — eliminated`);
    await _killUnit(unitId, { cause: 'oob', hex: u.hex });
}

// A26 Control: Good Order Infantry MMC в hex'е без enemy → её faction получает контроль.
// Контроль не теряется при уходе — только перехватывается другой стороной тем же путём.
function _updateHexControl(hex) {
    if (!hex) return;
    const inHex = Object.values(State.units).filter(u =>
        u.hex && isSameHex(u.hex, hex) && u.category === 'infantry'
    );
    const factionOf = (u) => AXIS_NATIONS.has(u.nation) ? 'axis' : 'allied';
    const factions = new Set(inHex.map(factionOf));
    if (factions.size > 1) return;   // смешанный hex — контроль не меняется
    const firstGoodOrderSquad = inHex.find(u =>
        u.type === 'squad' && !u.broken && !u.pinned && !u.wounded
    );
    if (!firstGoodOrderSquad) return;
    if (!State.hexControl) State.hexControl = {};   // старые сейвы могут не иметь поля — восстанавливаем
    State.hexControl[`${hex.col}-${hex.row}`] = factionOf(firstGoodOrderSquad);
    _refreshHexControlCounter();
}

// Пересчёт UI-счётчика контроля (hex'ы нужного террейна по сторонам).
function _refreshHexControlCounter() {
    const terrains = State.currentScenario?.winConditions?.autoAtTurn4?.terrain;
    if (!terrains) return;
    let ax = 0, al = 0;
    for (const [key, side] of Object.entries(State.hexControl ?? {})) {
        const [col, row] = key.split('-').map(Number);
        const hexT = terrainAt(col, row);
        if (!terrains.some(t => hexT.includes(t))) continue;
        if (side === 'axis') ax++;
        else if (side === 'allied') al++;
    }
    UIState.setHillControlText(`Hill Control : AXIS [${ax}] / ALLY [${al}]`);
}

// Проверка автопобеды Allied в конце TURN 4 за контроль hill/crest.
function _checkWinConditions() {
    const wc = State.currentScenario?.winConditions;
    if (!wc?.autoAtTurn4) return;
    // playerTurn уже увеличен; закончившийся full turn = ceil((playerTurn-1)/2).
    const fullTurnJustEnded = Math.ceil((State.playerTurn - 1) / 2);
    if (fullTurnJustEnded < 4) return;
    const check = wc.autoAtTurn4;
    if (check.type !== 'hexControl') return;
    const terrains = check.terrain;
    let count = 0;
    for (const [key, side] of Object.entries(State.hexControl ?? {})) {
        if (side !== wc.side) continue;
        const [col, row] = key.split('-').map(Number);
        const hexT = terrainAt(col, row);
        if (terrains.some(t => hexT.includes(t))) count++;
    }
    if (count >= check.minCount) {
        console.log(`[Scenario] ${wc.side} WIN — control ${count}/${check.minCount} target hexes`);
    }
}

// Все юниты своей стороны в hex'е нужных категорий (для dblclick-групп).
function _ownUnitsInHex(hex, side, categories) {
    return Object.values(State.units).filter(u =>
        u.hex && isSameHex(u.hex, hex) && u.side === side && categories.includes(u.category)
    );
}

// Начало MPh: путь каждого юнита начинается заново — с текущего гекса.
// Дорожный бонус требует, чтобы ВСЯ MPh шла по дороге (_all_path_is_road),
// а старые записи прошлых ходов (бездорожье) иначе навсегда лишают бонуса.
function _resetPathsForNewMPh() {
    for (const u of Object.values(State.units)) {
        if (u.category !== 'infantry') continue;
        if (!u.hex) continue;   // юнит в пуле сетапа — гекса нет
        State.setUnit(u.id, 'path', [{ hex: u.hex, isRoad: Rules._isRoadHex(u.hex) }]);
    }
}

// Начало MPh (A8.2): CX снимается, но юнит, который был CX, не сможет DT в этой MPh —
// запоминаем через флаг wasExhaustedLastTurn. Применяется только к стороне-атакующему
// (это сторона, у которой наступает MPh).
function _applyMPhStartCXCleanup() {
    for (const u of Object.values(State.units)) {
        if (u.side !== 'attacker') continue;
        if (u.exhausted) {
            State.setUnit(u.id, 'wasExhaustedLastTurn', true);
            State.setUnit(u.id, 'exhausted', false);
        }
    }
}

function _isOpenGround(hex) {
    // Дорога, холм и гребень укрытия не дают — тоже Open Ground (как в mustRoutCause).
    return terrainAt(hex.col, hex.row).every(t => ['crestLine', 'hill', 'dirtRoad', 'pavedRoad'].includes(t));
}

function _allCurrentSelected() {
    return State.ccDefenderDeclaring
        ? [...State.ccDefenderAttackers, ...State.ccDefenderDefenders]
        : [...State.ccAttackerAttackers, ...State.ccAttackerDefenders];
}

// Собрать VS-панели: по одной на каждую подтверждённую атаку + одна «in-progress» (текущие пулы).
// Каждая панель: {left: [{image}], right: [{image}]}. image уже учитывает broken-флаг.
// Если юнит уже удалён из State (например KIA после ambush round 1) — image=null, renderer его пропустит.
function _buildVSPanelsData() {
    const panels = [];

    const resolveItem = id => {
        const u = State.units[id];
        if (u) {
            return { image: u.broken ? u.brokenImage : u.image, kia: false };      // живой юнит
        }
        const img = State.deadUnitImages[id];
        if (img) {
            return { image: img, kia: true };                                      // убитый — снимок + KIA
        }
        return { image: null, kia: false };                                        // неизвестный id — пусто
    };

    // Порядок панелей: сторона, что декларировала первой — сверху. В non-ambush и
    // в ambush c atk-first это attacker; в ambush defender-first — defender.
    const defenderFirst = State.ambushSide === 'defender';
    const firstList  = defenderFirst ? State.ccDefenderList : State.ccAttackerList;
    const secondList = defenderFirst ? State.ccAttackerList : State.ccDefenderList;

    let slot = 1;                                                      // слот 0 — верхняя планка; VS-панели с 1
    for (const entry of firstList) {
        panels.push({
            slot: slot++,
            left:  entry.attackers.map(resolveItem),
            right: entry.targets.map(resolveItem),
        });
    }
    // Пропуск слота под 2-ю планку: она есть, когда текущая declaring-сторона — не та, что декларировала первой.
    // В non-ambush первой всегда attacker, в ambush — ambushSide. После swap/round-2 стороны различаются.
    const firstDeclaringIsDefender = defenderFirst;
    if (State.ccDefenderDeclaring !== firstDeclaringIsDefender) slot++;
    for (const entry of secondList) {
        panels.push({
            slot: slot++,
            left:  entry.attackers.map(resolveItem),
            right: entry.targets.map(resolveItem),
        });
    }

    // In-progress: текущие пулы (то, что игрок сейчас набирает перед Confirm).
    let curLeft, curRight;
    if (State.ccDefenderDeclaring) {
        curLeft  = State.ccDefenderAttackers;
        curRight = State.ccDefenderDefenders;
    } else {
        curLeft  = State.ccAttackerAttackers;
        curRight = State.ccAttackerDefenders;
    }
    if (curLeft.length || curRight.length) {
        panels.push({
            slot,                                                      // следующий свободный слот после всех confirmed
            left:  curLeft.map(resolveItem),
            right: curRight.map(resolveItem),
        });
    }

    return panels;
}

// Юниты для основной CC-панели: все пехотинцы в hex'е минус те, что уже «использованы»
// в текущей декларации (атаках + пулах той стороны, что сейчас назначает атаки).
function _buildMainCCPanelUnits() {
    const hex = State.currentCCHex;
    if (!hex) return [];
    const allInHex = Object.values(State.units).filter(u =>                       // все пехотинцы в hex'е
        u.category === 'infantry' && isSameHex(u.hex, hex)
    );

    // Кто сейчас назначает атаки — attacker или defender; берём его списки/пулы.
    let confirmedList, poolA, poolD;
    if (State.ccDefenderDeclaring) {
        confirmedList = State.ccDefenderList;
        poolA         = State.ccDefenderAttackers;
        poolD         = State.ccDefenderDefenders;
    } else {
        confirmedList = State.ccAttackerList;
        poolA         = State.ccAttackerAttackers;
        poolD         = State.ccAttackerDefenders;
    }

    const used = new Set();                                                        // id юнитов, уже учтённых в текущей декларации
    for (const attack of confirmedList) {
        for (const id of attack.attackers) used.add(id);
        for (const id of attack.targets)   used.add(id);
    }
    for (const id of poolA) used.add(id);
    for (const id of poolD) used.add(id);

    return allInHex.filter(u => !used.has(u.id));
}

// Единая точка обновления обеих CC-панелей (основная + VS-строки).
function _refreshCCPanels() {
    UIState.showCCPanel(_buildMainCCPanelUnits());
    UIState.showCCAttackPanels(_buildVSPanelsData());
}

// Обновляет подпись кнопки StartCC в зависимости от того, будет ли реально бросок.
function _correct_StartCC_text_button() {
    if (!UIState.buttons['StartCC']) return;   // кнопки нет на экране — обновлять нечего
    let wantText;
    if (State.ccAmbushRound) {
        const list = State.ambushSide === 'attacker'   // в ambush-раунде катит только одна сторона — та, что застала врасплох
            ? State.ccAttackerList                     // ambushSide='attacker' → её атаки лежат в ccAttackerList
            : State.ccDefenderList;                    // иначе — атаки защитника в ccDefenderList
        wantText = list.length > 0                     // пустой список атак у катящей стороны = кубы не бросаются
            ? 'Roll Close Combat !'
            : 'Skip Combat Roll';
    } else {
        const atkEmpty = State.ccAttackerList.length === 0;   // обычный раунд: катят обе стороны
        const defEmpty = State.ccDefenderList.length === 0;
        if (atkEmpty && defEmpty)       wantText = 'Skip Combat Roll';        // оба пусты — катить нечего
        else if (defEmpty)              wantText = 'Roll CC (Skip Defender)'; // защитник не выбрал — катим только атакера
        else if (atkEmpty)              wantText = 'Roll CC (Skip Attacker)'; // симметрично (на всякий)
        else                            wantText = 'Roll Close Combat !';     // обе стороны с атаками
    }
    UIState.addButton('StartCC', {
        x: 10, y: window.innerHeight - 96,
        label: 'StartCC', text: wantText,
    });
}

// Хелпер: 'allied'|'axis' значок для текущей declaring стороны (той, кто сейчас назначает атаки).
function _currentDeclaringBadge() {
    const AXIS = new Set(['german', 'italian', 'japanese']);
    const role = State.ccDefenderDeclaring ? 'defender' : 'attacker';
    const u = Object.values(State.units).find(u => u.side === role && u.category === 'infantry');
    return AXIS.has(u && u.nation) ? 'axis' : 'allied';
}

// Планка «второй стороны»: показывается, когда declaring только что переключилась,
// а под VS-строками первой стороны уже лежат её подтверждённые атаки.
// Слот = длина списка первой стороны + 1 (сразу под её последней VS-строкой).
function _showSecondDeclaringPlank() {
    const firstList = State.ambushSide === 'defender'   // в ambush первой катит ambushSide; в non-ambush ambushSide отсутствует → attacker
        ? State.ccDefenderList
        : State.ccAttackerList;
    UIState.showActiveSidePlank({
        slot: firstList.length + 1,
        badge: _currentDeclaringBadge(),
    });
}

// Переход в режим defender declare (из auto-swap или ручного StartDefenderCC).
function _swapToDefenderDeclare() {
    State.ccDefenderDeclaring = true;
    State.ccSelectedIds = [];
    UIState.removeButton('Confirm');
    UIState.removeButton('StartDefenderCC');
    // UIState.addButton('ConfirmCCDefend', { x: 20, y: 100, label: 'ConfirmCCDefend' });
    // UIState.fadeButton('ConfirmCCDefend');
    UIState.addButton('StartCC',         {     x: 10,
    y: window.innerHeight - 96,   label: 'StartCC', text: 'Roll Close Combat !' });
    _correct_StartCC_text_button() // ccDefenderList пустой → переключит на 'Skip Combat Roll'
    _refreshCCPanels();
    _showSecondDeclaringPlank();   // планка защитника под VS-строками атакера
}

// Обновить активность текущей confirm-кнопки CCPh + её позицию (справа от последней VS-панели).
// В attacker declare — ключ 'Confirm', в defender declare — 'ConfirmCCDefend'.
function _refreshCCConfirmButton() {
    const label = State.ccDefenderDeclaring ? 'ConfirmCCDefend' : 'Confirm';
    const panels = _buildVSPanelsData();
    if (panels.length === 0) {   // ни confirmed атак, ни in-progress пулов — ставить Confirm некуда
        UIState.removeButton(label);
        return;
    }
    const lastSlot = panels[panels.length - 1].slot;
    const { x, y } = getCCConfirmButtonPos(lastSlot);
    const hasPair = State.ccDefenderDeclaring
        ? (State.ccDefenderAttackers.length > 0 && State.ccDefenderDefenders.length > 0)
        : (State.ccAttackerAttackers.length > 0 && State.ccAttackerDefenders.length > 0);
    UIState.removeButton(label);
    UIState.addButton(label, { x, y, label, text: 'Confirm' });   // ключ разный (Confirm/ConfirmCCDefend), отображаемый текст — всегда "Confirm"
    if (hasPair) UIState.redrawButton(label);
    else         UIState.fadeButton(label);
}

// Фиксирует одну CC-атаку: копирует attackers/targets в list, сбрасывает исходные пулы.
// Возвращает подтверждённый объект (или null если пулы пусты).
// FP юнита для CC: leader = 1, иначе firepower.
function _ccUnitFP(u) {
    return u.type === 'leader' ? 1 : (u.firepower || 0);
}

// Считает эффекты атак из list на их цели. Возвращает {uid: 'kia' | 'reduce'}.
// side — сторона выполняющая атаки ('attacker'|'defender'), для ambush DRM.
function _calc_effect_for_targets_CC(list, side) {
    const result = {};
    for (const group of list) {
        const atkFP = group.attackers.reduce((s, id) => s + _ccUnitFP(State.units[id]), 0);
        const defFP = group.targets.reduce((s, id) => s + _ccUnitFP(State.units[id]), 0);

        // Leader DRM применяется только если в группе есть MMC (не solo-leader).
        // Если лидеров несколько — берётся лучший (самый низкий leadershipModifier).
        const hasMMC = group.attackers.some(id => State.units[id].type !== 'leader');
        const leaders = group.attackers.map(id => State.units[id]).filter(u => u.type === 'leader');
        let drm = (leaders.length && hasMMC)
            ? Math.min(...leaders.map(l => l.leadershipModifier ?? 0))
            : 0;
        // Ambush DRM: ambusher −1 на свои атаки, ambushed +1 на свои атаки.
        if (State.ambushSide === side)                          drm -= 1;
        else if (State.ambushSide && State.ambushSide !== side) drm += 1;

        const col     = Rules.ccOddsColumn(atkFP, defFP);
        const killNum = Rules.ccKillNumber(col);
        const dr      = Rules.roll2d6();
        const finalDR = dr + drm;
        const eff     = finalDR < killNum ? 'kia' : finalDR === killNum ? 'reduce' : 'miss';
        console.log(`[CC] [${group.attackers}]→[${group.targets}]: FP ${atkFP}:${defFP} = ${col} (kill ${killNum}), DR=${dr}${drm ? `${drm>0?'+':''}${drm}` : ''}=${finalDR} → ${eff}`);

        // Лог: соотношение сил, бросок и итог атаки
        gameLog(`CC: [${group.attackers}] → [${group.targets}]: FP ${atkFP}:${defFP} (${col}, kill ${killNum}), DR ${dr}${drm ? `${drm > 0 ? '+' : ''}${drm}` : ''} = ${finalDR} → ${eff}`);

        switch (eff) {
            case 'kia':
                for (const uid of group.targets) result[uid] = 'kia';
                break;
            case 'reduce': {
                const uid = group.targets[Math.floor(Math.random() * group.targets.length)];
                result[uid] = 'reduce';
                break;
            }
            case 'miss':   /* nothing */   break;
        }
    }
    return result;
}

// Применяет эффекты {uid: 'kia'|'reduce'} — eliminate или replace.
async function _apply_effect_CC(effects) {
    for (const [uid, eff] of Object.entries(effects)) {
        if (eff === 'kia') {
            const u = State.units[uid];
            await _killUnit(uid, { cause: 'cc', hex: u && u.hex });
        } else if (eff === 'reduce') {
            const u = State.units[uid];
            if (u && u.halfSquad) {
                _replace_unit(uid, u.halfSquad, uid);
                await sleep(400);   // ждём завершения flip-анимации — иначе afterSnap возьмёт старую иконку
            } else {
                await _killUnit(uid, { cause: 'cc', hex: u && u.hex });
            }
        }
    }
}

// Резолвит CC в currentCCHex: считает эффекты обоих сторон, потом применяет simultaneous.
async function _result_of_CC_in_hex() {
    const effOnDefenders = _calc_effect_for_targets_CC(State.ccAttackerList, 'attacker');   // возвращает объект { 'ge_467_01': 'kia', 'ge_447_02': 'reduce' }
    const effOnAttackers = _calc_effect_for_targets_CC(State.ccDefenderList, 'defender');
    await _apply_effect_CC(effOnDefenders);
    await _apply_effect_CC(effOnAttackers);
    _finalizeCCHex();   // панель результатов строится здесь (на основе ccBeforeSnap из SelectCCHex)
}

// Резолвит один раунд ambush-СС.
async function _resolveAmbushRound() {
    const hex = State.currentCCHex;   // текущий CC-гекс — понадобится для фильтра выживших и перерисовки панели

    // Определить, чья сторона сейчас declaring, и взять её список подтверждённых атак.
    const declaringSide = State.ccDefenderDeclaring ? 'defender' : 'attacker';
    const list = declaringSide === 'attacker' ? State.ccAttackerList : State.ccDefenderList;

    // Посчитать эффект её атак (с ambush DRM внутри) и применить — часть целей гибнет или reduce'ится.
    const eff = _calc_effect_for_targets_CC(list, declaringSide);   // { targetId: 'kia'|'reduce' }
    await _apply_effect_CC(eff);

    if (State.ccAmbushRound === 'round 1') {
        // Первый раунд закончился. Проверяем, нужен ли второй.
        // Берём "другую сторону" (не-ambusher) и её выживших пехотинцев в hex'е.
        const otherSide = State.ambushSide === 'attacker' ? 'defender' : 'attacker';
        const survivors = Object.values(State.units).filter(u =>
            u.category === 'infantry' && isSameHex(u.hex, hex) && u.side === otherSide
        );
        // Если у противника ambusher'а никого не осталось — CC закончен.
        if (!survivors.length) { _finalizeCCHex(); return; }

        // Переходим в раунд 2. Флаг ccDefenderDeclaring выставляем так, чтобы CCToggleUnit
        // роутил клики ambushed'а как нападающих, а ambusher'а — как цели. Список выбранных сбрасываем.
        State.ccAmbushRound = 'round 2';
        State.ccDefenderDeclaring = (otherSide === 'defender');
        State.ccSelectedIds = [];

        _showSecondDeclaringPlank();   // раунд 2 ambush: declaring переключилась — планка под VS-строками первой стороны


        // Перерисовать обе CC-панели — мёртвых там уже не будет (State.units их удалил в apply).
        _refreshCCPanels();
        console.log(`[Ambush] round 2: ${otherSide} declares`);
    } else {
        // Уже был раунд 2 → CC полностью разрешён.
        _finalizeCCHex();
    }
}

// Снимает inMelee с юнитов в гексах, где Melee уже нет (одна сторона осталась без юнитов или все оставшиеся broken).
// Флаг ставится только в _finalizeCCHex, когда CC в гексе разыгран; здесь только снимаем.
function _refreshMeleeFlags() {
    for (const u of Object.values(State.units)) {
        if (u.category !== 'infantry' || !u.inMelee || !u.hex) continue;
        if (Rules.check_if_both_sides_still_in_hex(u.hex, State.units)) continue;   // Melee в этом гексе продолжается
        State.setUnit(u.id, 'inMelee', false);
    }
}

// Убирает currentCCHex из списка (или помечает Melee), гасит панель + кнопки.
function _finalizeCCHex() {
    const hex = State.currentCCHex;

    // Target-панель результатов CC (before — из SelectCCHex, after — сейчас).
    const afterSnap = _snapshotTargetsAfterFireEffect(State.ccHexParticipants, State.ccBeforeSnap);
    const panel = _createTargetPanel(State.ccBeforeSnap, afterSnap);
    if (panel.length) {
        State.lastGroupInteracted = 'targets';
        UIState.showTargetPanel(panel);
    }
    State.ccBeforeSnap = null;
    State.ccHexParticipants = null;

    if (Rules.check_if_both_sides_still_in_hex(hex, State.units)) {
        for (const u of Object.values(State.units)) {
            if (u.category === 'infantry' && isSameHex(u.hex, hex)) {
                State.setUnit(u.id, 'inMelee', true);
            }
        }
        console.log(`[CC] hex (${hex.col},${hex.row}) → Melee`);
        // Лог: гекс остался в Melee
        gameLog(`CC: hex ${hexLabel(hex.col, hex.row)} → Melee (both sides remain)`);
    } else {
        State.ccHexes = State.ccHexes.filter(h => !isSameHex(h, hex)); // удаляем гекс из СС гексов
        UIState.setCCHexes(State.ccHexes);
        console.log(`[CC] hex (${hex.col},${hex.row}) resolved`);
        // Лог: бой в гексе закончен
        gameLog(`CC: hex ${hexLabel(hex.col, hex.row)} resolved`);
    }
    State.currentCCHex = null;
    State.ambushSide = null;
    State.ccAmbushRound = null;
    UIState.hideCCPanel();
    UIState.hideCCAttackPanels();
    UIState.hideActiveSidePlank();
    UIState.removeButton('Confirm');
    UIState.removeButton('ConfirmCCDefend');
    UIState.removeButton('StartDefenderCC');
    UIState.removeButton('StartCC');
    UIState.removeButton('RollAmbush');
}

function _confirmAttackFromPools(attackers, targets, list) {
    if (!attackers.length || !targets.length) return null;
    const confirmed = { attackers: [...attackers], targets: [...targets] };
    list.push(confirmed);
    attackers.length = 0;
    targets.length = 0;
    return confirmed;
}

// Снимает transferSelected с обоих слотов и обнуляет их.
function _clearTransferSelection() {
    if (State.idTransferSelectedUnit) State.setUnit(State.idTransferSelectedUnit, 'transferSelected', false);
    if (State.idUnitToGetWeapon)      State.setUnit(State.idUnitToGetWeapon, 'transferSelected', false);
    State.idTransferSelectedUnit = null;
    State.idUnitToGetWeapon = null;
}

// Перерисовать transfer-панель для текущего transferHex.
function _refreshTransferPanel() {
    const units = Object.values(State.units).filter(u => isSameHex(u.hex, State.transferHex));
    UIState.showTransferPanel(units);
}

// Оружие можно передать: хозяин — своей стороны, и в гексе есть другой свой пехотинец в Good Order.
function _isTransferableBy(w, side) {
    if (w.category !== 'carried' || !w.possessorId) return false;
    const owner = State.units[w.possessorId];
    if (!owner || owner.side !== side) return false;
    return Object.values(State.units).some(u =>
        u.category === 'infantry' && u.side === side &&
        !u.broken && !u.pinned &&
        u.id !== w.possessorId &&
        isSameHex(u.hex, w.hex)
    );
}

// Центры оружия (мировые координаты), которое можно передать, — концы красных линий от планки.
function _rallyTransferLinePoints() {
    return Object.values(State.units)
        .filter(w => _isTransferableBy(w, State.rallySide))
        .map(w => ({ x: w.x + UNIT_IMAGE_SIZE / 2, y: w.y + UNIT_IMAGE_SIZE / 2 }));
}

// Планка «choose Weapon to transfer» + линии. Если передавать нечего — планки нет, остаётся только кнопка End.
function _showTransferChoose() {
    const points = _rallyTransferLinePoints();
    if (points.length === 0) return;
    UIState.showRallyPlank(State.rallySide === 'attacker' ? 'transferChooseAttacker' : 'transferChooseDefender');
    UIState.setRallyBottomPlankLines(points);   // планка рисуется первой — линии берут её центр
}

// Убирает планку «choose Weapon to transfer» (обе стороны) и красные линии.
function _hideTransferChoose() {
    UIState.setRallyBottomPlankLines([]);
    UIState.hideRallyPlank('transferChooseAttacker');
    UIState.hideRallyPlank('transferChooseDefender');
}

// Если оба слота заполнены — выполнить transfer и очистить.
function _applyTransferIfReady() {
    if (!State.idTransferSelectedUnit || !State.idUnitToGetWeapon) return;
    const w = State.units[State.idTransferSelectedUnit];
    State.setUnit(State.idTransferSelectedUnit, 'possessorId', State.idUnitToGetWeapon);
    recalculateHex(w.hex);   // пересобрать стек (weapon теперь под новым possessor'ом)
    console.log(`[RPh] weapon ${State.idTransferSelectedUnit} → ${State.idUnitToGetWeapon}`);
    gameLog(`    weapon #${State.idTransferSelectedUnit} ${w.type} transferred to #${State.idUnitToGetWeapon}`);
    _clearTransferSelection();
    _refreshTransferPanel();
    const points = _rallyTransferLinePoints();   // после передачи набор «можно передать» мог измениться
    if (points.length === 0) _hideTransferChoose();
    else                     UIState.setRallyBottomPlankLines(points);
}

// Планка пропущенной подфазы Rally: пока она висит, NextPhase, Save и Load неактивны; через паузу — следующая подфаза.
function _afterRallyDelay(action) {
    UIState.fadeButton('NextPhase');
    UIState.fadeButton('Save');
    UIState.fadeButton('Load');
    setTimeout(() => {
        UIState.redrawButton('NextPhase');   // возвращаем кнопки; если следующая подфаза тоже пропускается, она погасит их снова
        UIState.redrawButton('Save');
        if (hasSave()) UIState.redrawButton('Load');   // Load была серой без сейва — её не оживляем
        action();
    }, 800);
}

// Оружие без хозяина в гексе со своим Good Order юнитом стороны side, который ещё не пытался recovery в этом RPh.
function _isRecoverableBy(w, side) {
    return !w.possessorId && Object.values(State.units).some(u =>
        u.category === 'infantry' &&
        u.side === side &&
        !u.broken && !u.pinned &&
        !u.inMelee &&                 // юниты в Melee, кроме CC, ничего делать не могут
        !u.recoveryAttempted &&
        isSameHex(u.hex, w.hex)
    );
}

// Пробегает по всем weapons: подсвечивает те, что unpossessed AND лежат в гексе со своим Good Order
// юнитом (rallySide), который ещё не пытался recovery в этом RPh. Остальные — снимает подсветку.
function _refreshRecoveryHighlights() {
    for (const w of Object.values(State.units)) {
        if (w.category !== 'carried') continue;
        const eligible = _isRecoverableBy(w, State.rallySide);
        if (w.recoveryHighlight !== eligible) State.setUnit(w.id, 'recoveryHighlight', eligible);
    }
}

// Если после попытки Recovery не осталось подсвеченных weapon'ов — auto-end подфазы стороны.
function _autoEndRecoveryIfNoneLeft() {
    const hasAny = Object.values(State.units).some(w => w.category === 'carried' && w.recoveryHighlight);
    if (hasAny) return;
    if (State.rallySide === 'attacker') handlers.EndAttackerRecovery();
    else                                 handlers.EndDefenderRecovery();
}

// Вход в Recovery подфазу для текущей стороны: highlight + auto-skip если нечего рекаверить.
function _enterRecoveryForCurrentSide() {
    // Общая проверка на входе в подфазу (attacker входит первым): нечего рекаверить ни у кого.
    if (State.rallySide === 'attacker') {
        const anyoneCanRecover = Object.values(State.units).some(w =>
            w.category === 'carried' && (_isRecoverableBy(w, 'attacker') || _isRecoverableBy(w, 'defender')));
        if (!anyoneCanRecover) {
            console.log('[RPh] recovery: nothing to recover for both sides, skip');
            gameLog('Rally: Recovery — nothing to recover for either side, skipped');
            UIState.showRallyPlank('recoverySkipped');   // планка вместо двух неактивных кнопок
            _afterRallyDelay(handlers.EndDefenderRecovery);   // через паузу в Repair, кнопки Recovery не создаются
            return;
        }
    }
    _refreshRecoveryHighlights();
    // Кнопку рисуем всегда — чтобы при auto-skip она тоже отобразилась (сразу faded).
    const btn = State.rallySide === 'attacker' ? 'EndAttackerRecovery' : 'EndDefenderRecovery';
    const x = State.rallySide === 'attacker' ? 10 : 160;   // attacker под NextPhase, defender под Save
    UIState.addButton(btn, { x, y: 100, label: btn });
    const hasAny = Object.values(State.units).some(w => w.category === 'carried' && w.recoveryHighlight);
    if (!hasAny) {
        console.log(`[RPh] ${State.rallySide} recovery: nothing to recover, auto-skip`);
        gameLog(`Rally: ${State.rallySide} Recovery — nothing to recover, skipped`);
        if (State.rallySide === 'attacker') handlers.EndAttackerRecovery();
        else                                 handlers.EndDefenderRecovery();
        return;
    }
    console.log(`[RPh] ${State.rallySide} recovery starts`);
    gameLog(`Rally: ${State.rallySide} Recovery`);
    UIState.showRallyPlank(State.rallySide === 'attacker' ? 'recoveryChooseAttacker' : 'recoveryChooseDefender');
    UIState.setRallyBottomPlankLines(_rallyRecoveryLinePoints());   // планка рисуется первой — линии берут её центр
}

// Центры оружия (мировые координаты), которое сейчас можно рекаверить — концы красных линий от планки.
// Подсветка Repair идёт через тот же recoveryHighlight, поэтому функция годится и для Repair.
function _rallyRecoveryLinePoints() {
    return Object.values(State.units)
        .filter(w => w.category === 'carried' && w.recoveryHighlight)
        .map(w => ({ x: w.x + UNIT_IMAGE_SIZE / 2, y: w.y + UNIT_IMAGE_SIZE / 2 }));
}

// Убирает планку «choose Weapon to repair» (обе стороны) и красные линии.
function _hideRepairChoose() {
    UIState.setRallyBottomPlankLines([]);
    UIState.hideRallyPlank('repairChooseAttacker');
    UIState.hideRallyPlank('repairChooseDefender');
}

// Убирает планку «choose Weapon to recover» (обе стороны) и красные линии.
function _hideRecoveryChoose() {
    UIState.setRallyBottomPlankLines([]);
    UIState.hideRallyPlank('recoveryChooseAttacker');
    UIState.hideRallyPlank('recoveryChooseDefender');
}

// Полная очистка recoveryHighlight у всех weapons — при переходе из recovery-подфазы наружу.
function _clearAllRecoveryHighlights() {
    for (const w of Object.values(State.units)) {
        if (w.category === 'carried' && w.recoveryHighlight) State.setUnit(w.id, 'recoveryHighlight', false);
    }
}

// Сброс выбранного recoveryHex и кнопки RecoveryAttempt — промежуточное состояние между попытками.
function _clearRecoveryState() {
    State.recoveryHex = null;
    UIState.removeButton('RecoveryAttempt');
}

// Broken-оружие, чей possessor Good Order стороны side, не израсходовал repair-action и совпадает по нации.
function _isRepairableBy(weapon, side) {
    if (!(weapon.broken && weapon.possessorId)) return false;
    const possessor = State.units[weapon.possessorId];
    return possessor !== undefined
        && possessor.side === side
        && !possessor.broken && !possessor.pinned
        && !possessor.repairAttempted
        && weapon.nation === possessor.nation;
}

// Подсвечиваем broken-оружие, чей possessor Good Order своей стороны, не израсходовал repair-action
// и совпадает по нации. Переиспользуем recoveryHighlight (подфазы Recovery/Repair взаимоисключающие).
function _refreshRepairHighlights() {
    for (const weapon of Object.values(State.units)) {
        if (weapon.category !== 'carried') continue;
        const eligible = _isRepairableBy(weapon, State.rallySide);
        if (weapon.recoveryHighlight !== eligible) State.setUnit(weapon.id, 'recoveryHighlight', eligible);
    }
}

// Сброс выбранного repairHex и кнопки RepairAttempt.
function _clearRepairState() {
    State.repairHex = null;
    UIState.removeButton('RepairAttempt');
}

// Юнит eligible для self-rally: broken, свой, не израсходовал action, selfRally=true
// ИЛИ один non-selfRally squad для attacker (бонусная попытка).
function _isSelfRallyEligible(u, side) {
    if (u.category !== 'infantry') return false;
    if (!u.broken) return false;
    if (u.side !== side) return false;
    if (u.selfRallyAttempted) return false;
    if (u.selfRally) return true;
    if (side !== 'attacker') return false;
    if (State.attackerExtraMMCUsed) return false;
    return u.type === 'squad';
}

// Только для лога. Может ли сломанный юнит стороны side сделать Self-Rally и почему (повторяет условия _isSelfRallyEligible).
function _selfRallyReasonForLog(u, side) {
    if (_isSelfRallyEligible(u, side)) {
        return u.selfRally ? 'can self-rally' : 'can self-rally (attacker bonus: one non-selfRally squad)';
    }
    if (u.selfRallyAttempted) return 'cannot — already attempted this Rally Phase';
    if (side !== 'attacker') return 'cannot — no self-rally ability (only the attacker has a bonus attempt)';
    if (State.attackerExtraMMCUsed) return 'cannot — attacker bonus attempt already used';
    return 'cannot — not a squad, no self-rally ability';
}

// Только для лога. Пишет, кто из сломанных юнитов стороны side может сделать Self-Rally и почему.
function _logSelfRallyConditionsForLog(side) {
    const broken = Object.values(State.units).filter(u => u.category === 'infantry' && u.side === side && u.broken);
    if (broken.length === 0) {
        gameLog(`    ${side}: no broken units`);
        return;
    }
    for (const u of broken) {
        gameLog(`    ${side} #${u.id} ${u.type} (${hexLabel(u.hex.col, u.hex.row)}): ${_selfRallyReasonForLog(u, side)}`);
    }
}

function _refreshSelfRallyHighlights() {
    for (const u of Object.values(State.units)) {
        if (u.category !== 'infantry') continue;
        const eligible = _isSelfRallyEligible(u, State.rallySide);
        if (u.selfRallyHighlight !== eligible) State.setUnit(u.id, 'selfRallyHighlight', eligible);
    }
}

function _clearAllSelfRallyHighlights() {
    for (const u of Object.values(State.units)) {
        if (u.selfRallyHighlight) State.setUnit(u.id, 'selfRallyHighlight', false);
    }
}

function _clearSelfRallyState() {
    // Юнит мог быть удалён через CR (original 12) — проверяем перед setUnit.
    if (State.selfRallyUnit && State.units[State.selfRallyUnit]) {
        State.setUnit(State.selfRallyUnit, 'selfRallySelected', false);
    }
    State.selfRallyUnit = null;
    UIState.removeButton('SelfRallyAttempt');
}

// Юнит eligible для opt-keep DM: имеет DM, не рядом с врагом, не в cover.
function _isDMRemovalCandidate(u) {
    if (!u.desperationMorale) return false;
    if (u.category !== 'infantry') return false;
    const adjacentEnemy = Object.values(State.units).some(e =>
        e.category === 'infantry' && e.side !== u.side && isAdjacent(u.hex, e.hex)
    );
    if (adjacentEnemy) return false;   // adjacent врага → DM остаётся всегда
    const terrain = terrainAt(u.hex.col, u.hex.row);
    if (terrain.includes('forest') || terrain.includes('woodenBuilding') || terrain.includes('stoneBuilding')) return false;
    return true;
}

// Только для лога. Что будет с DM у юнита: можно оставить, остаётся сам (враг рядом) или снимется (укрытие).
function _dmRemovalReasonForLog(u) {
    const adjacentEnemy = Object.values(State.units).some(e =>
        e.category === 'infantry' && e.side !== u.side && isAdjacent(u.hex, e.hex));
    if (adjacentEnemy) return 'DM stays — enemy unit adjacent';
    if (!_isDMRemovalCandidate(u)) return 'cannot keep DM — in cover (forest or building), DM will be removed';
    return 'can keep DM (click to keep), otherwise DM will be removed';
}

// Вход в DM-removal подфазу: помечаем всех eligible юнитов, игрок кликами opt-keep'ает, NextPhase финализирует.
function _enterDMRemoval() {
    State.rallySubPhase = 'dmRemoval';
    const candidates = Object.values(State.units).filter(_isDMRemovalCandidate);
    for (const u of candidates) State.setUnit(u.id, 'dmRemovalHighlight', true);
    console.log(`[RPh DM] ${candidates.length} units highlighted — click to keep DM, NextPhase removes rest`);
    gameLog(`Rally: DM removal — ${candidates.length} unit(s) can keep DM (click them), the rest lose DM at NextPhase`);
    // Причина по каждому юниту с DM.
    for (const u of Object.values(State.units)) {
        if (!u.desperationMorale || u.category !== 'infantry') continue;
        gameLog(`    #${u.id} ${u.type} (${hexLabel(u.hex.col, u.hex.row)}): ${_dmRemovalReasonForLog(u)}`);
    }
    if (candidates.length > 0) {
        UIState.showRallyPlank('dmKeepChoose');
        UIState.setRallyBottomPlankLines(_dmKeepLinePoints());   // красные линии планка → юниты
    } else {
        UIState.showRallyPlank('rallyEnded');          // выбирать некого — сразу итоговая планка
    }
}

// Выбор DM завершён (выбран последний юнит или ESC): гасим подсветку, убираем «Choose…» и линии, ставим итоговую планку.
function _finishSubRallyPhaseDMChoice() {
    for (const u of Object.values(State.units)) {
        if (u.dmRemovalHighlight) State.setUnit(u.id, 'dmRemovalHighlight', false);
    }
    UIState.setRallyBottomPlankLines([]);
    UIState.hideRallyPlank('dmKeepChoose');
    UIState.showRallyPlank('rallyEnded');
}

// Центры юнитов (мировые координаты), у которых сейчас горит подсветка «можно оставить DM» — концы красных линий от планки.
function _dmKeepLinePoints() {
    return Object.values(State.units)
        .filter(u => u.dmRemovalHighlight)
        .map(u => ({ x: u.x + UNIT_IMAGE_SIZE / 2, y: u.y + UNIT_IMAGE_SIZE / 2 }));
}

// Центры юнитов (мировые координаты), которые сейчас можно раллить самостоятельно, — концы красных линий от планки.
function _rallySelfRallyLinePoints() {
    return Object.values(State.units)
        .filter(u => u.category === 'infantry' && u.selfRallyHighlight)
        .map(u => ({ x: u.x + UNIT_IMAGE_SIZE / 2, y: u.y + UNIT_IMAGE_SIZE / 2 }));
}

// Убирает планку «choose Unit to Self-Rally» (обе стороны) и красные линии.
function _hideSelfRallyChoose() {
    UIState.setRallyBottomPlankLines([]);
    UIState.hideRallyPlank('selfRallyChooseAttacker');
    UIState.hideRallyPlank('selfRallyChooseDefender');
}

// Если после попытки SelfRally никого не осталось в highlight — автоматом завершаем подфазу стороны.
function _autoEndSelfRallyIfNoneLeft() {
    const hasAny = Object.values(State.units).some(x => x.category === 'infantry' && x.selfRallyHighlight);
    if (hasAny) return;
    if (State.rallySide === 'attacker') handlers.EndAttackerSelfRally();
    else                                 handlers.EndDefenderSelfRally();
}

// Вход в Self-Rally подфазу: highlight + auto-skip если некого раллить.
function _enterSelfRallyForCurrentSide() {
    // Общая проверка на входе в подфазу (attacker входит первым): некого раллить ни у кого.
    if (State.rallySide === 'attacker') {
        const anyoneCanRally = Object.values(State.units).some(u =>
            _isSelfRallyEligible(u, 'attacker') || _isSelfRallyEligible(u, 'defender'));
        if (!anyoneCanRally) {
            console.log('[RPh] self-rally: nobody to rally for both sides, skip');
            gameLog('Rally: Self-Rally — nobody to rally for either side, skipped');
            _logSelfRallyConditionsForLog('attacker');
            _logSelfRallyConditionsForLog('defender');
            UIState.showRallyPlank('selfRallySkipped');   // планка вместо двух неактивных кнопок
            _afterRallyDelay(handlers.EndDefenderSelfRally);   // через паузу в Unit-Rally, кнопки Self-Rally не создаются
            return;
        }
    }
    _refreshSelfRallyHighlights();
    // Кнопку рисуем всегда — чтобы при auto-skip она тоже отобразилась (сразу faded).
    const btn = State.rallySide === 'attacker' ? 'EndAttackerSelfRally' : 'EndDefenderSelfRally';
    const x = State.rallySide === 'attacker' ? 10 : 160;
    UIState.addButton(btn, { x, y: 250, label: btn });
    const hasAny = Object.values(State.units).some(u => u.category === 'infantry' && u.selfRallyHighlight);
    if (!hasAny) {
        console.log(`[RPh] ${State.rallySide} self-rally: nothing to rally, auto-skip`);
        gameLog(`Rally: ${State.rallySide} Self-Rally — nobody to rally, skipped`);
        _logSelfRallyConditionsForLog(State.rallySide);
        if (State.rallySide === 'attacker') handlers.EndAttackerSelfRally();
        else                                 handlers.EndDefenderSelfRally();
        return;
    }
    console.log(`[RPh] ${State.rallySide} self-rally starts`);
    gameLog(`Rally: ${State.rallySide} Self-Rally`);
    _logSelfRallyConditionsForLog(State.rallySide);
    UIState.showRallyPlank(State.rallySide === 'attacker' ? 'selfRallyChooseAttacker' : 'selfRallyChooseDefender');
    UIState.setRallyBottomPlankLines(_rallySelfRallyLinePoints());   // планка рисуется первой — линии берут её центр
}

// Юнит eligible для unit-rally: broken, свой, не израсходовал action, не-лидер,
// и в его hex есть Good Order лидер той же стороны (кто-то его раллит).
function _isUnitRallyEligible(u, side) {
    if (u.category !== 'infantry') return false;
    if (!u.broken) return false;
    if (u.side !== side) return false;
    if (u.unitRallyAttempted) return false;
    return Object.values(State.units).some(l =>
        l.type === 'leader' && l.side === side &&
        !l.broken && !l.pinned &&
        isSameHex(l.hex, u.hex)
    );
}

// Только для лога. Причина, почему сломанный юнит стороны side может / не может пройти Unit-Rally.
function _unitRallyReasonForLog(u, side) {
    if (_isUnitRallyEligible(u, side)) return 'can be unit-rallied';
    if (u.unitRallyAttempted) return 'cannot — already attempted this Rally Phase';
    const leaderInHex = Object.values(State.units).some(l =>
        l.type === 'leader' && l.side === side && isSameHex(l.hex, u.hex));
    if (!leaderInHex) return 'cannot — no leader in hex';
    return 'cannot — leader in hex is broken or pinned';
}

// Только для лога. По каждому сломанному юниту стороны — может ли он пройти Unit-Rally и почему.
function _logUnitRallyConditionsForLog(side) {
    const broken = Object.values(State.units).filter(u => u.category === 'infantry' && u.side === side && u.broken);
    if (broken.length === 0) {
        gameLog(`    ${side}: no broken units`);
        return;
    }
    for (const u of broken) {
        gameLog(`    ${side} #${u.id} ${u.type} (${hexLabel(u.hex.col, u.hex.row)}): ${_unitRallyReasonForLog(u, side)}`);
    }
}

function _refreshUnitRallyHighlights() {
    for (const u of Object.values(State.units)) {
        if (u.category !== 'infantry') continue;
        const eligible = _isUnitRallyEligible(u, State.rallySide);
        if (u.unitRallyHighlight !== eligible) State.setUnit(u.id, 'unitRallyHighlight', eligible);
    }
}

function _clearAllUnitRallyHighlights() {
    for (const u of Object.values(State.units)) {
        if (u.unitRallyHighlight) State.setUnit(u.id, 'unitRallyHighlight', false);
    }
}

// Центры юнитов (мировые координаты), которых сейчас можно раллить лидером, — концы красных линий от планки.
function _rallyUnitRallyLinePoints() {
    return Object.values(State.units)
        .filter(u => u.category === 'infantry' && u.unitRallyHighlight)
        .map(u => ({ x: u.x + UNIT_IMAGE_SIZE / 2, y: u.y + UNIT_IMAGE_SIZE / 2 }));
}

// Убирает планку «choose Unit to Unit-Rally» (обе стороны) и красные линии.
function _hideUnitRallyChoose() {
    UIState.setRallyBottomPlankLines([]);
    UIState.hideRallyPlank('unitRallyChooseAttacker');
    UIState.hideRallyPlank('unitRallyChooseDefender');
}

function _clearUnitRallyState() {
    if (State.unitRallyUnit && State.units[State.unitRallyUnit]) {
        State.setUnit(State.unitRallyUnit, 'unitRallySelected', false);
    }
    State.unitRallyUnit = null;
    UIState.removeButton('UnitRallyAttempt');
}

// Вход в Unit-Rally подфазу: highlight + auto-skip если некого раллить.
function _enterUnitRallyForCurrentSide() {
    // Общая проверка на входе в подфазу (attacker входит первым): некого раллить ни у кого.
    if (State.rallySide === 'attacker') {
        const anyoneCanRally = Object.values(State.units).some(u =>
            _isUnitRallyEligible(u, 'attacker') || _isUnitRallyEligible(u, 'defender'));
        if (!anyoneCanRally) {
            console.log('[RPh] unit-rally: nobody to rally for both sides, skip');
            gameLog('Rally: Unit Rally — nobody to rally for either side, skipped');
            _logUnitRallyConditionsForLog('attacker');
            _logUnitRallyConditionsForLog('defender');
            UIState.showRallyPlank('unitRallySkipped');   // планка вместо двух неактивных кнопок
            _afterRallyDelay(handlers.EndDefenderUnitRally);   // через паузу в DM-removal, кнопки Unit-Rally не создаются
            return;
        }
    }
    _refreshUnitRallyHighlights();
    // Кнопку рисуем всегда — чтобы при auto-skip она тоже отобразилась (сразу faded).
    const btn = State.rallySide === 'attacker' ? 'EndAttackerUnitRally' : 'EndDefenderUnitRally';
    const x = State.rallySide === 'attacker' ? 10 : 160;
    UIState.addButton(btn, { x, y: 300, label: btn });
    const hasAny = Object.values(State.units).some(u => u.category === 'infantry' && u.unitRallyHighlight);
    if (!hasAny) {
        console.log(`[RPh] ${State.rallySide} unit-rally: nothing to rally, auto-skip`);
        gameLog(`Rally: ${State.rallySide} Unit Rally — nobody to rally, skipped`);
        _logUnitRallyConditionsForLog(State.rallySide);
        if (State.rallySide === 'attacker') handlers.EndAttackerUnitRally();
        else                                 handlers.EndDefenderUnitRally();
        return;
    }
    console.log(`[RPh] ${State.rallySide} unit-rally starts`);
    gameLog(`Rally: ${State.rallySide} Unit Rally`);
    _logUnitRallyConditionsForLog(State.rallySide);
    UIState.showRallyPlank(State.rallySide === 'attacker' ? 'unitRallyChooseAttacker' : 'unitRallyChooseDefender');
    UIState.setRallyBottomPlankLines(_rallyUnitRallyLinePoints());   // планка рисуется первой — линии берут её центр
}

// Если после попытки Repair не осталось подсвеченных weapon'ов — auto-end подфазы стороны.
function _autoEndRepairIfNoneLeft() {
    const hasAny = Object.values(State.units).some(w => w.category === 'carried' && w.recoveryHighlight);
    if (hasAny) return;
    if (State.rallySide === 'attacker') handlers.EndAttackerRepair();
    else                                 handlers.EndDefenderRepair();
}

// Вход в Repair-подфазу для текущей rallySide: подсвечиваем eligible-weapons.
// Если нечего ремонтировать — автопереход в следующую подфазу через соответствующий End-handler,
// чтобы игрок не нажимал бесполезную кнопку.
function _enterRepairForCurrentSide() {
    // Общая проверка на входе в подфазу (attacker входит первым): нечего ремонтировать ни у кого.
    if (State.rallySide === 'attacker') {
        const anyoneCanRepair = Object.values(State.units).some(w =>
            w.category === 'carried' && (_isRepairableBy(w, 'attacker') || _isRepairableBy(w, 'defender')));
        if (!anyoneCanRepair) {
            console.log('[RPh] repair: nothing to repair for both sides, skip');
            gameLog('Rally: Repair — nothing to repair for either side, skipped');
            UIState.showRallyPlank('repairSkipped');   // планка вместо двух неактивных кнопок
            _afterRallyDelay(handlers.EndDefenderRepair);   // через паузу в Transfer, кнопки Repair не создаются
            return;
        }
    }
    _refreshRepairHighlights();
    // Кнопку рисуем всегда — чтобы при auto-skip она тоже отобразилась (сразу faded).
    const btn = State.rallySide === 'attacker' ? 'EndAttackerRepair' : 'EndDefenderRepair';
    const x = State.rallySide === 'attacker' ? 10 : 160;   // attacker под EndAttackerRecovery, defender под EndDefenderRecovery
    UIState.addButton(btn, { x, y: 150, label: btn });
    const hasAnyEligible = Object.values(State.units).some(w =>
        w.category === 'carried' && w.recoveryHighlight
    );
    if (!hasAnyEligible) {
        console.log(`[RPh] ${State.rallySide} repair: nothing to repair, auto-skip`);
        gameLog(`Rally: ${State.rallySide} Repair — nothing to repair, skipped`);
        if (State.rallySide === 'attacker') handlers.EndAttackerRepair();
        else                                 handlers.EndDefenderRepair();
        return;
    }
    console.log(`[RPh] ${State.rallySide} repair starts`);
    gameLog(`Rally: ${State.rallySide} Repair`);
    UIState.showRallyPlank(State.rallySide === 'attacker' ? 'repairChooseAttacker' : 'repairChooseDefender');
    UIState.setRallyBottomPlankLines(_rallyRecoveryLinePoints());   // планка рисуется первой — линии берут её центр
}

// Вход в Transfer-подфазу: кнопка attacker'а.
function startSubRallyTransfer() {
    UIState.addButton('EndAttackerTransfer', { x: 10, y: 200, label: 'EndAttackerTransfer' });
    console.log('[RPh] attacker transfer starts');
    gameLog('Rally: attacker Transfer');
    _showTransferChoose();
}

// Помечает хекс как CC-hex если там есть enemy infantry (после Advance-хода).
function _markCCHexIfEnemyPresent(unit, targetHex) {
    const hasEnemyInfantry = Object.values(State.units).some(o =>
        o.side !== unit.side && o.category === 'infantry' && isSameHex(o.hex, targetHex)
    );
    if (!hasEnemyInfantry) return;

    State.ccHexes ??= [];
    if (State.ccHexes.some(h => isSameHex(h, targetHex))) return;

    State.ccHexes.push({ col: targetHex.col, row: targetHex.row });
    // Лог: в этом гексе после Advance будет Close Combat
    gameLog(`Advance: ${unit.id} entered enemy hex ${hexLabel(targetHex.col, targetHex.row)} — Close Combat pending`);
    // Не рисуем сейчас — подсветка только в CCPh (см. NextPhase 'closeCombat' entry).
    console.log(`[APh→CC] ${unit.id} advanced into enemy hex — CC pending at (${targetHex.col},${targetHex.row})`);
}

// Определяет "shooter hex" (для weapons = hex possessor'а) и "disabled" (не может стрелять).
// Возвращает null если entity вообще не может быть interdictor'ом (weapon на земле).
function _getShooterInfo(u) {
    if (u.category === 'carried') {
        if (!u.possessorId) return null;
        const p = State.units[u.possessorId];
        return { hex: p.hex, disabled: p.broken || p.pinned || p.exhausted || u.broken };
    }
    return { hex: u.hex, disabled: u.broken || u.pinned || u.exhausted };
}

function _findInterdictor(unit) {
    for (const interdictor of Object.values(State.units)) {
        if (interdictor.side === unit.side) continue;
        const info = _getShooterInfo(interdictor);
        if (!info || info.disabled) continue;
        if (interdictor.type === 'leader') continue;                            // solo leader — skip (пока)
        if (!interdictor.firepower || interdictor.firepower <= 0) continue;
        if (hexDistance(info.hex, unit.hex) > interdictor.range) continue;      // normal range
        if (!Rules.checkLOS(info.hex, unit.hex, State.orchardInSeason)) continue;
        if (Rules.checkHindrance([info.hex], unit.hex) > 0) continue;           // unhindered LoS
        return interdictor;
    }
    return null;
}

// Прогоняет Interdiction NMC. Возвращает true если раут этого юнита закончен
// (eliminated или pinned — ждём EndRout от игрока для pin, авто-завершаем для elim).
async function _handleInterdiction(unit) {
    const interdictor = _findInterdictor(unit);
    if (!interdictor) {
        gameLog(`    no Interdiction: no eligible enemy in range and LoS`);
        return false;
    }

    await sleep(300);   // ждём завершения Konva-tween'а мува (0.3s) — иначе юнит "рвётся" при elim

    const escort = Object.values(State.units).find(u => u.escortingRouter === unit.id);
    console.log(`[Interdiction] ${unit.id} by ${interdictor.id}${escort ? ` (escorted by ${escort.id})` : ''}`);
    // Лог: кто и по кому ведёт Interdiction (бросок допишет interdictionAttack).
    const escortText = escort !== undefined ? `, escorted by #${escort.id}` : '';
    gameLog(`Interdiction: #${unit.id} ${unit.type} entering ${hexLabel(unit.hex.col, unit.hex.row)}${escortText} — by #${interdictor.id} at ${hexLabel(_getShooterInfo(interdictor).hex.col, _getShooterInfo(interdictor).hex.row)}`);
    const outcome = Rules.interdictionAttack(unit, escort);
    if (outcome === 'ok') return false;

    if (outcome === 'eliminated') {
        await _killUnit(unit.id, { cause: 'interdiction', hex: unit.hex });
        if (escort) await _killUnit(escort.id, { cause: 'interdiction', hex: escort.hex });   // leader разделяет судьбу
        _finalizeRoutState();
        return true;
    }
    if (outcome === 'pinned') {
        State.setUnit(unit.id, 'pinned', true);
        console.log(`[Interdiction] ${unit.id} pinned → rout ends`);
        await handlers.EndRout();   // раут окончен: выбор снимается, повторно не выбрать
        return true;
    }
    if (outcome === 'reduced') _replace_unit(unit.id, unit.halfSquad, unit.id);   // squad → HS, раут продолжается
    if (outcome === 'wounded') State.setUnit(unit.id, 'wounded', true);           // leader wound (мутации уже в _woundLeader)
    return false;
}

// Легален ли клик как rout-move: adjacent + KEU-правило + (если коридор) в коридоре.
function isLegalRoutStep(unit, targetHex) {
    if (!isAdjacent(unit.hex, targetHex)) return false;
    const keuUnits = _keuUnitsOf(unit.keuIDsList);
    if (!Rules.check_KEU_range_and_adjacency(unit.hex, targetHex, keuUnits)) return false;
    if (unit.routPathHexes && !unit.routPathHexes.has(`${targetHex.col},${targetHex.row}`)) return false;
    if (!Rules.checkOverstack(targetHex, [unit.id], State.units)) return false;   // в target-hex-е той же стороны: 3 squads / 4 leaders максимум
    return true;
}

// State mutations. MF-check уже пройден в handler'е. path не обновляем — в RtPh не используется.
// Ветвление обычный rout / LowCrawl: LC тратит весь MF, ставит usedLowCrawl (skip interdiction).
// A3.5: любой broken-no-DM юнит, оказавшийся adjacent к unbroken-врагу, получает DM.
function _refreshDMAdjacency() {
    for (const u of Object.values(State.units)) {
        if (!u.broken || u.desperationMorale) continue;
        if (u.category !== 'infantry') continue;
        const adjEnemy = Object.values(State.units).find(e =>
               e.side !== u.side
            && e.category === 'infantry'
            && !e.broken
            && isAdjacent(e.hex, u.hex)
        );
        if (adjEnemy) State.setUnit(u.id, 'desperationMorale', true);
    }
}

// Раут: каждое оружие юнита, чей вес (portagePoints) больше грузоподъёмности юнита (ipc),
// падает на землю в гексе юнита и теряет хозяина. Оружие полегче остаётся у юнита.
function _dropOverweightWeaponsForRout(unit) {
    for (const w of Object.values(State.units)) {
        if (w.category !== 'carried') continue;
        if (w.possessorId !== unit.id) continue;
        const weight = w.portagePoints !== undefined ? w.portagePoints : 0;
        if (weight <= unit.ipc) continue;   // унести может — оставляем
        State.setUnit(w.id, 'possessorId', null);
        State.setUnit(w.id, 'hex', unit.hex);   // лежит там, где юнит его бросил
        gameLog(`Rout: ${unit.id} drops ${w.id} (${weight} PP > IPC ${unit.ipc}) in ${hexLabel(unit.hex.col, unit.hex.row)}`);
    }
}

function _applyRoutMove(unit, targetHex, isWoodsRoad) {
    if (State.pendingLowCrawl) {
        State.setUnit(unit.id, 'mf', 0);
        State.setUnit(unit.id, 'usedLowCrawl', true);
        console.log(`[LowCrawl] ${unit.id} → (${targetHex.col},${targetHex.row}), MF exhausted`);
    } else {
        const cost = Rules.checkCost(targetHex, unit.hex, isWoodsRoad ? 'forest' : null);
        const newMF = unit.mf - cost;
        State.setUnit(unit.id, 'mf', newMF);
        UIState.removeButton('LowCrawl');   // после обычного хода LC больше недоступен
        console.log(`[RtPh] ${unit.id} → (${targetHex.col},${targetHex.row}), MF=${newMF}`);
    }
    State.setUnit(unit.id, 'hex', targetHex);
    if (isWoodsRoad) State.setUnit(unit.id, 'usedWoodsRoad', true);
    State.setUnit(unit.id, 'mustRout', false);   // обязанность двинуться выполнена

    // Escort leader (если есть) — движется вместе с router'ом.
    const escort = Object.values(State.units).find(u => u.escortingRouter === unit.id);
    if (escort) {
        State.setUnit(escort.id, 'hex', targetHex);
        console.log(`[RtPh] escort ${escort.id} → (${targetHex.col},${targetHex.row})`);
    }
    // Possessed weapons едут с possessor'ом (и с сопровождающим лидером, если он есть).
    Object.values(State.units).forEach(w => {
        if (w.category !== 'carried') return;
        const ownedByRouter = w.possessorId === unit.id;
        const ownedByEscort = escort !== undefined && w.possessorId === escort.id;
        if (ownedByRouter || ownedByEscort) State.setUnit(w.id, 'hex', targetHex);
    });
    // Out-of-bounds — за границы карты (пример: раут в off-map hex): элиминация.
    if (_isOutOfBounds(targetHex)) {
        _eliminateIfOutOfBounds(unit.id);
        if (escort) _eliminateIfOutOfBounds(escort.id);
    }
}

// Обновляет KEU-список (новые observers). Мутирует юнит если изменилось.
function _updateRoutKEU(unit) {
    const oldKEUIDs = unit.keuIDsList;
    const newKEUIDs = _updateKEUList(unit, oldKEUIDs);
    if (newKEUIDs.length === oldKEUIDs.length) return;
    State.setUnit(unit.id, 'keuIDsList', newKEUIDs);
    console.log(`[RtPh] ${unit.id} new KEU: [${newKEUIDs.filter(id => !oldKEUIDs.includes(id)).join(',')}]`);
}

// Если дошли до chosenShelter — safe finalize (не adjacent) или сброс destination.
// Возвращает true если раут завершён (ранний return из handler'а).
function _checkReachedShelter(unit, targetHex) {
    if (!unit.chosenShelter || !isSameHex(unit.chosenShelter, targetHex)) return false;
    if (!_adjacentUnbrokenEnemy(unit)) { _finalizeRout(unit); return true; }
    _clearCorridor(unit);
    console.log(`[RtPh] ${unit.id} at shelter but adjacent to enemy → find new destination`);
    return false;
}

// Low Crawl доступен, когда есть куда ползти: укрытие выбрано (или укрытий нет — свободный раут),
// и юнит ещё не двигался (все 6 MF на месте), не прижат и ещё не нажал Low Crawl.
function _refreshLowCrawlButton(unit) {
    const hasDestination = Boolean(unit.chosenShelter) || !unit.shelterHexes || unit.shelterHexes.length === 0;
    const notMovedYet = unit.mf === 6 && !unit.pinned && !State.pendingLowCrawl;
    if (hasDestination && notMovedYet) {
        UIState.addButton('LowCrawl', { x: 20, y: 140, label: 'LowCrawl' });
    } else {
        UIState.removeButton('LowCrawl');
    }
}

// Пересчитывает коридор от текущей позиции с текущим MF.
// Держит старый chosenShelter если ещё достижим, иначе показывает новые nearest.
function _recomputeCorridor(unit) {
    const keuUnits = _keuUnitsOf(unit.keuIDsList);
    const newCosts = Rules.calc_hex_to_every_hex_dist_map(unit.hex, keuUnits, unit.mf);
    State.setUnit(unit.id, 'hexToHexesCostsMap', newCosts);

    if (unit.chosenShelter && newCosts.has(`${unit.chosenShelter.col},${unit.chosenShelter.row}`)) {
        _buildCorridor(unit, unit.chosenShelter, keuUnits, unit.mf, newCosts);
    } else {
        const { nearest, further } = Rules.selectShelters(newCosts, unit.id, State.units, unit.hex, keuUnits);
        const newShelters = [...nearest, ...further];
        State.setUnit(unit.id, 'shelterHexes', newShelters);
        _clearCorridor(unit);
        console.log(`[RtPh] ${unit.id} destination lost → ${newShelters.length ? `pick new (${newShelters.length})` : 'free-rout'}`);
    }
}

// Гасит все rout overlays (shelters/corridor/legal-adjacent).
function _clearRoutOverlay() {
    UIState.setRoutShelters([]);
    UIState.setShelterChoice([]);
    UIState.setRoutPathHexes([]);
    UIState.setRoutLegalHexes([]);
}

// -----------------------------------------------------------------------------
// Обновляет KEU-список router'а: добавляет enemy, которые теперь в LoS к его hex'у.
// По правилу список только растёт ("nor may it move towards such a unit after
// leaving its LOS during that RtPh"). Возвращает merged id-list.
// -----------------------------------------------------------------------------
// Свежий запас движения юнита: baseMF (раненый лидер — не больше 3)
// и бонусы лидера/дороги из шаблона. Вызывается при входе в APh (attacker Good Order)
// и при успешном Rally — сломанный юнит пропускает APh-сброс и несёт остаток MF после раута.
function _refreshMovementBudget(u) {
    let mf = u.baseMF;
    if (u.wounded && u.type === 'leader') mf = Math.min(mf, 3);
    State.setUnit(u.id, 'mf', mf);
    const tpl = TEMPLATES[u.templateId];
    if (tpl) {
        State.setUnit(u.id, 'leaderBonus', tpl.leaderBonus || 0);
        State.setUnit(u.id, 'roadBonus',   tpl.roadBonus   || 0);
    }
    if (u.usedWoodsRoad) State.setUnit(u.id, 'usedWoodsRoad', false);
}

// KEU-юниты раутящегося юнита по его keuIDsList. Отсутствующих в State.units в данный момент пропускаем
// (уничтожен в этой RtPh, например по End Rout) — сам список не меняем, id в нём остаётся.
function _keuUnitsOf(keuIDs) {
    return keuIDs
        .map(id => State.units[id])
        .filter(k => k !== undefined);
}

function _updateKEUList(unit, existingKEUIDs) {
    const merged = new Set(existingKEUIDs);
    for (const other of Object.values(State.units)) {
        if (other.side === unit.side) continue;
        if (other.category === 'carried') continue;
        if (merged.has(other.id)) continue;
        if (!Rules.checkLOS(other.hex, unit.hex, State.orchardInSeason)) continue;
        merged.add(other.id);
    }
    return [...merged];
}

// -----------------------------------------------------------------------------
// Перерисовывает rout overlay из уже посчитанных кэшированных полей юнита.
// Три состояния:
//   1. chosenShelter + routPathHexes → shelter (синий) + коридор (фиолетовый)
//   2. shelterHexes есть, chosenShelter нет → все shelter'ы (синие), ждём PickShelter
//   3. shelter'ов нет → free-rout mode, легальные adjacent (зелёные)
// -----------------------------------------------------------------------------
function _redrawRoutOverlay(unit) {
    _refreshLowCrawlButton(unit);
    if (unit.mf === 0) {   // ничего двинуть нельзя — гасим все hex-подсветки
        _clearRoutOverlay();
        return;
    }
    if (unit.chosenShelter && unit.routPathHexes) {
        UIState.setRoutShelters([unit.chosenShelter]);
        UIState.setShelterChoice([]);
        UIState.setRoutPathHexes([...unit.routPathHexes].map(k => {
            const [c, r] = k.split(',').map(Number); return { col: c, row: r };
        }));
        UIState.setRoutLegalHexes([]);
    } else if (unit.shelterHexes?.length) {
        UIState.setRoutShelters(unit.shelterHexes);
        UIState.setShelterChoice(unit.shelterHexes);
        UIState.setRoutPathHexes([]);
        UIState.setRoutLegalHexes([]);
    } else {
        UIState.setRoutShelters([]);
        UIState.setShelterChoice([]);
        UIState.setRoutPathHexes([]);
        const keuUnits = _keuUnitsOf(unit.keuIDsList);
        const legal = Rules.legalRoutNeighbors(unit, keuUnits)
            .filter(h => Rules.checkOverstack(h, [unit.id], State.units));   // убираем overstack-забитые hex-ы из подсветки
        UIState.setRoutLegalHexes(legal);
    }
}

// -----------------------------------------------------------------------------
// Строит коридор для конкретного chosenShelter (reverse Dijkstra + фильтр по бюджету).
// Кэширует routPathHexes + costsToShelter + chosenShelter на юните.
// -----------------------------------------------------------------------------
function _buildCorridor(unit, chosenShelter, keuUnits, budget, costsFromCurrent) {
    const costsToShelter = Rules.calc_hex_to_every_hex_dist_map(chosenShelter, keuUnits, budget, true);
    const corridor = new Set();
    costsFromCurrent.forEach((costFromUnit, key) => {
        if (costFromUnit === 0) return;   // сам хекс юнита — не destination
        const costToShelter = costsToShelter.get(key);
        if (costToShelter != null && costFromUnit + costToShelter <= budget) corridor.add(key);
    });
    State.setUnit(unit.id, 'chosenShelter', chosenShelter);
    State.setUnit(unit.id, 'routPathHexes', corridor);
    State.setUnit(unit.id, 'routMinCostToShelter', costsToShelter);
}

// Сбрасывает commitment (chosenShelter + коридор + reverse-таблицу). shelterHexes не трогаем.
function _clearCorridor(unit) {
    State.setUnit(unit.id, 'chosenShelter', null);
    State.setUnit(unit.id, 'routPathHexes', null);
    State.setUnit(unit.id, 'routMinCostToShelter', null);
}

// Возвращает первого смежного unbroken enemy (или null).
function _adjacentUnbrokenEnemy(unit) {
    return Object.values(State.units).find(other =>
        other.side !== unit.side &&
        other.category !== 'carried' &&
        !other.broken &&
        isAdjacent(unit.hex, other.hex)
    ) || null;
}

// Визуальная эллиминация: ставит kia, ждёт анимацию, удаляет из State. VP не трогает.
async function _eliminateWithKIA(id) {
    State.setUnit(id, 'kia', true);
    await sleep(700);
    _remove_unit(id);
}

// Полная эллиминация: сначала VP по сценарному правилу, потом визуал.
// Используется всеми местами, где юнит умирает (fire, rout, CC, OOB, repair-fail и т.д.).
async function _killUnit(id, context) {
    const u = State.units[id];
    if (u) {
        const vp = _vpOnElimination(u, context);
        _grantVP('allied', vp.allied);
        _grantVP('axis',   vp.axis);
    }
    await _eliminateWithKIA(id);
}

// Элиминирует всех юнитов, у которых к концу RtPh остался mustRout — провалили обязанность раутиться.
async function _eliminateMustRoutFailures() {
    const failedIds = Object.values(State.units)
        .filter(u => u.mustRout)
        .map(u => u.id);
    for (const id of failedIds) {
        const u = State.units[id];
        if (!u) continue;
        console.log(`[RtPh end] ${id} failed to rout → eliminated`);
        await _killUnit(id, { cause: 'rout', hex: u.hex });
    }
}

// Финализация раута выбранного юнита (safe): очистка полей + overlay + кнопки.
function _finalizeRout(unit) {
    _resetRoutFields(unit);
    _finalizeRoutState();
}

// Отмена выбора раутящегося юнита (ESC).
function _deselectRouter() {
    const router = State.units[State.routingUnit];
    State.setUnit(router.id, 'inRouting', false);   // снять красную рамку
    if (router.mf === 6) {
        // Шага не было — выбор отменяется полностью, при повторном выборе всё считается заново.
        _clearCorridor(router);
        State.setUnit(router.id, 'routComputed', false);
        const escort = Object.values(State.units).find(u => u.escortingRouter === router.id);
        if (escort !== undefined) State.setUnit(escort.id, 'escortingRouter', null);
        gameLog(`ESC — #${router.id} deselected`);
    } else {
        gameLog(`ESC — #${router.id} deselected, may continue until another unit moves`);
    }
    _finalizeRoutState();   // убрать подсветку и кнопки, вернуть планку и линии
}

// Заканчивает начатые рауты (кроме currentId) по тем же правилам, что и End Rout.
async function _endSuspendedRouts(currentId) {
    const suspended = Object.values(State.units)
        .filter(u => u.id !== currentId && u.routComputed === true && u.mf < 6);
    for (const u of suspended) {
        if (_adjacentUnbrokenEnemy(u) !== null) {
            gameLog(`Rout: #${u.id} ends adjacent to enemy — eliminated`);
            await _killUnit(u.id, { cause: 'rout', hex: u.hex });
        } else {
            _resetRoutFields(u);
            gameLog(`Rout: #${u.id} rout ended`);
        }
    }
}

// Очистка rout-полей одного юнита.
function _resetRoutFields(unit) {
    State.setUnit(unit.id, 'inRouting', false);
    State.setUnit(unit.id, 'mustRout', false);
    State.setUnit(unit.id, 'canRoutVoluntarily', false);   // раут в этой фазе уже был — повторно не выбрать
    State.setUnit(unit.id, 'hexToHexesCostsMap', null);
    _clearCorridor(unit);
    State.setUnit(unit.id, 'routComputed', false);
    // Сбросить escort у любого leader'а, который сопровождал этого router'а.
    const escort = Object.values(State.units).find(u => u.escortingRouter === unit.id);
    if (escort !== undefined) State.setUnit(escort.id, 'escortingRouter', null);
}

// Общая очистка глобального rout-state + overlay + кнопки.
function _finalizeRoutState() {
    _clearRoutOverlay();
    UIState.removeButton('EndRout');
    UIState.removeButton('LowCrawl');
    State.pendingLowCrawl = false;
    State.routingUnit = null;
    _refreshRoutChoose();   // раут юнита закончен — пересчитать линии / переключить планку на Defender
}

// Нижняя планка Rout-фазы: «Choose Attacker/Defender Units to Rout» + красные линии от планки
// к центрам юнитов, которым ещё надо раутиться (mustRout). Сначала Attacker, затем Defender —
// так же, как в правиле attackerFirst в interpreter.js.
function _refreshRoutChoose() {
    UIState.hideRallyPlank('routChooseAttacker');
    UIState.hideRallyPlank('routChooseDefender');
    UIState.setRallyBottomPlankLines([]);
    UIState.removeButton('SkipVoluntaryRout');   // покажем ниже, если у стороны остались только добровольные

    // Пока какой-то юнит выполняет раут (кнопка EndRout активна), выбирать другие нельзя — планку не показываем.
    const activeRouterExists = State.routingUnit !== null && State.units[State.routingUnit] !== undefined;
    if (activeRouterExists) return;

    // Берём сторону, у которой остались юниты с mustRout или canRoutVoluntarily: Attacker первым, потом Defender.
    const mustRoutUnits = Object.values(State.units).filter(u => u.mustRout === true);
    const canRoutUnits  = Object.values(State.units).filter(u => u.canRoutVoluntarily === true);
    const routCandidates = mustRoutUnits.concat(canRoutUnits);
    let side = null;
    if (routCandidates.some(u => u.side === 'attacker')) side = 'attacker';
    else if (routCandidates.some(u => u.side === 'defender')) side = 'defender';
    if (side === null) return;   // раутиться больше некому — планка остаётся скрытой

    UIState.showRallyPlank(side === 'attacker' ? 'routChooseAttacker' : 'routChooseDefender');
    // Линии идут к центрам юнитов (не гексов): та же формула, что в остальных планках Rally.
    // must rout — красные (цвет по умолчанию), can rout — синие.
    const points = mustRoutUnits
        .filter(u => u.side === side)
        .map(u => ({ x: u.x + UNIT_IMAGE_SIZE / 2, y: u.y + UNIT_IMAGE_SIZE / 2 }));
    canRoutUnits
        .filter(u => u.side === side)
        .forEach(u => points.push({ x: u.x + UNIT_IMAGE_SIZE / 2, y: u.y + UNIT_IMAGE_SIZE / 2, color: 'blue' }));
    UIState.setRallyBottomPlankLines(points);

    // У стороны нет обязанных — только добровольные: игрок может отказаться от них и передать раут дальше.
    const sideHasMustRout = mustRoutUnits.some(u => u.side === side);
    if (!sideHasMustRout) {
        UIState.addButton('SkipVoluntaryRout', { x: 20, y: 100, label: 'SkipVoluntaryRout', text: 'Skip Voluntary Rout' });
    }
}

// Строка итога по одной подгруппе FG (или по всей FG в no-LoS сценарии).
function _logFireOutcome(shooters, targets, targetHex, inLoS) {
    const fg  = shooters.map(u => `#${u.id} ${u.type}`).join(', ');
    const tgt = targets.map(u => `#${u.id} ${u.type}`).join(', ') || '(no targets)';
    const los = inLoS ? 'in LoS' : 'not in LoS';
    gameLog(`Fire Group (${fg}) shoot at Targets (${tgt}) in hex ${targetHex.col}-${targetHex.row}. Targets are ${los}.`);
}

// Правило 3.4: первое руководство лидера в этот Player Turn запоминаем — дальше он может руководить только теми же стрелками.
function _recordLeaderDirection(group, directingLeaderIds) {
    const firers = group.filter(u => u.type !== 'leader').map(u => u.id);   // стрелки группы без лидеров
    if (firers.length === 0) return;                                        // стрелков нет — выстрела не было
    for (const leader of Rules.directingLeaders(group)) {
        directingLeaderIds.add(leader.id);                                  // руководил в этом выстреле — получит маркер First/Final Fire
        if (leader.directedFirers) continue;                                // уже связан со своей первой группой
        State.setUnit(leader.id, 'directedFirers', firers);
    }
}

// Общий блок для случая «выстрел без LoS»: breakdown weapons + визуал (кубы + MG shake).
async function _handleNoLoSBreakdown(firegroupUnits, weaponsKeepingRoF) {
    //gameLog('Fire attempt without LoS from any shooter — checking weapon breakdown only');
    const r = Rules.breakdownCheckNoLoS(firegroupUnits);
    UIState.showDice(r.coloredDie, r.whiteDie);
    for (const u of firegroupUnits) if (u.category === 'carried' && u.mgClass) shakeNode(u.node);
    for (const id of r.weaponsKeepingRoF) weaponsKeepingRoF.add(id);
    await _apply_changes_for_targets(r.changes);
}

async function _handleFire(ctx) {
    const targetHex = pixelToHex(ctx.pos.x, ctx.pos.y);
    const phase = PhaseManager.getPhase();

    // старт попытки выстрела — ещё до предпроверок (может быть отменён ниже)
    const fgList = State.fireGroup.map(id => {
        const u = State.units[id];
        return `#${id} ${u.type}`;
    }).join(', ');
    gameLog(`Fire: [${fgList}] → ${targetHex.col}-${targetHex.row}`);

    console.log(`[Fire attempt] ${phase} → target (${targetHex.col},${targetHex.row}), fg=[${State.fireGroup.join(',')}]`);

    // FG объекты + accumulator для weapon RoF (заполняется в loop, читается в _set_firing_Status).
    const firegroupUnits    = State.fireGroup.map(id => State.units[id]);
    const weaponsKeepingRoF = new Set();
    const directingLeaderIds = new Set();   // лидеры, руководившие огнём в этом выстреле (им кладётся маркер First/Final Fire)

    // Цели ДО огня — для target-панели (одна строка на цель: before | after).
    const getPhaseTargets = () => {
        if (phase === 'movement')                              return _movedTargetsInHex(targetHex);
        if (phase === 'prepFire' || phase === 'advancingFire') return _defenderInfantryInHex(targetHex);
        if (phase === 'defensiveFire')                         return _attackerInfantryInHex(targetHex);
        return [];
    };
    const initialTargetUids = getPhaseTargets().map(u => u.id);
    const initialTargets    = initialTargetUids.map(id => State.units[id]).filter(Boolean);
    const beforeSnap        = _snapshotTargetsBeforeFireEffect(initialTargetUids);

    // Отсеиваем стрелков без LoS/hindrance≥6 → validHexes. Затем bins по adjacency → subFGsArray.
    const validHexes  = Rules.filter_hexes_with_Los(State.fireGroupHexesArray, targetHex, State.orchardInSeason);

    if (validHexes.length === 0) { console.log('No los from any fg unit . Firing still is pending');  }
    const subFGsArray = _form_sub_Fire_Groups(firegroupUnits, validHexes);

    // Логирование итогов фильтрации LoS; сама отрисовка — ниже, внутри каждой фазы ПОСЛЕ её предпроверок,
    // чтобы не оставлять линии на экране если выстрел отменён (SFF/FPF/empty targets и т.п.).
    console.log(`Из ${State.fireGroupHexesArray.length} гексовой фг ${validHexes.length} гексов имеют Лос`);

    switch (phase) {
        // ============================================================
        // MPh — DFF: defender стреляет по двинувшимся attacker'ам.
        // ============================================================
        case 'movement': {
            
            // Свежий список целей — двинувшиеся в hex этой MPh (движущиеся моменту).
            // Функция, а не массив: между sub-FG некоторые цели могут быть eliminated.
            const getTargets = () => _movedTargetsInHex(targetHex);
            if (getTargets().length === 0) {
                console.log(`[Fire] В (${targetHex.col},${targetHex.row}) нет свежедвинувшихся целей — юниты закончили движение ранее, DFF невозможен.`);
                gameLog('Fire aborted: no freshly moved targets in hex (DFF not applicable)');
                return;
            }

            // 3.2.2 (same-hex FG unity) + 3.3.3 (shots ≤ MF цели). Логи внутри функций.
            if (Rules.check_separate_attack(getTargets(), firegroupUnits, State.fired_from_on_target_in_hex)) return;
            if (Rules.check_shots_exceed_mf(getTargets(), firegroupUnits, State.fired_from_on_target_in_hex)) return;
            // SFF/FPF preconditions на всей FG — нарушение одного → отмена всей атаки.
            if (!Rules.checkSFFValid(firegroupUnits, targetHex, State.units, State.orchardInSeason)) return;
            if (!Rules.checkFPFValid(firegroupUnits, targetHex)) return;

            // все предпроверки пройдены — рисуем LoS и точки блока
            _drawLOS(State.fireGroupHexesArray, targetHex, validHexes);
            UIState.flashHitPoints(getLastHit() ? [getLastHit()] : []);

            // стрелки без LoS — hex не в validHexes; логируем всех таких (включая partial case, когда часть FG без LoS)
            const noLoSShooters = firegroupUnits.filter(u =>
                !validHexes.some(h => h.col === u.hex.col && h.row === u.hex.row));
            if (noLoSShooters.length > 0) {
                _logFireOutcome(noLoSShooters, initialTargets, targetHex, false);
            }
            // breakdown для всех стрелков без LoS (включая partial case, где только часть FG без LoS)
            if (noLoSShooters.length > 0) await _handleNoLoSBreakdown(noLoSShooters, weaponsKeepingRoF);
            _recordLeaderDirection(noLoSShooters, directingLeaderIds);   // правило 3.4: выстрел был, значит и руководство было

            for (const subFG of subFGsArray) {

                const targets = getTargets();
                if (targets.length === 0) break;

                _logFireOutcome(subFG, targets, targetHex, true);

                console.log(`[${phase}] sub-FG units=${subFG.map(u=>u.id).join(',')}`);
                const result = Rules.fireAttack(subFG, targetHex, targets, State.units, State.orchardInSeason);
                if (result === null) continue;
                _recordLeaderDirection(subFG, directingLeaderIds);   // правило 3.4: пишем до применения эффектов, чтобы статус лидера после огня не влиял
                if (result.coloredDie !== undefined) UIState.showDice(result.coloredDie, result.whiteDie);
                for (const u of subFG) if (u.category === 'carried' && u.mgClass) shakeNode(u.node);

                for (const id of result.weaponsKeepingRoF) weaponsKeepingRoF.add(id);
                await _apply_changes_for_targets(result.changes);
                // MPh-специфика: история "из hex X стреляли по цели Y" + residualFP counter.
                _recordFiredFrom(subFG, targets);
                _set_residualFP_in_hex(targetHex, result);
            }
            break;
        }

        // ============================================================
        // PFPh — Prep Fire: attacker стреляет по стоящим defender'ам.
        // ============================================================
        case 'prepFire': {
            const getTargets = () => _defenderInfantryInHex(targetHex);
            if (getTargets().length === 0) {
                gameLog('Fire aborted: no defender infantry in hex');
                return;
            }

            // целей хватает — рисуем LoS и точки блока
            _drawLOS(State.fireGroupHexesArray, targetHex, validHexes);
            UIState.flashHitPoints(getLastHit() ? [getLastHit()] : []);

            // стрелки без LoS — hex не в validHexes; логируем всех таких (включая partial case, когда часть FG без LoS)
            const noLoSShooters = firegroupUnits.filter(u =>
                !validHexes.some(h => h.col === u.hex.col && h.row === u.hex.row));
            if (noLoSShooters.length > 0) {
                _logFireOutcome(noLoSShooters, initialTargets, targetHex, false);
            }
            // breakdown для всех стрелков без LoS (включая partial case, где только часть FG без LoS)
            if (noLoSShooters.length > 0) await _handleNoLoSBreakdown(noLoSShooters, weaponsKeepingRoF);

            // Никаких SFF/FPF/illegal_targets — цель не двигается, эти правила неприменимы.
            for (const subFG of subFGsArray) {
                const targets = getTargets();
                if (targets.length === 0) break;

                _logFireOutcome(subFG, targets, targetHex, true);

                console.log(`[${phase}] sub-FG units=${subFG.map(u=>u.id).join(',')}`);
                const result = Rules.fireAttack(subFG, targetHex, targets, State.units, State.orchardInSeason);
                if (result === null) continue;
                if (result.coloredDie !== undefined) UIState.showDice(result.coloredDie, result.whiteDie);
                for (const u of subFG) if (u.category === 'carried' && u.mgClass) shakeNode(u.node);

                for (const id of result.weaponsKeepingRoF) weaponsKeepingRoF.add(id);
                await _apply_changes_for_targets(result.changes);
            }
            break;
        }

        // ============================================================
        // AFPh — Advancing Fire: attacker стреляет с половинной FP.
        // Ограничения (в rules.checkIfAddingToFireGroupIsValid):
        //   — юнит, стрелявший в PFPh (prepFired) — не может.
        //   — юнит, уже стрелявший в AFPh (advFired) — не может.
        //   — MMG/HMG если possessor двигался в MPh — не может.
        // ============================================================
        case 'advancingFire': {
            const getTargets = () => _defenderInfantryInHex(targetHex);
            if (getTargets().length === 0) {
                gameLog('Fire aborted: no defender infantry in hex');
                return;
            }

            // целей хватает — рисуем LoS и точки блока
            _drawLOS(State.fireGroupHexesArray, targetHex, validHexes);
            UIState.flashHitPoints(getLastHit() ? [getLastHit()] : []);

            // стрелки без LoS — hex не в validHexes; логируем всех таких (включая partial case, когда часть FG без LoS)
            const noLoSShooters = firegroupUnits.filter(u =>
                !validHexes.some(h => h.col === u.hex.col && h.row === u.hex.row));
            if (noLoSShooters.length > 0) {
                _logFireOutcome(noLoSShooters, initialTargets, targetHex, false);
            }
            // breakdown для всех стрелков без LoS (включая partial case, где только часть FG без LoS)
            if (noLoSShooters.length > 0) await _handleNoLoSBreakdown(noLoSShooters, weaponsKeepingRoF);

            for (const subFG of subFGsArray) {
                const targets = getTargets();
                if (targets.length === 0) break;

                _logFireOutcome(subFG, targets, targetHex, true);

                console.log(`[${phase}] sub-FG units=${subFG.map(u=>u.id).join(',')}`);
                const result = Rules.fireAttack(subFG, targetHex, targets, State.units, State.orchardInSeason);
                if (result === null) continue;
                if (result.coloredDie !== undefined) UIState.showDice(result.coloredDie, result.whiteDie);
                for (const u of subFG) if (u.category === 'carried' && u.mgClass) shakeNode(u.node);

                for (const id of result.weaponsKeepingRoF) weaponsKeepingRoF.add(id);
                await _apply_changes_for_targets(result.changes);
            }
            break;
        }

        // ============================================================
        // DFPh — Final Fire: defender стреляет по стоящим attacker'ам.
        // ============================================================
        case 'defensiveFire': {
            const getTargets = () => _attackerInfantryInHex(targetHex);
            if (getTargets().length === 0) {
                gameLog('Fire aborted: no attacker infantry in hex');
                return;
            }

            // FirstFire → только adjacent/same. Нарушение любого юнита → отмена всей атаки.
            // FinalFire уже отсечён на addToFireGroup (rules.checkIfAddingToFireGroupIsValid).
            if (!Rules.checkDFPhFinalFireValid(firegroupUnits, targetHex)) return;

            // предпроверки пройдены — рисуем LoS и точки блока
            _drawLOS(State.fireGroupHexesArray, targetHex, validHexes);
            UIState.flashHitPoints(getLastHit() ? [getLastHit()] : []);

            // стрелки без LoS — hex не в validHexes; логируем всех таких (включая partial case, когда часть FG без LoS)
            const noLoSShooters = firegroupUnits.filter(u =>
                !validHexes.some(h => h.col === u.hex.col && h.row === u.hex.row));
            if (noLoSShooters.length > 0) {
                _logFireOutcome(noLoSShooters, initialTargets, targetHex, false);
            }
            // breakdown для всех стрелков без LoS (включая partial case, где только часть FG без LoS)
            if (noLoSShooters.length > 0) await _handleNoLoSBreakdown(noLoSShooters, weaponsKeepingRoF);
            _recordLeaderDirection(noLoSShooters, directingLeaderIds);   // правило 3.4: выстрел был, значит и руководство было

            for (const subFG of subFGsArray) {
                const targets = getTargets();
                if (targets.length === 0) break;

                _logFireOutcome(subFG, targets, targetHex, true);

                console.log(`[${phase}] sub-FG units=${subFG.map(u=>u.id).join(',')}`);
                const result = Rules.fireAttack(subFG, targetHex, targets, State.units, State.orchardInSeason);
                if (result === null) continue;
                _recordLeaderDirection(subFG, directingLeaderIds);   // правило 3.4: пишем до применения эффектов, чтобы статус лидера после огня не влиял
                if (result.coloredDie !== undefined) UIState.showDice(result.coloredDie, result.whiteDie);
                for (const u of subFG) if (u.category === 'carried' && u.mgClass) shakeNode(u.node);

                for (const id of result.weaponsKeepingRoF) weaponsKeepingRoF.add(id);
                await _apply_changes_for_targets(result.changes);
            }
            break;
        }

        default: return;   // Fire не поддерживается в этой фазе
    }

    // DM мог быть поставлен правилами напрямую (атака могла дать NMC) — синк, чтобы Renderer показал маркер.
    Object.values(State.units)
        .filter(u => u.desperationMorale && isSameHex(u.hex, targetHex))
        .forEach(u => State.setUnit(u.id, 'desperationMorale', true));

    // Пост-обработка: firingStatus / prepFired маркеры по phase-логике.
    _set_firing_Status(phase, firegroupUnits, weaponsKeepingRoF, directingLeaderIds);

    // Финальный cleanup FG: снять рамку inFireGroup и очистить массив.
    State.fireGroup.forEach(id => State.setUnit(id, 'inFireGroup', false));
    State.fireGroup = [];
    State.fireGroupHexesArray = [];

    // Собрать target-панель: before (снятый в начале) + after (сейчас) → показать.
    const afterSnap = _snapshotTargetsAfterFireEffect(initialTargetUids, beforeSnap);
    const panel     = _createTargetPanel(beforeSnap, afterSnap);
    if (panel.length) {
        State.lastGroupInteracted = 'targets';
        UIState.showTargetPanel(panel);
    }
}

// Разбивает FG на sub-FG по LoS + adjacency компонентам. validHexes — уже вычисленный
// список shooter hex'ов, прошедших фильтр (LoS OK + hindrance < 6).
function _form_sub_Fire_Groups(firegroupUnits, validHexes) {
    
    return Rules.array_of_adjacent_Hexes_arrays(validHexes)
        .map(hexesArr => firegroupUnits.filter(u => Rules.hexInList(u.hex, hexesArr)));
}

// Обновляет residual FP в target hex'e (правило 3.3.5): больший счётчик заменяет меньший.
function _set_residualFP_in_hex(targetHex, result) {
    const hexKey = `${targetHex.col},${targetHex.row}`;
    if ((result.residualFP ?? 0) > (State.residualFP[hexKey] ?? 0)) {
        State.residualFP[hexKey] = result.residualFP;
        UIState.setResidualFP(targetHex, result.residualFP);
        console.log(`[residual] ${hexKey} → ${result.residualFP}`);
    }
}

// Финализация firingStatus + phase-specific marker'ов после огня.
function _set_firing_Status(phase, firegroupUnits, weaponsKeepingRoF, directingLeaderIds) {
    if (phase === 'movement') {
        // MPh: ' ' → FirstFire → FinalFire
        firegroupUnits.forEach(u => {
            if (weaponsKeepingRoF.has(u.id)) return;
            if (u.firingStatus === undefined) return;
            if (u.type === 'leader' && !directingLeaderIds.has(u.id)) return;   // лидер, не руководивший в этом выстреле, маркер не получает
            if (u.firingStatus === 'FirstFire')      gameLog(`    #${u.id} ${u.type}: First Fire → Final Fire`);
            else if (u.firingStatus === ' ')         gameLog(`    #${u.id} ${u.type}: none → First Fire`);
            if (u.firingStatus === 'FirstFire')      State.setUnit(u.id, 'firingStatus', 'FinalFire');
            else if (u.firingStatus === ' ')         State.setUnit(u.id, 'firingStatus', 'FirstFire');
        });
    } else if (phase === 'defensiveFire') {
        // DFPh: любой стрелявший → FinalFire
        firegroupUnits.forEach(u => {
            if (weaponsKeepingRoF.has(u.id)) return;
            if (u.firingStatus === undefined) return;
            if (u.type === 'leader' && !directingLeaderIds.has(u.id)) return;   // лидер, не руководивший в этом выстреле, маркер не получает
            if (u.firingStatus === ' ')              gameLog(`    #${u.id} ${u.type}: none → Final Fire`);
            else if (u.firingStatus === 'FirstFire') gameLog(`    #${u.id} ${u.type}: First Fire → Final Fire`);
            State.setUnit(u.id, 'firingStatus', 'FinalFire');
        });
    } else if (phase === 'prepFire') {
        // PFPh (ASL 3.2.5): после резолва атаки — пометить юнит prepFired + снять CX counter.
        // Правило: "remove CX counter [if any] from firing unit".
        // Weapon, удержавший RoF, маркер prepFired НЕ получает — может стрельнуть снова в этой же PFPh.
        firegroupUnits.forEach(u => {
            if (weaponsKeepingRoF.has(u.id)) return;
            State.setUnit(u.id, 'prepFired', true);
            gameLog(`    #${u.id} ${u.type}: Prep Fire counter placed`);
            if (u.category !== 'carried' && u.exhausted) gameLog(`    #${u.id} ${u.type}: CX counter removed`);
            if (u.category !== 'carried') State.setUnit(u.id, 'exhausted', false);
        });
    } else if (phase === 'advancingFire') {
        // AFPh: advFired (маркер "уже стрелял в этой AFPh").
        firegroupUnits.forEach(u => {
            State.setUnit(u.id, 'advFired', true);
        });
    }
}

// Все defender-пехотинцы в указанном hex'e (цели для prep-fire).
function _defenderInfantryInHex(targetHex) {
    return Object.values(State.units).filter(u =>
        u.category === 'infantry' &&
        u.side === 'defender' &&
        u.hex && isSameHex(u.hex, targetHex)
    );
}

// Все attacker-пехотинцы в указанном hex'e (цели для Final Fire в DFPh).
function _attackerInfantryInHex(targetHex) {
    return Object.values(State.units).filter(u =>
        u.category === 'infantry' &&
        u.side === 'attacker' &&
        u.hex && isSameHex(u.hex, targetHex)
    );
}

// Кладёт дым от гранат в хекс. Проверка уровня уже сделана в PlaceSmokeTarget до броска.
// Ключ dynamicTerrain должен быть в формате "col-row" (с тире) — так же как в hexMap, иначе terrainAt не найдёт.
function _place_Smoke_if_possible(hex) {
    const hexKey = `${hex.col}-${hex.row}`;
    const existing = State.dynamicTerrain[hexKey] ?? [];
    State.dynamicTerrain[hexKey] = [...existing, 'smokeGrenade'];
    UIState.setSmoke(hex);
    // Лог: дым поставлен
    gameLog(`Smoke placed in hex ${hexLabel(hex.col, hex.row)}`);
}

// Конец MPh: убрать дым от гранат ('smokeGrenade') — метку и рисунок в каждом таком гексе.
// В гексе может быть только один дым, поэтому рисунок однозначно определяется гексом.
function _removeSmokeGrenades() {
    for (const hexKey of Object.keys(State.dynamicTerrain)) {
        const tags = State.dynamicTerrain[hexKey];
        if (!tags.includes('smokeGrenade')) continue;
        const rest = tags.filter(t => t !== 'smokeGrenade');
        if (rest.length === 0) delete State.dynamicTerrain[hexKey];
        else State.dynamicTerrain[hexKey] = rest;
        const [col, row] = hexKey.split('-').map(Number);
        UIState.clearSmoke({ col, row });
        gameLog(`MPh end: smoke grenade removed from ${hexKey}`);
    }
}

// Централизованная трата MF — любое действие, расходующее MF юнита
// (движение, дым и т.д.). Обновляет mf, накапливает mf_spent_in_current_hex
// и сбрасывает историю огня.
function _expend_mf(unitId, cost) {
    const u = State.units[unitId];
    // Сначала тратится свой MF, недостающее — из бонуса лидера (если лидер в группе движения), как при обычном ходе.
    const leaderInGroup = Rules.hasLeader(State.movementGroup, State.units);
    const fromOwnMf = Math.min(u.mf, cost);
    const fromLeaderBonus = leaderInGroup ? Math.min(u.leaderBonus, cost - fromOwnMf) : 0;
    const newMf = u.mf - (cost - fromLeaderBonus);
    const leaderBonusLeft = leaderInGroup ? u.leaderBonus - fromLeaderBonus : 0;
    State.setUnit(unitId, 'mf', newMf);
    if (fromLeaderBonus > 0) State.setUnit(unitId, 'leaderBonus', u.leaderBonus - fromLeaderBonus);
    State.setUnit(unitId, 'mf_spent_in_current_hex', u.mf_spent_in_current_hex + cost);
    State.setUnit(unitId, 'hasStartedMoving', true);
    State.fired_from_on_target_in_hex = {};
    State.mfspent = true;
    if (newMf === 0 && leaderBonusLeft === 0) State.setUnit(unitId, 'movementCompleted', true);   // MF и бонус лидера исчерпаны → MPh закончена

    // юнит потративший MF становится валидной целью DFF (правило 3.3.3)
    if (!State.moved_movement_group) State.moved_movement_group = [];
    if (!State.moved_movement_group.includes(unitId)) State.moved_movement_group.push(unitId);
}

// После успешного огня — обновить историю:
//   для каждого стрелка (по его гексу) и каждой цели инкрементим count и
//   добавляем id стрелка в список firers, если его там ещё нет.
function _recordFiredFrom(firegroupUnits, hexUnits) {
    // 1. Выстрел засчитываем один раз на каждый гекс стрелков (а не на каждого стрелка).
    const shooterHexLabels = [...new Set(firegroupUnits.map(s => hexLabel(s.hex.col, s.hex.row)))];
    for (const label of shooterHexLabels) {
        if (!State.fired_from_on_target_in_hex[label]) State.fired_from_on_target_in_hex[label] = {};
        hexUnits.forEach(t => {
            const entry = State.fired_from_on_target_in_hex[label][t.id] || { count: 0, firers: [] };
            entry.count++;
            State.fired_from_on_target_in_hex[label][t.id] = entry;
        });
    }
    // 2. Кто именно стрелял — для правила 3.2.2 (стрелки одного гекса — одной группой).
    firegroupUnits.forEach(shooter => {
        const label = hexLabel(shooter.hex.col, shooter.hex.row);
        hexUnits.forEach(t => {
            const entry = State.fired_from_on_target_in_hex[label][t.id];
            if (!entry.firers.includes(shooter.id)) entry.firers.push(shooter.id);
        });
    });
}

// нарисовать LOS-линии от каждого стрелка к центру targetHex
function _drawLOS(shooterHexes, targetHex, validHexes) {
    const targetCenter = hexToPixel(targetHex.col, targetHex.row);
    shooterHexes.forEach(h => {
        const isValid = validHexes.some(v => isSameHex(v, h));
        UIState.flashLOS(
            hexToPixel(h.col, h.row),
            targetCenter,
            isValid ? 'lime' : 'red'
        );
    });
}

// удалить юнит из игры (Konva + State)
function _remove_unit(unitId) {
    const u = State.units[unitId];
    if (!u) return;
    State.deadUnitImages[unitId] = u.broken ? u.brokenImage : u.image;   // снимок иконки для панелей (CC, target)
    const hexOfDead = u.hex;   // запомнить чтобы перепозиционировать weapons после удаления
    const layer = u.node.getLayer();
    u.node.destroy();
    delete State.units[unitId];
    State.movementGroup = State.movementGroup.filter(x => x !== unitId);
    if (State.movementGroup.length === 0) {
        State.movementStackHex = null;
    }
    State.fireGroup = State.fireGroup.filter(x => x !== unitId);
    if (State.moved_movement_group) {
        State.moved_movement_group = State.moved_movement_group.filter(x => x !== unitId);
    }

    // Possessed weapons убитого юнита — падают на землю (drop):
    // сбрасываем possessorId, снимаем рамки MG/FG, вычёркиваем из State.fireGroup
    Object.values(State.units).forEach(w => {
        if (w.category !== 'carried' || w.possessorId !== unitId) return;
        State.setUnit(w.id, 'possessorId', null);
        State.setUnit(w.id, 'inMovementGroup', false);
        State.setUnit(w.id, 'inFireGroup', false);
        State.fireGroup = State.fireGroup.filter(x => x !== w.id);
    });

    // Перепозиционировать хекс — unpossessed weapons уйдут в низ стека по _stackOrder
    if (hexOfDead) recalculateHex(hexOfDead);

    layer?.batchDraw();
    _refreshGroupPanel();   // убитый мог быть в группе — обновить панель
}

// заменить юнит на новый (по templateId) в том же гексе — с флип-анимацией.
// Перед удалением капим статусы старого; после спавна применяем их к новому
// (broken/DM/pinned/exhausted survivor должен сохраниться).
function _replace_unit(oldId, newTemplateId, newId) {
    const old = State.units[oldId];
    if (!old) return;

    // VP: CR squad → halfSquad даёт 1 VP (как за уничтожение halfSquad по правилу).
    const newTpl = TEMPLATES[newTemplateId];
    if (AXIS_NATIONS.has(old.nation)
        && old.type === 'squad' && old.size !== 'halfSquad'
        && newTpl && newTpl.size === 'halfSquad') {
        _grantVP('allied', 1);
    }

    const inherit = {
        broken:                 old.broken,
        inMelee:                old.inMelee,   // HS из сквада в Melee остаётся в Melee
        desperationMorale:      old.desperationMorale,
        pinned:                 old.pinned,
        exhausted:              old.exhausted,
        mf:                     old.mf,
        // Состояние движения: HS находится там же и потратил столько же.
        mf_spent_in_current_hex: old.mf_spent_in_current_hex,
        hasStartedMoving:       old.hasStartedMoving,
        movementCompleted:      old.movementCompleted,
        assaultMovement:        old.assaultMovement,
        // RtPh state — HS продолжает раут без потери контекста.
        mustRout:               old.mustRout,
        inRouting:              old.inRouting,
        keuIDsList:             old.keuIDsList,
        shelterHexes:           old.shelterHexes,
        chosenShelter:          old.chosenShelter,
        hexToHexesCostsMap:     old.hexToHexesCostsMap,
        routPathHexes:          old.routPathHexes,
        routMinCostToShelter:   old.routMinCostToShelter,
        routComputed:           old.routComputed,
        usedLowCrawl:           old.usedLowCrawl,
    };

    const hex   = old.hex;
    const layer = old.node.getLayer();
    const side  = old.side;   // роль наследуется — новый HS/reduced юнит той же стороны

    // Список weapons possessed старым юнитом — переедут на нового (reduce ≠ гибель)
    const inheritedWeapons = Object.values(State.units)
        .filter(u => u.category === 'carried' && u.possessorId === oldId)
        .map(u => u.id);

    // Был ли старый юнит в moved_movement_group — новый должен занять его место
    // (иначе _movedTargetsInHex не увидит HS как валидную цель для последующего DFF)
    const wasInMovedMG = State.moved_movement_group?.includes(oldId) ?? false;

    flipReplaceUnit(old.node, async () => {
        _remove_unit(oldId);   // временно сбросит possessorId у weapons — восстановим ниже
        const newUnit = await spawn_unit(newTemplateId, newId, hex, layer, side);
        for (const [key, val] of Object.entries(inherit)) {
            // 'broken' применяем напрямую, без setUnit — иначе flipRendering стартует
            // конкурирующий tween со stale x0 и утаскивает юнит в центр гекса.
            if (key === 'broken') continue;
            State.setUnit(newId, key, val);
        }
        if (inherit.broken) {
            newUnit.broken = true;
            if (newUnit.brokenImage) newUnit.node.findOne('Image').image(newUnit.brokenImage);
        }
        // Восстанавливаем possessorship weapons на новом юните
        for (const wid of inheritedWeapons) {
            State.setUnit(wid, 'possessorId', newId);
        }
        // Возвращаем нового юнита в moved_movement_group (для DFF на HS)
        if (wasInMovedMG) {
            if (!State.moved_movement_group) State.moved_movement_group = [];
            if (!State.moved_movement_group.includes(newId)) {
                State.moved_movement_group.push(newId);
            }
        }
        // Перепозиционировать стек: weapon (снова possessed) над HS
        recalculateHex(hex);
        return newUnit.node;
    });
}

// применить changes от fireAttack: { unitId: 'broken'|'pinned'|'eliminated'|'reduced'|'wounded' }
async function _apply_changes_for_targets(changes) {
    for (const [id, state] of Object.entries(changes)) {
        // Лог: что изменилось с целью. Оружие не пишем: его поломку уже показала проверка B# одной строкой.
        const _u = State.units[id];
        if (_u && _u.category !== 'carried') gameLog(`  target #${id} ${_u.type}: → ${state}`);
        // eliminated — юнит уничтожается физически (KIA-визуал + пауза + remove)
        if (state === 'eliminated') {
            const u = State.units[id];
            await _killUnit(id, { cause: 'fire', hex: u && u.hex });
            continue;
        }
        // reduced — squad заменяется на свой half-squad
        if (state === 'reduced') {
            const u = State.units[id];
            if (u?.halfSquad) _replace_unit(id, u.halfSquad, id);
            await sleep(300);
            continue;
        }
        // quality_reduce (ELR 5.1) — юнит заменяется на lower-quality того же размера
        if (state === 'quality_reduce') {
            const u = State.units[id];
            if (u?.lowerQuality) _replace_unit(id, u.lowerQuality, id);
            await sleep(300);
            continue;
        }
        // reduce_then_quality — original 12 + fail > ELR: сначала CR, потом quality reduce на новом HS
        if (state === 'reduce_then_quality') {
            const u = State.units[id];
            if (u?.halfSquad) {
                _replace_unit(id, u.halfSquad, id);
                await sleep(300);
                const newHS = State.units[id];
                if (newHS?.lowerQuality) {
                    _replace_unit(id, newHS.lowerQuality, id);
                    await sleep(300);
                }
            }
            continue;
        }

        // pinned/broken/wounded — поднять юнит наверх, затем флип
        const u = State.units[id];
        if (u) raiseToTop(u);
        await sleep(150);

        State.setUnit(id, state, true);
        // Rules могли замутировать флаги — синкаем через State.setUnit чтобы Renderer их подхватил
        if (u && u.broken && state !== 'broken') State.setUnit(id, 'broken', true);   // broken уже взведён правилом (например, wounded original-12), а state=='wounded' сам broken не трогает
        if (u?.desperationMorale) State.setUnit(id, 'desperationMorale', true);
        // NMC-fail сбрасывает Pin и CX — синкаем чтобы Renderer убрал маркеры
        // (только для infantry — у weapon нет pinned/exhausted)
        if (u && state === 'broken' && u.category !== 'carried') {
            State.setUnit(id, 'pinned',    u.pinned);
            State.setUnit(id, 'exhausted', u.exhausted);
        }
        if ((state === 'pinned' || state === 'broken') && State.movementGroup.includes(id)) {
            _setInMovementGroup(id, false);
            State.movementGroup = State.movementGroup.filter(x => x !== id);
            if (State.movementGroup.length === 0) {
                State.movementStackHex = null;
            }
        }
        await sleep(300);
    }
}

// двинувшиеся юниты в targetHex — валидные цели Defensive First Fire
function _movedTargetsInHex(targetHex) {
    const moved = State.moved_movement_group || [];
    return moved
        .map(id => State.units[id])
        .filter(u => isSameHex(u.hex, targetHex));
}

// Выполнить мув с возможным overrideTerrain (UseWoods='forest' / UseRoad='dirtRoad')
async function _executeMove(targetHex, overrideTerrain) {
    const result = Rules.arrangeMovement({
        movementGroup:   State.movementGroup,
        units:           State.units,
        targetHex,
        overrideTerrain,
    });
    if (!result) return;

    _create_splitted_group_in_State(State.movementGroup);
    _finalize_unfinished_previous_MG();
    await _apply_movement_result_in_State_for_all_MG(result, targetHex, overrideTerrain);
    _create_moved_movement_group_in_State();
    _clear_MG_if_all_completed();

    State.mfspent = true;

    // UseWoods — пометить юнитов, что использовали Woods-Road защиту
    if (overrideTerrain === 'forest') {
        Object.keys(result.unitChanges).forEach(id => {
            State.setUnit(id, 'usedWoodsRoad', true);
        });
    }

    // чистим pendingMove и кнопки (если были)
    if (State.pendingMove) {
        State.pendingMove = null;
        UIState.removeButton('UseWoods');
        UIState.removeButton('UseRoad');
    }

    // hex юнитов сменился → Recover eligibility могла появиться/пропасть
    _refreshMGButtons();
}

// Авто-очистка movementGroup если все юниты реально закончили движение
// (mf=0 ещё не значит "конец" — может быть доступен road/leader bonus)
function _clear_MG_if_all_completed() {
    if (!State.movementGroup.every(id => State.units[id].movementCompleted)) return;

    State.movementGroup.forEach(id => _setInMovementGroup(id, false));
    State.movementGroup    = [];
    State.movementStackHex = null;
}

// Применить результат arrangeMovement — per-unit изменения
async function _apply_movement_result_in_State_for_all_MG(result, targetHex, overrideTerrain) {
    const isRoad = Rules._isRoadHex(targetHex, overrideTerrain);
    // 3.3.3: любая трата MF сбрасывает историю огня
    State.fired_from_on_target_in_hex = {};

    Object.entries(result.unitChanges).forEach(([unitId, fields]) => {
        const u = State.units[unitId];
        const fromHex = { col: u.hex.col, row: u.hex.row };   // источник ДО мутации
        const prevMf  = _calc_mf_to_show_in_panel(u, State.movementGroup, State.units);   // панельный MF ДО мутации (с бонусами)
        const cost = Rules.checkCost(targetHex, u.hex, overrideTerrain);
        State.setUnit(unitId, 'mf_spent_in_current_hex', cost);
        State.setUnit(unitId, 'path',              [...u.path, { hex: targetHex, isRoad }]);
        State.setUnit(unitId, 'mf',                fields.mf);
        State.setUnit(unitId, 'hex',               targetHex);
        State.setUnit(unitId, 'leaderBonus',       fields.leaderBonus);
        State.setUnit(unitId, 'roadBonus',         fields.roadBonus);
        State.setUnit(unitId, 'hasStartedMoving',  fields.hasStartedMoving);
        State.setUnit(unitId, 'movementCompleted', fields.movementCompleted);
        const newMf = _calc_mf_to_show_in_panel(u, State.movementGroup, State.units);     // панельный MF ПОСЛЕ мутации (с бонусами)
        gameLog(`unit #${unitId} ${u.type} moved ${fromHex.col}-${fromHex.row} → ${targetHex.col}-${targetHex.row} (mf ${prevMf} → ${newMf})`);

        // Possessed carried едут с possessor'ом
        Object.values(State.units).forEach(w => {
            if (w.category === 'carried' && w.possessorId === unitId) {
                State.setUnit(w.id, 'hex', targetHex);
                State.setUnit(w.id, 'movedThisMPh', true);   // оружие сменило гекс
            }
        });
    });
    _updateHexControl(targetHex);   // A26: Good Order MMC в hex'е без enemy → контроль нашей стороне
    _refreshGroupPanel();           // mf юнитов изменился, hex тоже → пересчитать число над панелью
    _refreshDMAdjacency();          // A3.5: broken-no-DM, оказавшийся рядом с unbroken-врагом, получает DM
    // Out-of-bounds: если targetHex вне scen.playArea — все вошедшие юниты элиминируются.
    if (_isOutOfBounds(targetHex)) {
        for (const unitId of Object.keys(result.unitChanges)) {
            await _eliminateIfOutOfBounds(unitId);
        }
    }

    // Residual FP (правило 3.3.5): если в хексе есть residual counter,
    // все только что вошедшие юниты атакуются одной IFT DR (leader first через _processMC)
    const hexKey     = `${targetHex.col},${targetHex.row}`;
    const residualFP = State.residualFP[hexKey] ?? 0;
    if (residualFP > 0) {
        const enteringUnits = Object.keys(result.unitChanges).map(id => State.units[id]);
        console.log(`[residual trigger] hex=${hexKey} FP=${residualFP} targets=${enteringUnits.map(u=>u.id).join(',')}`);
        const names = enteringUnits.map(u => `#${u.id} ${u.type}`).join(', ');                                    // кто вошёл в гекс
        gameLog(`Residual FP ${residualFP} in hex ${targetHex.col}-${targetHex.row}: attack on ${names}`);
        const changes = Rules.residualAttack(residualFP, enteringUnits, targetHex);
        if (Object.keys(changes).length > 0) {
            await _apply_changes_for_targets(changes);
        }
    }
}

// При движении субсета — отщепить остаток в splitted_group
function _create_splitted_group_in_State(mg) {
    // субсет original_group → отщепляем остаток
    if (State.original_group.length > 1 &&
        mg.every(id => State.original_group.includes(id))) {
        State.splitted_group = State.original_group.filter(id => !mg.includes(id));
        _finalize_zero_mf_in_splitted_group();
        return;
    }
    // субсет splitted_group → ещё дробим
    if (State.splitted_group.length > 1 &&
        mg.every(id => State.splitted_group.includes(id))) {
        State.splitted_group = State.splitted_group.filter(id => !mg.includes(id));
        _finalize_zero_mf_in_splitted_group();
        return;
    }
}

// Юниты в splitted_group, у которых эффективный MF стал 0 (например, squad потерял leaderBonus
// после отделения лидера), не могут двигаться — финализируем их на месте.
function _finalize_zero_mf_in_splitted_group() {
    for (const id of State.splitted_group) {
        const u = State.units[id];
        if (u.movementCompleted) continue;
        const effMf = _calc_mf_to_show_in_panel(u, State.splitted_group, State.units);
        if (effMf <= 0) {
            State.setUnit(id, 'mf', 0);
            State.setUnit(id, 'movementCompleted', true);
            _setInMovementGroup(id, false);
            gameLog(`unit #${id} ${u.type} movement completed — no effective MF left after split`);
        }
    }
}

// Финализировать всех "недвинувшихся" предыдущих (правило 1)
function _finalize_unfinished_previous_MG() {
    // 1) если в mg есть юнит вне moved_movement_group — финализировать мовед
    if (State.moved_movement_group &&
        State.movementGroup.some(id => !State.moved_movement_group.includes(id))) {
        State.moved_movement_group.forEach(id => {
            State.setUnit(id, 'mf', 0);
            State.setUnit(id, 'movementCompleted', true);
            _setInMovementGroup(id, false);
        });
        State.moved_movement_group = null;
    }

    // 2) финализировать всех кто начал движение и не в mg, не в splitted_group
    Object.values(State.units).forEach(u => {
        if (!u.hasStartedMoving)                  return;
        if (u.movementCompleted)                  return;
        if (State.movementGroup.includes(u.id))   return;
        if (State.splitted_group.includes(u.id))  return;
        State.setUnit(u.id, 'mf', 0);
        State.setUnit(u.id, 'movementCompleted', true);
        _setInMovementGroup(u.id, false);
    });
}

// Обновить moved_movement_group до текущей mg (всегда после успешного мува)
function _create_moved_movement_group_in_State() {
    State.moved_movement_group = [...State.movementGroup];
}

// Синхронно ставит/снимает inMovementGroup у юнита И всех его possessed carried
function _setInMovementGroup(unitId, value) {
    State.setUnit(unitId, 'inMovementGroup', value);
    Object.values(State.units).forEach(u => {
        if (u.category === 'carried' && u.possessorId === unitId) {
            State.setUnit(u.id, 'inMovementGroup', value);
        }
    });
}

function _addToMovementGroup(unitId) {
    let unit = State.units[unitId];

    // Клик по carried → редиректим на possessor'а (weapon сам не добавляется в MG,
    // но при добавлении possessor'а подсветится через _setInMovementGroup)
    if (unit?.category === 'carried' && unit.possessorId) {
        unitId = unit.possessorId;
        unit   = State.units[unitId];
    }

    // Если MG пустая — msh семантически неактуален, переустанавливаем на hex текущего клика.
    // Защита от "сироты" msh после путей, где MG опустошается без сброса msh.
    if (!State.movementStackHex || State.movementGroup.length === 0) {
        State.movementStackHex = unit.hex;
    }

    // В MPh движется attacker (interpreter уже отфильтровал phase — сюда доходит только в MPh).
    if (!Rules.checkIfAddingToMovementGroupIsValid(unit, State.movementStackHex, 'attacker', State.movementGroup, State.units)) {
        return;
    }
    if (!State.movementGroup.includes(unitId)) {
        State.movementGroup.push(unitId);              // добавить в массив группы
        gameLog(`unit #${unitId} ${unit.type} (${unit.hex.col}-${unit.hex.row}) added to Move Group`);
        _setInMovementGroup(unitId, true);             // поставить флаг на юнита + его possessed weapons
        _refreshMGButtons();                           // пересчитать кнопки MG (DoubleTime/Assault/Smoke/Drop/Recover)
        State.lastGroupInteracted = 'mg';              // пометить что последний клик был по MG
        _refreshGroupPanel();                          // перерисовать правую панель с новым составом
    }
}

// Централизованно пересчитывает состояние кнопок MG (DoubleTime/AssaultMovement/
// PlaceSmoke/Drop/Recover). Вызывать после любого изменения MG: добавление юнита,
// после мува (hex сменился), после Drop/Recover (possessed weapons изменились).
function _refreshMGButtons() {
    const mg = State.movementGroup;

    if (Rules.checkIfDoubleTimeForMovementGroupIsValid(mg, State.units)) {
        UIState.addButton('DoubleTime', { x: 10, y: 100, label: 'DoubleTime' });
    } else {
        UIState.removeButton('DoubleTime');
    }

    if (Rules.checkIfAssaultMovementForMovementGroupIsValid(mg, State.units)) {
        UIState.addButton('AssaultMovement', { x: 10, y: 140, label: 'AssaultMovement' });
    } else {
        UIState.removeButton('AssaultMovement');
    }

    if (Rules.checkIfPlaceSmokeForMovementGroupIsValid(mg, State.units)) {
        UIState.addButton('PlaceSmoke', { x: 10, y: 260, label: 'PlaceSmoke', text: 'Place Smoke' });
    } else {
        UIState.removeButton('PlaceSmoke');
    }

    if (Rules.checkDropCapability(mg, State.units)) {
        UIState.addButton('Drop', { x: 10, y: 300, label: 'Drop' });
    } else {
        UIState.removeButton('Drop');
    }

    if (Rules.findRecoverCandidate(mg, State.units)) {
        UIState.addButton('Recover', { x: 10, y: 340, label: 'Recover' });
    } else {
        UIState.removeButton('Recover');
    }
}

function _addToFireGroup(unitId) {
    const unit = State.units[unitId];
    // Сторона стреляющих зависит от фазы:
    //   PFPh / AFPh → attacker (prep fire / advancing fire).
    //   MPh  / DFPh → defender (DFF / Final Fire).
    const phase = PhaseManager.getPhase();
    const firingSide = (phase === 'prepFire' || phase === 'advancingFire') ? 'attacker' : 'defender';

    if (!Rules.checkIfAddingToFireGroupIsValid(unit, firingSide, State.fireGroup, State.units)) {
        return;
    }
    if (!State.fireGroup.includes(unitId)) {
        State.fireGroup.push(unitId);                               // добавить в массив группы
        gameLog(`unit #${unitId} ${unit.type} (${unit.hex.col}-${unit.hex.row}) added to Fire Group`);
        State.setUnit(unitId, 'inFireGroup', true);                 // поднять флаг (рендерер нарисует рамку на юните)
        const key = `${unit.hex.col},${unit.hex.row}`;              // ключ hex'а для списка «гексов стрелков»
        if (!State.fireGroupHexesArray.some(h => `${h.col},${h.row}` === key)) {
            State.fireGroupHexesArray.push({ col: unit.hex.col, row: unit.hex.row });   // новый hex в списке стрелков
        }
        State.lastGroupInteracted = 'fg';                           // пометить что последний клик был по FG
        _refreshGroupPanel();                                       // перерисовать правую панель
    }
}

// --- Панель групп (MG/FG) ----------------------------------------------------

// Какую группу показывать (или null если обе пусты).
// Приоритет у последней активной группы; если она пуста — показываем ту, где есть юниты.
function _pickGroupToShow() {
    const mg = State.movementGroup;
    const fg = State.fireGroup;
    if (State.lastGroupInteracted === 'fg' && fg.length) return fg;
    if (State.lastGroupInteracted === 'mg' && mg.length) return mg;
    if (mg.length) return mg;
    if (fg.length) return fg;
    return null;
}

// Собрать layout панели групп из списка id юнитов.
// Возвращает {x, y, w, h, items} — где x/y/w/h это рамка панели на экране,
// а items — [{id, x, y, image}] с абсолютными экранными координатами и ссылкой на картинку.
function _computeGroupPanelLayout(unitIds) {
    // Константы раскладки — локальные, нужны только тут.
    const PANEL_Y            = 250;   // фиксированная вертикаль под кубиками и VP-счётчиками
    const PANEL_RIGHT_MARGIN = 51;    // отступ от правого края экрана
    const PAD_X              = 24;    // внутренний горизонтальный паддинг панели
    const PAD_Y              = 8;     // внутренний вертикальный паддинг панели
    const GAP                = 4;     // зазор между иконками по вертикали

    // Размеры панели: одна иконка по ширине, по высоте — сумма всех иконок с зазорами + паддинги.
    const w = UNIT_IMAGE_SIZE + PAD_X * 2;
    const h = unitIds.length * UNIT_IMAGE_SIZE
            + (unitIds.length - 1) * GAP
            + PAD_Y * 2;

    // Положение самой панели на экране: right-anchored (упираем в правый край с отступом),
    // Y фиксированный.
    const stage = State.uiLayer.getStage();
    const panelX = stage.width() - w - PANEL_RIGHT_MARGIN;
    const panelY = PANEL_Y;

    // Иконки — одна колонка, сразу в абсолютных экранных координатах.
    // Картинку выбираем в зависимости от broken-флага юнита.
    const items = unitIds.map((id, idx) => {
        const u = State.units[id];
        return {
            id,
            x: panelX + PAD_X,
            y: panelY + PAD_Y + idx * (UNIT_IMAGE_SIZE + GAP),
            image: u && u.broken ? u.brokenImage : (u && u.image),
        };
    });

    return { x: panelX, y: panelY, w, h, items };
}

// MF, которое будет показано в панели — гипотетически возможный остаток для стопки.
// Базовый u.mf + лидер-бонус (если в группе есть лидер) + road-бонус (если весь путь
// был по дороге И юнит не использовал Woods-Road опцию). Последний hex в path и есть текущий,
// так что отдельная проверка «на дороге» не нужна.
function _calc_mf_to_show_in_panel(u, mg, units) {
    const leader = Rules.hasLeader(mg, units) ? u.leaderBonus : 0;
    const road   = Rules._all_path_is_road(u.path) && !u.usedWoodsRoad ? u.roadBonus : 0;
    return u.mf + leader + road;
}

// Остаток MF группы = минимум по членам (стопка идёт в темпе самого медленного).
// null если группа пуста.
function _groupMF(mg) {
    if (!mg.length) return null;
    return Math.min(...mg.map(id => _calc_mf_to_show_in_panel(State.units[id], mg, State.units)));
}

// Эффективный вклад одного юнита в групповой FP (без дистанционных множителей).
// Учитывает broken, лидера (0), pinned, SFF/FPF, AFPh halving + Assault Fire.
function _unitFPForPanel(u) {
    if (u.broken) return 0;
    if (u.type === 'leader') return 0;
    let fp = u.pinned ? u.firepower / 2 : (u.firepower || 0);
    if (u.firingStatus === 'FirstFire') fp = fp / 2;
    if (u.firingStatus === 'FinalFire') fp = fp / 2;
    if (PhaseManager.getPhase() === 'advancingFire') {
        fp = fp / 2;
        if (u.underlinedFP && u.type === 'squad') {
            fp = Math.ceil(fp) + 1;
        } else {
            fp = Math.floor(fp);
        }
    }
    return fp;
}

// Групповой FP для панели — сумма эффективных вкладов членов FG.
// Дистанционные множители (PBF/TPBF/long/range cap) не учитываются — цель ещё не выбрана.
function _groupFP(fg) {
    if (!fg.length) return null;
    return fg.reduce((s, id) => s + _unitFPForPanel(State.units[id]), 0);
}

// Снимок иконок всех целей ДО применения эффекта огня. Массив [{id, image}].
function _snapshotTargetsBeforeFireEffect(uids) {
    return uids.map(uid => {
        const u = State.units[uid];
        return { id: uid, image: u.broken ? u.brokenImage : u.image };
    });
}

// Снимок иконок всех целей ПОСЛЕ эффекта. Массив [{id, image, kia, pinned, wounded}].
// Для KIA юнит уже удалён → берём картинку из beforeSnapshot и помечаем kia=true.
function _snapshotTargetsAfterFireEffect(uids, beforeSnapshot) {
    return uids.map(uid => {
        const u = State.units[uid];
        if (!u) {
            const before = beforeSnapshot.find(entry => entry.id === uid);
            return { id: uid, image: before ? before.image : null, kia: true, pinned: false, wounded: false };
        }
        return { id: uid, image: u.broken ? u.brokenImage : u.image, kia: false, pinned: !!u.pinned, wounded: !!u.wounded };
    });
}

// Склеивает два снимка в payload панели: [{id, beforeImage, after}].
function _createTargetPanel(beforeSnapshot, afterSnapshot) {
    return beforeSnapshot.map(targetBefore => {
        const targetAfter = afterSnapshot.find(candidate => candidate.id === targetBefore.id);
        return {
            id:          targetBefore.id,
            beforeImage: targetBefore.image,
            after:       targetAfter,
        };
    });
}

// Главная точка: решить что показать, собрать layout, добавить MF-число и уведомить UI.
function _refreshGroupPanel() {
    const unitIds = _pickGroupToShow();
    if (!unitIds) { UIState.hideGroupPanel(); return; }
    const layout = _computeGroupPanelLayout(unitIds);
    // MF — только для MG, FP — только для FG.
    if (unitIds === State.movementGroup) {
        layout.mf = _groupMF(unitIds);
    } else if (unitIds === State.fireGroup) {
        layout.fp = _groupFP(unitIds);
    }
    UIState.showGroupPanel(layout);
}


export const Engine = {

  handlers,   // прямой доступ к обработчикам (используется в interpretDblClickEvent)

  // Получаем команду от Interpreter и выполняем нужный handler
  execute(command) {  // command → { name: 'MOVE_TO' ctx: { unitId: ..., pos: ... } }
    
    const handler = handlers[command.name];   // достаём обработчик по имени команды
    const ctx = command.ctx;                     // и контекст (вся остальная информация)
    if (!handler) {
      return;
    }
    handler(ctx);                         // вызываем, передаём всю команду
 
  }
}