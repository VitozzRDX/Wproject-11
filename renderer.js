import { State } from './state.js';

// Короткая дрожь ноды (имитация отдачи MG при стрельбе).
// Случайные смещения ±amp px в течение duration ms; затем возврат на x0/y0.
export function shakeNode(node, amp = 1.5, duration = 400) {
    const x0 = node.x(), y0 = node.y();
    const step = 40;
    let elapsed = 0;
    const timer = setInterval(() => {
        elapsed += step;
        if (elapsed >= duration) {
            clearInterval(timer);
            node.x(x0); node.y(y0);
        } else {
            node.x(x0 + (Math.random() * 2 - 1) * amp);
            node.y(y0 + (Math.random() * 2 - 1) * amp);
        }
        node.getLayer()?.batchDraw();
    }, step);
}

// Анимация флипа юнита на broken-сторону
// Флип юнита на broken-сторону (toBroken=true) или обратно (toBroken=false — после repair).
function flipRendering(node, unit, toBroken = true) {
    const x0 = unit.x;                // стабильная target-позиция из state — защищает от race с pos-tween
    const w  = node.findOne('Image').width();
    const cx = x0 + w / 2;
    const targetImage = toBroken ? unit.brokenImage : unit.image;

    node.to({
        x: cx, scaleX: 0, duration: 0.15,
        onFinish: () => {
            if (targetImage) node.findOne('Image').image(targetImage);
            node.to({ x: x0, scaleX: 1, duration: 0.15 });
        }
    });
}

// Поднять юнит на верх z-порядка своего слоя
export function raiseToTop(unit) {
    unit.node.moveToTop();
    unit.node.getLayer()?.batchDraw();
}

// Флип с заменой: старая нода сжимается, вызывается onMidflip (там Engine
// удаляет старую и создаёт новую), затем новая разжимается на её target-позиции из state.
// .to() — метод Konva.Node для анимации свойств: плавно интерполирует свойства ноды от
// текущих значений к указанным за duration секунд, вызывая onFinish в конце.
export function flipReplaceUnit(oldNode, onMidflip) {
    const x0Old = oldNode.x();
    const w     = oldNode.findOne('Image').width();
    const cxOld = x0Old + w / 2;

    oldNode.to({
        x: cxOld, scaleX: 0, duration: 0.15,
        onFinish: async () => {
            const newNode = await onMidflip();
            if (!newNode) return;
            // Target-позиция новой ноды берётся из state (после recalculateHex она правильная).
            // Иначе flip-tween затёр бы pos-tween от positioning.
            const newUnit = State.units[newNode.getAttr('unitId')];
            const x0New   = newUnit ? newUnit.x : x0Old;
            const cxNew   = x0New + w / 2;
            newNode.scaleX(0);
            newNode.x(cxNew);
            newNode.to({ x: x0New, scaleX: 1, duration: 0.15 });
        }
    });
}

