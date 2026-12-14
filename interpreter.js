import { Engine } from './engine.js'
import { State } from './state.js'
import { PhaseManager } from './phase_manager.js'
import { pixelToHex, isSameHex } from './hexUtils.js'
import { UIState } from './uiState.js'
import { gameLog } from './gameLog.js'


function createContext(e) {

    const unitId      = e.target.getAttr('unitId');                   // id юнита из события
    const buttonLabel = e.target.getParent()?.getAttr('buttonLabel'); // label кнопки UI (атрибут на группе)
    const button      = e.evt.button;                                 // кнопка мыши: 0=left, 2=right
    const shiftKey    = e.evt.shiftKey;                               // зажат ли шифт
    // ccPanel — клик по юниту в CC-панели (uiLayer), а не по юниту на поле.
    const ccPanel     = e.target.getParent()?.getAttr('ccPanel') === true;
    // transferPanel — клик по элементу transfer-панели (RPh, uiLayer).
    const transferPanel = e.target.getParent()?.getAttr('transferPanel') === true;
    // Юнит, по которому пришёл клик (если это юнит).
    const clickedUnit = State.units[unitId];

    // Клик = в область setup-панели, если:
    //   - прямо по фону-подложке (Konva.Rect name='setupPanel'), ИЛИ
    //   - по пул-юниту, который НЕ в выделении (стоит в панели, не липнет к курсору).
    let clickedSetupPanel = false;
    if (e.target.name() === 'setupPanel') {
        clickedSetupPanel = true;
    } else if (clickedUnit?.inSetupPool && !State.setupSelectedUnits.includes(unitId)) {
        clickedSetupPanel = true;
    }
    // мировые координаты клика (учитываем сдвиг stage от скроллинга WASD)
    const stage       = e.target.getStage();
    const raw         = stage.getPointerPosition();
    const pos         = { x: raw.x - stage.x(), y: raw.y - stage.y() };

    return { unitId, buttonLabel, button, shiftKey, pos, ccPanel, transferPanel, clickedSetupPanel };
}

// ---------------------------------------------------------------------------
// Проверка одной группы — все условия должны пройти (AND)
// ---------------------------------------------------------------------------
function checkGroup(group, ctx, cmd) {
  for (const [name, check] of Object.entries(group)) { // Ключ: name, Значение: check
    if (!check(ctx)) {
      return false;
    }
  }
  return true;
}

// Правило срабатывает если выполнена хотя бы одна группа (OR)
export function matchRule(rule, ctx) {
  const ok = rule.requiresAny.some(g => checkGroup(g, ctx, rule.name));
  return ok;
}


const RULES = [

    {
        requiresAny: [
            { isButton: ctx => ctx.buttonLabel === 'NextPhase' }
        ],
        name: 'NextPhase'
    },
    // Setup: кнопка RollDice (появляется у стороны с diceRoll).
    { requiresAny: [{ leftClick: c=>c.button!==2, clickedBtn: c=>c.buttonLabel==='RollDice' }], name: 'RollDice' },
    // Setup: кнопка EndSetupSide (появляется когда пул пустой).
    { requiresAny: [{ leftClick: c=>c.button!==2, clickedBtn: c=>c.buttonLabel==='EndSetupSide' }], name: 'EndSetupSide' },
    // Setup: клик по фону панели при выбранном юните на карте → вернуть в пул.
    {
        requiresAny: [{
            phaseIsSetup: ()=>PhaseManager.getPhase()==='setup',
            leftClick:    c=>c.button!==2,
            onPanel:      c=>c.clickedSetupPanel,
            notUnit:      c=>c.unitId === undefined,
            hasSelOnMap:  ()=>State.setupSelectedUnits.length > 0 && State.units[State.setupSelectedUnits[0]].inSetupPool === false,
        }],
        name: 'SetupReturnToPool'
    },
    // Setup: выбрано оружие + клик по своей пехоте на карте → прикрепить (установить possessorId).
    {
        requiresAny: [{
            phaseIsSetup: ()=>PhaseManager.getPhase()==='setup',
            leftClick:    c=>c.button!==2,
            hasUnit:      c=>c.unitId !== undefined,
            isOwnOnMap:   c=>State.units[c.unitId]?.category === 'infantry'
                          && State.units[c.unitId]?.side === State.setupSide
                          && State.units[c.unitId]?.hex,
            selWeapon:    ()=>State.setupSelectedUnits.length === 1
                          && State.units[State.setupSelectedUnits[0]]?.category === 'carried',
        }],
        name: 'SetupAttachWeapon'
    },
    // Setup: клик по гексу при выбранном юните — поставить (из пула) или перенести (с карты).
    // Выше SetupToggleSelect, чтобы при выбранном юните клик по чужому гексу не переключал выделение.
    // notSelected: клик по самой sticky-ноде (2-й клик dblclick'а) не должен ставить юнит.
    {
        requiresAny: [{
            phaseIsSetup: ()=>PhaseManager.getPhase()==='setup',
            leftClick:    c=>c.button!==2,
            notPanel:     c=>!c.clickedSetupPanel,
            notSelected:  c=>!State.setupSelectedUnits.includes(c.unitId),
            hasSelected:  ()=>State.setupSelectedUnits.length > 0,
        }],
        name: 'SetupPlaceOrMoveOnHex'
    },
    // Setup: клик по own-юниту (на карте или в панели) при отсутствии выбора → выбрать его.
    {
        requiresAny: [{
            phaseIsSetup: ()=>PhaseManager.getPhase()==='setup',
            leftClick:    c=>c.button!==2,
            hasUnit:      c=>c.unitId !== undefined,
            ownSide:      c=>State.units[c.unitId]?.side === State.setupSide,
        }],
        name: 'SetupToggleSelect'
    },
    {
        requiresAny: [{ leftClick: c => c.button !== 2, clickedBtn: c => c.buttonLabel === 'Save' }],
        name: 'Save'
    },
    {
        requiresAny: [{ leftClick: c => c.button !== 2, clickedBtn: c => c.buttonLabel === 'Load' }],
        name: 'Load'
    },
    {
        // Отладка: мгновенная расстановка на конец сетапа.
        requiresAny: [{ leftClick: c => c.button !== 2, clickedBtn: c => c.buttonLabel === 'DebugSetup' }],
        name: 'DebugSetup'
    },
    {
        requiresAny: [
            { isButton: ctx => ctx.buttonLabel === 'DoubleTime' }
        ],
        name: 'DoubleTime'
    },
    {
        requiresAny: [
            { isButton: ctx => ctx.buttonLabel === 'AssaultMovement' }
        ],
        name: 'AssaultMovement'
    },
    {
        requiresAny: [
            { isButton: ctx => ctx.buttonLabel === 'PlaceSmoke' }
        ],
        name: 'PlaceSmoke'
    },
    {
        requiresAny: [
            { isButton: ctx => ctx.buttonLabel === 'Drop' }
        ],
        name: 'Drop'
    },
    {
        requiresAny: [
            { isButton: ctx => ctx.buttonLabel === 'Recover' }
        ],
        name: 'Recover'
    },
    {
        requiresAny: [
            { isButton: ctx => ctx.buttonLabel === 'Drop' }
        ],
        name: 'Drop'
    },
    {
        requiresAny: [
            { isButton: ctx => ctx.buttonLabel === 'UseWoods' }
        ],
        name: 'UseWoods'
    },
    {
        requiresAny: [
            { isButton: ctx => ctx.buttonLabel === 'UseRoad' }
        ],
        name: 'UseRoad'
    },

    {
        requiresAny: [
            {
                phaseIsMovement:       ()  => PhaseManager.getPhase() === 'movement',
                noShift:               ctx => !ctx.shiftKey,
                leftClick:             ctx => ctx.button !== 2,
                hasUnit:               ctx => ctx.unitId !== undefined,
                clickedSideIsAttacker: ctx => State.units[ctx.unitId].side === 'attacker',
                movingGroupIsEmpty:    ()  => State.movementGroup.length === 0,
                fireGroupIsEmpty:      ()  => State.fireGroup.length === 0,
            },
            {
                phaseIsMovement:       ()  => PhaseManager.getPhase() === 'movement',
                shift:                 ctx => ctx.shiftKey,
                leftClick:             ctx => ctx.button !== 2,
                hasUnit:               ctx => ctx.unitId !== undefined,
                clickedSideIsAttacker: ctx => State.units[ctx.unitId].side === 'attacker',
                movingGroupIsNotEmpty: ()  => State.movementGroup.length > 0,
                fireGroupIsEmpty:      ()  => State.fireGroup.length === 0,
            }
        ],
        name: 'addToMovingGroup'
    },
    {
        requiresAny: [
            // MPh: defender добавляется в FG для DFF
            {
                phaseIsMovement:       ()  => PhaseManager.getPhase() === 'movement',
                leftClick:             ctx => ctx.button !== 2,
                hasUnit:               ctx => ctx.unitId !== undefined,
                clickedSideIsDefender: ctx => State.units[ctx.unitId].side === 'defender',
                fireGroupIsEmpty:      ()  => State.fireGroup.length === 0,
                mfspent:               ()  => State.mfspent,
            },
            {
                phaseIsMovement:       ()  => PhaseManager.getPhase() === 'movement',
                shift:                 ctx => ctx.shiftKey,
                leftClick:             ctx => ctx.button !== 2,
                hasUnit:               ctx => ctx.unitId !== undefined,
                clickedSideIsDefender: ctx => State.units[ctx.unitId].side === 'defender',
                fireGroupIsNotEmpty:   ()  => State.fireGroup.length > 0,
            },
            // PFPh: attacker добавляется в FG для prep fire
            {
                phaseIsPrepFire:       ()  => PhaseManager.getPhase() === 'prepFire',
                leftClick:             ctx => ctx.button !== 2,
                hasUnit:               ctx => ctx.unitId !== undefined,
                clickedSideIsAttacker: ctx => State.units[ctx.unitId].side === 'attacker',
                fireGroupIsEmpty:      ()  => State.fireGroup.length === 0,
            },
            {
                phaseIsPrepFire:       ()  => PhaseManager.getPhase() === 'prepFire',
                shift:                 ctx => ctx.shiftKey,
                leftClick:             ctx => ctx.button !== 2,
                hasUnit:               ctx => ctx.unitId !== undefined,
                clickedSideIsAttacker: ctx => State.units[ctx.unitId].side === 'attacker',
                fireGroupIsNotEmpty:   ()  => State.fireGroup.length > 0,
            },
            // DFPh: defender добавляется в FG для Final Fire
            {
                phaseIsDefensiveFire:  ()  => PhaseManager.getPhase() === 'defensiveFire',
                leftClick:             ctx => ctx.button !== 2,
                hasUnit:               ctx => ctx.unitId !== undefined,
                clickedSideIsDefender: ctx => State.units[ctx.unitId].side === 'defender',
                fireGroupIsEmpty:      ()  => State.fireGroup.length === 0,
            },
            {
                phaseIsDefensiveFire:  ()  => PhaseManager.getPhase() === 'defensiveFire',
                shift:                 ctx => ctx.shiftKey,
                leftClick:             ctx => ctx.button !== 2,
                hasUnit:               ctx => ctx.unitId !== undefined,
                clickedSideIsDefender: ctx => State.units[ctx.unitId].side === 'defender',
                fireGroupIsNotEmpty:   ()  => State.fireGroup.length > 0,
            },
            // AFPh: attacker добавляется в FG для Advancing Fire
            {
                phaseIsAdvancingFire:  ()  => PhaseManager.getPhase() === 'advancingFire',
                leftClick:             ctx => ctx.button !== 2,
                hasUnit:               ctx => ctx.unitId !== undefined,
                clickedSideIsAttacker: ctx => State.units[ctx.unitId].side === 'attacker',
                fireGroupIsEmpty:      ()  => State.fireGroup.length === 0,
            },
            {
                phaseIsAdvancingFire:  ()  => PhaseManager.getPhase() === 'advancingFire',
                shift:                 ctx => ctx.shiftKey,
                leftClick:             ctx => ctx.button !== 2,
                hasUnit:               ctx => ctx.unitId !== undefined,
                clickedSideIsAttacker: ctx => State.units[ctx.unitId].side === 'attacker',
                fireGroupIsNotEmpty:   ()  => State.fireGroup.length > 0,
            }
        ],
        name: 'addToFireGroup'
    },
    {
        requiresAny: [{
            pendingSmoke: () => State.pendingSmoke,
            leftClick:    ctx => ctx.button !== 2,
        }],
        name: 'PlaceSmokeTarget'
    },
    {
        requiresAny: [
            {
                noShift:               ctx => !ctx.shiftKey,
                leftClick:             ctx => ctx.button !== 2,
                noFireGroup:           () => State.fireGroup.length === 0,
                movingGroupIsnotEmpty: () => State.movementGroup.length > 0,
                // Клик по юниту, стоящему в origin-hex-е MG — считаем попыткой выбрать юнит, а не «откат».
                // Войти обратно в origin можно, но клик должен быть мимо картинки юнита.
                noBackstepOnUnit: ctx => {
                    if (ctx.unitId === undefined) return true;
                    const origin = State.movementStackHex;
                    if (!origin) return true;
                    const clickedHex = State.units[ctx.unitId].hex;
                    return !(clickedHex.col === origin.col && clickedHex.row === origin.row);
                },
            }
        ],
        name: 'MOVE'
    },
    {   requiresAny: [
            // MPh: target = attacker (DFF)
            {
                phaseIsMovement:       ()  => PhaseManager.getPhase() === 'movement',
                noShift:               ctx => !ctx.shiftKey,
                leftClick:             ctx => ctx.button !== 2,
                fireGroupIsNotEmpty:   ()  => State.fireGroup.length > 0,
                hasUnit:               ctx => ctx.unitId !== undefined,
                clickedSideIsAttacker: ctx => State.units[ctx.unitId].side === 'attacker',
            },
            // PFPh: target = defender (prep fire)
            {
                phaseIsPrepFire:       ()  => PhaseManager.getPhase() === 'prepFire',
                noShift:               ctx => !ctx.shiftKey,
                leftClick:             ctx => ctx.button !== 2,
                fireGroupIsNotEmpty:   ()  => State.fireGroup.length > 0,
                hasUnit:               ctx => ctx.unitId !== undefined,
                clickedSideIsDefender: ctx => State.units[ctx.unitId].side === 'defender',
            },
            // DFPh: target = attacker (Final Fire)
            {
                phaseIsDefensiveFire:  ()  => PhaseManager.getPhase() === 'defensiveFire',
                noShift:               ctx => !ctx.shiftKey,
                leftClick:             ctx => ctx.button !== 2,
                fireGroupIsNotEmpty:   ()  => State.fireGroup.length > 0,
                hasUnit:               ctx => ctx.unitId !== undefined,
                clickedSideIsAttacker: ctx => State.units[ctx.unitId].side === 'attacker',
            },
            // AFPh: target = defender (Advancing Fire)
            {
                phaseIsAdvancingFire:  ()  => PhaseManager.getPhase() === 'advancingFire',
                noShift:               ctx => !ctx.shiftKey,
                leftClick:             ctx => ctx.button !== 2,
                fireGroupIsNotEmpty:   ()  => State.fireGroup.length > 0,
                hasUnit:               ctx => ctx.unitId !== undefined,
                clickedSideIsDefender: ctx => State.units[ctx.unitId].side === 'defender',
            }
        ],
        name: 'Fire'
    },
    // RtPh: клик по must-rout юниту → выбор для раута
    {
        requiresAny: [{
            phaseIsRout:     ()  => PhaseManager.getPhase() === 'rout',
            leftClick:       ctx => ctx.button !== 2,
            hasUnit:         ctx => ctx.unitId !== undefined,
            // Обязан раутиться или может раутиться добровольно (сломан и под DM).
            clickedRouter:   ctx => {
                const u = State.units[ctx.unitId];
                return u.mustRout === true || u.canRoutVoluntarily === true
                    || (u.routComputed === true && u.mf < 6);   // отложенный по ESC, можно продолжить
            },
            noActiveRouter:  ()  => State.routingUnit === null,   // нельзя переключаться пока текущий не EndRout
            attackerFirst:   ctx => {                             // ASL 3.6: attacker-mustRout юниты рутятся первыми
                if (State.units[ctx.unitId].side === 'attacker') return true;
                return !Object.values(State.units).some(u => u.side === 'attacker' && (u.mustRout || u.canRoutVoluntarily)
                    && !(u.routComputed === true && u.mf < 6));   // отложенные не задерживают защитника
            },
        }],
        name: 'SelectRouter'
    },
    // RtPh: Shift+клик на unpinned leader'е в хексе router'а → toggle escort.
    {
        requiresAny: [{
            phaseIsRout:      ()  => PhaseManager.getPhase() === 'rout',
            leftClick:        ctx => ctx.button !== 2,
            shiftHeld:        ctx => ctx.shiftKey,
            hasUnit:          ctx => ctx.unitId !== undefined,
            activeRouter:     ()  => State.routingUnit !== null,
            clickedLeader:    ctx => State.units[ctx.unitId].type === 'leader',
            leaderUnpinned:   ctx => !State.units[ctx.unitId].pinned,
            leaderInRouterHex: ctx => {
                const l = State.units[ctx.unitId];
                const r = State.units[State.routingUnit];
                return r && isSameHex(l.hex, r.hex);
            },
        }],
        name: 'EscortWithLeader'
    },
    // RtPh: клик по одному из подсвеченных shelter-хексов → выбор destination.
    // ДОЛЖНО идти перед RoutMove — иначе клик по shelter'у будет обработан как мув.
    {
        requiresAny: [{
            phaseIsRout:    ()  => PhaseManager.getPhase() === 'rout',
            leftClick:      ctx => ctx.button !== 2,
            hasRoutingUnit: ()  => State.routingUnit !== null,
            noChosenShelter: () => !State.units[State.routingUnit]?.chosenShelter,
            clickedShelter: ctx => {
                const u = State.units[State.routingUnit];
                if (!u?.shelterHexes?.length) return false;
                const h = pixelToHex(ctx.pos.x, ctx.pos.y);
                return u.shelterHexes.some(s => isSameHex(s, h));
            },
        }],
        name: 'PickShelter'
    },
    // RtPh: клик по кнопке EndRout → финализация с elimination-check.
    {
        requiresAny: [{
            phaseIsRout:          ()  => PhaseManager.getPhase() === 'rout',
            leftClick:            ctx => ctx.button !== 2,
            clickedEndRoutButton: ctx => ctx.buttonLabel === 'EndRout',
        }],
        name: 'EndRout'
    },
    {
        // RtPh: отказ от добровольного раута текущей стороны.
        requiresAny: [{ leftClick: c => c.button !== 2, clickedBtn: c => c.buttonLabel === 'SkipVoluntaryRout' }],
        name: 'SkipVoluntaryRout'
    },
    // RtPh: клик по кнопке LowCrawl → arm mode, следующий RoutMove работает по LC правилам.
    {
        requiresAny: [{
            phaseIsRout:           ()  => PhaseManager.getPhase() === 'rout',
            leftClick:             ctx => ctx.button !== 2,
            clickedLowCrawlButton: ctx => ctx.buttonLabel === 'LowCrawl',
        }],
        name: 'ArmLowCrawl'
    },
    // RtPh: клик по hex'у (когда есть активный router и выбран destination или free-rout).
    {
        requiresAny: [{
            phaseIsRout:   ()  => PhaseManager.getPhase() === 'rout',
            leftClick:     ctx => ctx.button !== 2,
            routingActive: ()  => State.routingUnit !== null,
            readyToMove:   ()  => {
                const u = State.units[State.routingUnit];
                return u?.chosenShelter || !u?.shelterHexes?.length;   // destination выбран ИЛИ free-rout mode
            },
        }],
        name: 'RoutMove'
    },
    // APh: клик по attacker юниту → выбрать для advance. Срабатывает только когда ничего не выбрано
    // (чтобы при уже выбранном юните клик по хексу/другому юниту шёл в Advance; переключение — через Escape).
    {
        requiresAny: [{
            phaseIsAdvance:   ()  => PhaseManager.getPhase() === 'advance',
            leftClick:        ctx => ctx.button !== 2,
            hasUnit:          ctx => ctx.unitId !== undefined,
            ownSide:          ctx => State.units[ctx.unitId].side === 'attacker',
            nothingSelected:  ()  => State.advanceSelected === null,
        }],
        name: 'SelectForAdvance'
    },
    // APh: клик по hex'у (когда есть selected) → advance туда.
    {
        requiresAny: [{
            phaseIsAdvance: ()  => PhaseManager.getPhase() === 'advance',
            leftClick:      ctx => ctx.button !== 2,
            hasSelected:    ()  => State.advanceSelected !== null,
        }],
        name: 'Advance'
    },
    // CCPh: клик на CC-хекс (красный) → выбрать его для разрешения.
    {
        requiresAny: [{
            phaseIsCC:    ()  => PhaseManager.getPhase() === 'closeCombat',
            leftClick:    ctx => ctx.button !== 2,
            notPanel:     ctx => !ctx.ccPanel,
            notButton:    ctx => ctx.buttonLabel === undefined,
        }],
        name: 'SelectCCHex'
    },
    // CCPh: клик по юниту в CC-панели → toggle selection.
    {
        requiresAny: [{
            phaseIsCC:    ()  => PhaseManager.getPhase() === 'closeCombat',
            leftClick:    ctx => ctx.button !== 2,
            ccPanel:      ctx => ctx.ccPanel,
            hasUnit:      ctx => ctx.unitId !== undefined,
            notAmbushPending: () => !State.ambushPending,
        }],
        name: 'CCToggleUnit'
    },
    // CCPh: кнопка Confirm (ex-ConfirmCCAttack) → зафиксировать текущий выбор как одну атаку.
    {
        requiresAny: [{
            phaseIsCC:  ()  => PhaseManager.getPhase() === 'closeCombat',
            leftClick:  ctx => ctx.button !== 2,
            clickedBtn: ctx => ctx.buttonLabel === 'Confirm',
        }],
        name: 'Confirm'
    },
    // CCPh: кнопка StartDefenderCC → ручной переход в defender declare (attacker закончил не всеми).
    {
        requiresAny: [{
            phaseIsCC:  ()  => PhaseManager.getPhase() === 'closeCombat',
            leftClick:  ctx => ctx.button !== 2,
            clickedBtn: ctx => ctx.buttonLabel === 'StartDefenderCC',
        }],
        name: 'StartDefenderCC'
    },
    // CCPh: кнопка ConfirmCCDefend → фиксировать выбор как одну defender-атаку.
    {
        requiresAny: [{
            phaseIsCC:  ()  => PhaseManager.getPhase() === 'closeCombat',
            leftClick:  ctx => ctx.button !== 2,
            clickedBtn: ctx => ctx.buttonLabel === 'ConfirmCCDefend',
        }],
        name: 'ConfirmCCDefend'
    },
    // CCPh: кнопка StartCC → расчёт всех атак + apply simultaneous (unified non-ambush и ambush).
    {
        requiresAny: [{
            phaseIsCC:  ()  => PhaseManager.getPhase() === 'closeCombat',
            leftClick:  ctx => ctx.button !== 2,
            clickedBtn: ctx => ctx.buttonLabel === 'StartCC',
        }],
        name: 'StartCC'
    },
    // CCPh: кнопка RollAmbush → проверка засады перед объявлением атак.
    {
        requiresAny: [{
            phaseIsCC:  ()  => PhaseManager.getPhase() === 'closeCombat',
            leftClick:  ctx => ctx.button !== 2,
            clickedBtn: ctx => ctx.buttonLabel === 'RollAmbush',
        }],
        name: 'RollAmbush'
    },
    // RPh Transfer: кнопка EndAttackerTransfer → переход в defender transfer.
    {
        requiresAny: [{
            phaseIsRally: () => PhaseManager.getPhase() === 'rally',
            leftClick:    ctx => ctx.button !== 2,
            clickedBtn:   ctx => ctx.buttonLabel === 'EndAttackerTransfer',
        }],
        name: 'EndAttackerTransfer'
    },
    // RPh Transfer: кнопка EndDefenderTransfer → переход в Self-Rally подфазу.
    {
        requiresAny: [{
            phaseIsRally: () => PhaseManager.getPhase() === 'rally',
            leftClick:    ctx => ctx.button !== 2,
            clickedBtn:   ctx => ctx.buttonLabel === 'EndDefenderTransfer',
        }],
        name: 'EndDefenderTransfer'
    },
    // RPh Transfer: клик по элементу transfer-панели (weapon или infantry).
    {
        requiresAny: [{
            phaseIsRally:       () => PhaseManager.getPhase() === 'rally',
            subPhaseIsTransfer: () => State.rallySubPhase === 'transfer',
            leftClick:          ctx => ctx.button !== 2,
            transferPanel:      ctx => ctx.transferPanel,
            hasUnit:            ctx => ctx.unitId !== undefined,
        }],
        name: 'TransferPanelClick'
    },
    // RPh Transfer: клик по гексу или юниту на карте — открыть transfer-панель для этого гекса.
    {
        requiresAny: [{
            phaseIsRally:       () => PhaseManager.getPhase() === 'rally',
            subPhaseIsTransfer: () => State.rallySubPhase === 'transfer',
            leftClick:          ctx => ctx.button !== 2,
            notPanel:           ctx => !ctx.transferPanel,
            notButton:          ctx => ctx.buttonLabel === undefined,
        }],
        name: 'SelectTransferHex'
    },

    // RPh Recovery: кнопка EndAttackerRecovery → переход в defender-полу-фазу recovery.
    {
        requiresAny: [{
            phaseIsRally: () => PhaseManager.getPhase() === 'rally',
            leftClick:    ctx => ctx.button !== 2,
            clickedBtn:   ctx => ctx.buttonLabel === 'EndAttackerRecovery',
        }],
        name: 'EndAttackerRecovery'
    },
    // RPh Recovery: кнопка EndDefenderRecovery → переход в Transfer-подфазу.
    {
        requiresAny: [{
            phaseIsRally: () => PhaseManager.getPhase() === 'rally',
            leftClick:    ctx => ctx.button !== 2,
            clickedBtn:   ctx => ctx.buttonLabel === 'EndDefenderRecovery',
        }],
        name: 'EndDefenderRecovery'
    },
    // RPh Recovery: кнопка RecoveryAttempt → перебор eligible юнитов в выбранном гексе.
    {
        requiresAny: [{
            phaseIsRally: () => PhaseManager.getPhase() === 'rally',
            leftClick:    ctx => ctx.button !== 2,
            clickedBtn:   ctx => ctx.buttonLabel === 'RecoveryAttempt',
        }],
        name: 'RecoveryAttempt'
    },
    // RPh Recovery: клик по гексу с eligible-оружием → выбрать этот гекс для попытки.
    {
        requiresAny: [{
            phaseIsRally:       () => PhaseManager.getPhase() === 'rally',
            subPhaseIsRecovery: () => State.rallySubPhase === 'recovery',
            leftClick:          ctx => ctx.button !== 2,
            notButton:          ctx => ctx.buttonLabel === undefined,
        }],
        name: 'SelectRecoveryHex'
    },

    // RPh Repair: кнопка EndAttackerRepair → переход в defender-полу-фазу repair.
    {
        requiresAny: [{
            phaseIsRally: () => PhaseManager.getPhase() === 'rally',
            leftClick:    ctx => ctx.button !== 2,
            clickedBtn:   ctx => ctx.buttonLabel === 'EndAttackerRepair',
        }],
        name: 'EndAttackerRepair'
    },
    // RPh Repair: кнопка EndDefenderRepair → переход в Transfer-подфазу.
    {
        requiresAny: [{
            phaseIsRally: () => PhaseManager.getPhase() === 'rally',
            leftClick:    ctx => ctx.button !== 2,
            clickedBtn:   ctx => ctx.buttonLabel === 'EndDefenderRepair',
        }],
        name: 'EndDefenderRepair'
    },
    // RPh Repair: кнопка RepairAttempt → попытка ремонта всех eligible-weapons в выбранном гексе.
    {
        requiresAny: [{
            phaseIsRally: () => PhaseManager.getPhase() === 'rally',
            leftClick:    ctx => ctx.button !== 2,
            clickedBtn:   ctx => ctx.buttonLabel === 'RepairAttempt',
        }],
        name: 'RepairAttempt'
    },
    // RPh Repair: клик по гексу с eligible-broken оружием → выбрать hex для попытки.
    {
        requiresAny: [{
            phaseIsRally:     () => PhaseManager.getPhase() === 'rally',
            subPhaseIsRepair: () => State.rallySubPhase === 'repair',
            leftClick:        ctx => ctx.button !== 2,
            notButton:        ctx => ctx.buttonLabel === undefined,
        }],
        name: 'SelectRepairHex'
    },

    // RPh SelfRally: кнопки под-фазы + attempt.
    { requiresAny: [{ phaseIsRally: ()=>PhaseManager.getPhase()==='rally', leftClick: c=>c.button!==2, clickedBtn: c=>c.buttonLabel==='EndAttackerSelfRally' }], name: 'EndAttackerSelfRally' },
    { requiresAny: [{ phaseIsRally: ()=>PhaseManager.getPhase()==='rally', leftClick: c=>c.button!==2, clickedBtn: c=>c.buttonLabel==='EndDefenderSelfRally' }], name: 'EndDefenderSelfRally' },
    { requiresAny: [{ phaseIsRally: ()=>PhaseManager.getPhase()==='rally', leftClick: c=>c.button!==2, clickedBtn: c=>c.buttonLabel==='SelfRallyAttempt' }], name: 'SelfRallyAttempt' },

    // RPh SelfRally: клик по highlighted юниту → выбрать его для попытки.
    {
        requiresAny: [{
            phaseIsRally:        () => PhaseManager.getPhase() === 'rally',
            subPhaseIsSelfRally: () => State.rallySubPhase === 'selfRally',
            leftClick:           ctx => ctx.button !== 2,
            hasUnit:             ctx => ctx.unitId !== undefined,
            isHighlighted:       ctx => State.units[ctx.unitId]?.selfRallyHighlight,
        }],
        name: 'SelectSelfRallyUnit'
    },

    // RPh UnitRally: кнопки под-фазы + attempt.
    { requiresAny: [{ phaseIsRally: ()=>PhaseManager.getPhase()==='rally', leftClick: c=>c.button!==2, clickedBtn: c=>c.buttonLabel==='EndAttackerUnitRally' }], name: 'EndAttackerUnitRally' },
    { requiresAny: [{ phaseIsRally: ()=>PhaseManager.getPhase()==='rally', leftClick: c=>c.button!==2, clickedBtn: c=>c.buttonLabel==='EndDefenderUnitRally' }], name: 'EndDefenderUnitRally' },
    { requiresAny: [{ phaseIsRally: ()=>PhaseManager.getPhase()==='rally', leftClick: c=>c.button!==2, clickedBtn: c=>c.buttonLabel==='UnitRallyAttempt' }], name: 'UnitRallyAttempt' },

    // RPh UnitRally: клик по highlighted юниту → выбрать его для попытки.
    {
        requiresAny: [{
            phaseIsRally:        () => PhaseManager.getPhase() === 'rally',
            subPhaseIsUnitRally: () => State.rallySubPhase === 'unitRally',
            leftClick:           ctx => ctx.button !== 2,
            hasUnit:             ctx => ctx.unitId !== undefined,
            isHighlighted:       ctx => State.units[ctx.unitId]?.unitRallyHighlight,
        }],
        name: 'SelectUnitRallyUnit'
    },

    // RPh DM-Removal: клик по подсвеченному DM-юниту → opt-keep (DM остаётся).
    {
        requiresAny: [{
            phaseIsRally:        () => PhaseManager.getPhase() === 'rally',
            subPhaseIsDmRemoval: () => State.rallySubPhase === 'dmRemoval',
            leftClick:           ctx => ctx.button !== 2,
            hasUnit:             ctx => ctx.unitId !== undefined,
            isHighlighted:       ctx => State.units[ctx.unitId]?.dmRemovalHighlight,
        }],
        name: 'ToggleKeepDM'
    },

]