export function initRenderer() {
    State.subscribe((id, key, value, oldValue) => {
        const node = State.units[id].node;
        const image = node.findOne('Image');
        let borderRect = node.findOne('Name', 'borderRect');

        // if (key === 'selected') {
        //     image.stroke(value ? 'red' : null);    // обводка при выборе
        //     image.strokeWidth(value ? 1 : 0);
        //     if (value) node.moveToTop();            // поднимаем наверх z-порядка
        // }

        // if (key === 'selected') {
        //     node.findOne('.selectRect').visible(value);
        //     if (value) node.moveToTop();
        //     console.log('Selected state changed for unit', id, 'New selected value:', value);
        // }

        // Рамка для movement group
        if (key === 'inMovementGroup') {

            node.findOne('.addToMovementGroupRect').visible(value);
            if (value) node.moveToTop();

        }

        // Рамка для fire group 
        if (key === 'inFireGroup') {
            node.findOne('.addToFireGroupRect').visible(value);
            if (value) node.moveToTop();
        }

        // Анимация перемещения по pixel-позиции (рассчитанной Positioning)
        if (key === 'pos') {
            node.to({ x: State.units[id].x, y: State.units[id].y, duration: 0.3 });
        }

        // Полоска "moved" — юнит закончил движение
        if (key === 'movementCompleted') {
            node.findOne('.movedRect').visible(value);
            node.findOne('.movedText').visible(value);
            if (value) {
                // скрываем "active" — теперь юнит "moved"
                node.findOne('.activeRect').visible(false);
                node.findOne('.activeText').visible(false);
            }
        }

        // Полоска "moved" и после Advance (та же, что в MPh)
        if (key === 'advMoved') {
            node.findOne('.movedRect').visible(value);
            node.findOne('.movedText').visible(value);
        }

        // CX-маркер при exhausted (после DT)
        if (key === 'exhausted') {
            node.findOne('.cxText').visible(value);
        }

        // pin-маркер
        if (key === 'pinned') {
            node.findOne('.pinBg').visible(value);
            node.findOne('.pinText').visible(value);
        }

        // DM (Desperation Morale) — центр каунтера
        if (key === 'desperationMorale') {
            node.findOne('.dmText').visible(value);
        }

        // Escort leader — красная рамка (та же что selectRect) и наверх стека.
        if (key === 'escortingRouter') {
            node.findOne('.selectRect').visible(!!value);
            if (value) node.moveToTop();
        }

        // Юнит выбран для advance-хода (APh) — красная рамка.
        if (key === 'selectedForAdvance') {
            node.findOne('.selectRect').visible(!!value);
            if (value) node.moveToTop();
        }

        // Юнит выбран в setup-фазе — красная рамка (одинаковый визуал с selectedForAdvance).
        if (key === 'selectedForSetup') {
            node.findOne('.selectRect').visible(!!value);
            if (value) node.moveToTop();
        }

        // Юнит выбран в CC-панели — красная рамка на карте.
        if (key === 'ccSelected') {
            node.findOne('.selectRect').visible(!!value);
            if (value) node.moveToTop();
        }

        // Юнит/оружие выбраны в transfer-панели (RPh) — та же красная рамка.
        if (key === 'transferSelected') {
            node.findOne('.selectRect').visible(!!value);
            if (value) node.moveToTop();
        }

        // Weapon в eligible-hex для Recovery (RPh) — красная рамка на оружии.
        if (key === 'recoveryHighlight') {
            node.findOne('.recoveryRect').visible(!!value);
        }

        // Юнит eligible для Self-Rally (RPh) — та же красная рамка recoveryRect.
        if (key === 'selfRallyHighlight') {
            node.findOne('.recoveryRect').visible(!!value);
        }

        // Юнит выбран для self-rally attempt — красная рамка selectRect (фокус).
        if (key === 'selfRallySelected') {
            node.findOne('.selectRect').visible(!!value);
            if (value) node.moveToTop();
        }

        // Юнит eligible для Unit-Rally (RPh) — та же красная рамка recoveryRect.
        if (key === 'unitRallyHighlight') {
            node.findOne('.recoveryRect').visible(!!value);
        }

        // Юнит выбран для unit-rally attempt — selectRect.
        if (key === 'unitRallySelected') {
            node.findOne('.selectRect').visible(!!value);
            if (value) node.moveToTop();
        }

        // Юнит eligible для DM-removal opt (RPh step h) — красная рамка recoveryRect.
        if (key === 'dmRemovalHighlight') {
            node.findOne('.recoveryRect').visible(!!value);
        }

        // KIA — временный визуал перед удалением юнита.
        if (key === 'kia') {
            node.findOne('.kiaText').visible(value);
            if (value) node.moveToTop();
        }

        // wounded — белая полоска сверху: жирный "+" слева, "wound" по центру
        if (key === 'wounded') {
            node.findOne('.woundedRect').visible(value);
            node.findOne('.woundedCross').visible(value);
            node.findOne('.woundedText').visible(value);
        }

        // firing status:
        //   FirstFire → белая полоска внизу с "first fire"
        //   FinalFire → крупное центральное "FF"
        if (key === 'firingStatus') {
            node.findOne('.ffRect').visible(value === 'FirstFire');
            node.findOne('.ffText').visible(value === 'FirstFire');
            node.findOne('.ffBigText').visible(value === 'FinalFire');
        }

        // broken — флип на broken-сторону (true) или обратно после repair (false).
        if (key === 'broken') {
            flipRendering(node, State.units[id], value === true);
        }

        // Prep Fire marker — юнит отстрелялся в PFPh, движение в MPh заблокировано
        if (key === 'prepFired') {
            node.findOne('.pfText').visible(value);
        }

        // Adv Fire marker — юнит отстрелялся в AFPh (белая полоска снизу + "fired")
        if (key === 'advFired') {
            node.findOne('.afRect').visible(value);
            node.findOne('.afText').visible(value);
        }

        // mustRoutRect (пунктир) виден пока юнит не выбран как router; inRoutingRect
        // (solid red) появляется при выборе, пунктир прячется.
        if (key === 'mustRout' || key === 'inRouting') {
            const u = State.units[id];
            node.findOne('.mustRoutRect').visible(u.mustRout && !u.inRouting);
            node.findOne('.inRoutingRect').visible(u.inRouting);
            if (value) node.moveToTop();
        }

        // Полоска "active" — юнит начал двигаться (но не закончил)
        if (key === 'hasStartedMoving') {
            const completed = State.units[id].movementCompleted;
            node.findOne('.activeRect').visible(value && !completed);
            node.findOne('.activeText').visible(value && !completed);
        }

        node.getLayer().batchDraw();
    });
}