// Правила для клавиатуры
const KEY_RULES = [
  { match: ({ key }) => key === 'Escape', name: 'DESELECT_ALL' },
  // Пробел = кнопка NEXT PHASE: только пока кнопка на экране; удержание клавиши не считается.
  { match: ({ key, repeat }) => key === ' ' && !repeat && UIState.buttons.NextPhase !== undefined, name: 'NextPhase' },
];

export function interpretEvent(e) {

    const ctx = createContext(e);
    //console.log('[click] ctx=', ctx);

    const rule = RULES.find(r => matchRule(r, ctx));  // первое подошедшее правило
    console.log('[click] matched rule:', rule?.name ?? 'NONE');
    if (!rule) {
        // Диагностика частых "немых" отказов: клик по чужому юниту в MPh.
        if (PhaseManager.getPhase() === 'movement' && ctx.unitId) {
            const u = State.units[ctx.unitId];
            if (u && u.side !== 'attacker') {
                console.log(`Не можем двигаться этим юнитом - чужая сторона (${u.side}, ждём attacker)`);
                gameLog(`unit #${u.id} ${u.type} cannot be added to Move Group — in MPh only Attacker can move`);
            }
        }
        return;
    }

    UIState.clearLOS();   // любое сработавшее правило — результативный клик, старые LoS не нужны
    Engine.execute({ name: rule.name, ctx:ctx }); // → { name: 'SELECT_UNIT', unitId: ..., pos: ... }
}

// Dbl-клик по юниту на карте: группируем всех соседей гекса в MG (MPh) или FG (фазы огня).
// В остальных фазах — ничего. По пустому месту или кнопке — ничего.
export function interpretDblClickEvent(e) {
    const unitId = e.target.getAttr('unitId');
    if (!unitId) return;
    const u = State.units[unitId];
    if (!u) return;
    // В setup пул-юниты имеют hex=null — им dblclick нужен; в остальных фазах юнит без hex не ожидается.
    const phase = PhaseManager.getPhase();
    if (phase === 'movement') {
        // Attacker — свой MG; Defender — DFF (fireGroup для defensive first fire).
        if (u.side === 'attacker')      Engine.handlers.dblClickAddingToMovingGroup(u);
        else if (u.side === 'defender') Engine.handlers.dblClickAddingToFireGroup(u);
    } else if (phase === 'prepFire' || phase === 'defensiveFire' || phase === 'advancingFire') {
        Engine.handlers.dblClickAddingToFireGroup(u);
    } else if (phase === 'setup') {
        Engine.handlers.dblClickSetupSelect(u);
    }
}

// Групповой выбор через lasso: прошли по hex'ам прямоугольника, в каждом применяем правила текущей фазы.
// Переиспользуем существующие dblClick-хендлеры — они сами итерируют hex и фильтруют валидаторами.
export function interpretLassoRelease(hexes) {
    const phase = PhaseManager.getPhase();
    for (const hex of hexes) {
        const unitsInHex = Object.values(State.units).filter(u => u.hex && isSameHex(u.hex, hex));
        if (unitsInHex.length === 0) continue;
        if (phase === 'movement') {
            // В MPh: attacker → MG; defender → FG (DFF). Берём первого юнита нужной стороны.
            const atk = unitsInHex.find(u => u.side === 'attacker');
            const def = unitsInHex.find(u => u.side === 'defender');
            if (atk) Engine.handlers.dblClickAddingToMovingGroup(atk);
            if (def && State.mfspent) Engine.handlers.dblClickAddingToFireGroup(def);   // DFF доступен только после траты MF аттакером
        } else if (phase === 'prepFire' || phase === 'defensiveFire' || phase === 'advancingFire') {
            const firingSide = (phase === 'prepFire' || phase === 'advancingFire') ? 'attacker' : 'defender';
            const anyFiring = unitsInHex.find(u => u.side === firingSide);
            if (anyFiring) Engine.handlers.dblClickAddingToFireGroup(anyFiring);
        }
    }
}

// Hover по hex'у — для показа FP при наведении на цель в огневой фазе.
export function interpretHover(hex) {
    Engine.handlers.HoverFireTarget({ hex });
}

export function interpretKeyEvent(e) {
    const ctx = { key: e.key, repeat: e.repeat };
    const rule = KEY_RULES.find(r => r.match(ctx));
    if (!rule) return;
    if (rule.name === 'NextPhase') UIState.pressButton('NextPhase');
    Engine.execute({ name: rule.name, ctx });
}