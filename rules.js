import { hexDistance, hexLabel, hexToPixel, pixelToHex, isSameHex, R, calcNearestHexes, cubeRing, dijkstraHexes } from './hexUtils.js';
import { terrainAt } from './cards.js';
import { bresenham, pixel_is_on_Obstacle_set, setLastHit } from './terrainLOS.js';
import { PhaseManager } from './phase_manager.js';
import { gameLog } from './gameLog.js';

const OBSTACLES = ['woods', 'woodsInside', 'buildings', 'hills'];

// ===========================================================================
// IFT (Infantry Fire Table)
// ===========================================================================
const IFT = {
    1:  [[1,'KIA'],[1,'K/'],[1,'MC'],[1,'MC'],[0,'MC'],[0,'PTC']],
    2:  [[2,'KIA'],[1,'KIA'],[1,'K/'],[1,'MC'],[1,'MC'],[0,'MC'],[0,'PTC']],
    4:  [[2,'KIA'],[1,'KIA'],[2,'K/'],[2,'MC'],[1,'MC'],[1,'MC'],[0,'MC'],[0,'PTC']],
    6:  [[3,'KIA'],[2,'KIA'],[1,'KIA'],[2,'K/'],[2,'MC'],[1,'MC'],[1,'MC'],[0,'MC'],[0,'PTC']],
    8:  [[3,'KIA'],[2,'KIA'],[1,'KIA'],[2,'K/'],[2,'MC'],[2,'MC'],[1,'MC'],[1,'MC'],[0,'MC'],[0,'PTC']],
    12: [[3,'KIA'],[2,'KIA'],[1,'KIA'],[3,'K/'],[3,'MC'],[2,'MC'],[2,'MC'],[1,'MC'],[1,'MC'],[0,'MC'],[0,'PTC']],
    16: [[4,'KIA'],[3,'KIA'],[2,'KIA'],[1,'KIA'],[3,'K/'],[3,'MC'],[2,'MC'],[2,'MC'],[1,'MC'],[1,'MC'],[0,'MC'],[0,'PTC']],
    20: [[4,'KIA'],[3,'KIA'],[2,'KIA'],[1,'KIA'],[4,'K/'],[4,'MC'],[3,'MC'],[2,'MC'],[2,'MC'],[1,'MC'],[1,'MC'],[0,'MC'],[0,'PTC']],
    24: [[5,'KIA'],[4,'KIA'],[3,'KIA'],[2,'KIA'],[1,'KIA'],[4,'K/'],[4,'MC'],[3,'MC'],[2,'MC'],[2,'MC'],[1,'MC'],[1,'MC'],[0,'MC'],[0,'PTC']],
    30: [[6,'KIA'],[5,'KIA'],[4,'KIA'],[3,'KIA'],[2,'KIA'],[1,'KIA'],[4,'K/'],[4,'MC'],[3,'MC'],[2,'MC'],[2,'MC'],[1,'MC'],[1,'MC'],[0,'MC'],[0,'PTC']],
    36: [[7,'KIA'],[6,'KIA'],[5,'KIA'],[4,'KIA'],[3,'KIA'],[2,'KIA'],[1,'KIA'],[4,'K/'],[4,'MC'],[3,'MC'],[2,'MC'],[2,'MC'],[1,'MC'],[1,'MC'],[0,'MC'],[0,'PTC']],
};
const IFT_COLUMNS = [1, 2, 4, 6, 8, 12, 16, 20, 24, 30, 36];

function getIFTColumn(fp) {
    let col = 1;
    for (const c of IFT_COLUMNS) {
        if (c <= fp) col = c;
        else break;
    }
    return col;
}

let rollQueue = null;
export function setRollQueue(arr) { rollQueue = arr ? [...arr] : null; }

function roll2d6() {
    if (rollQueue) {
        const a = rollQueue.shift();
        const b = rollQueue.shift();
        return a + b;
    }
    return (Math.floor(Math.random()*6)+1) + (Math.floor(Math.random()*6)+1);
}
function rollD6() {
    if (rollQueue) return rollQueue.shift();
    return Math.floor(Math.random()*6) + 1;
}

// ===========================================================================
// TEM (Terrain Effects Modifier)
// ===========================================================================
const TEM = {
    forest:         1,
    woodenBuilding: 2,
    stoneBuilding:  3,
    brush:          0,
    orchard:        0,
    hill:           0,
    dirtRoad:       0,
    pavedRoad:      0,
};

function calcTEM(hex, hexUnits = []) {
    const terrain = terrainAt(hex.col, hex.row);
    if (terrain.length === 0) return 0;
    // Woods-Road: если юнит в hex'e выбрал UseWoods (usedWoodsRoad=true) → forest TEM.
    if (terrain.includes('Woods-Road') && hexUnits.some(u => u.usedWoodsRoad)) {
        return TEM.forest;
    }
    return Math.max(0, ...terrain.map(t => TEM[t] ?? 0));
}

// ===========================================================================
// Firepower
// ===========================================================================
function calcFirepower(unit, targetHex) {
    if (unit.broken) return 0;              // сломанный weapon или пехота не стреляет
    if (unit.type === 'leader') return 0;   // лидер сам по себе не стреляет
    const dist = hexDistance(unit.hex, targetHex);
    let fp   = unit.pinned ? unit.firepower / 2 : unit.firepower;
    const rng  = unit.range;

    // SFF (Subsequent First Fire): FirstFire counter → FP halved, только normal range
    if (unit.firingStatus === 'FirstFire') {
        if (dist > rng) return 0;
        fp = fp / 2;
    }

    // FPF (Final Protective Fire): FinalFire counter → тоже halved
    // (precondition dist ≤ 1 проверяется отдельно в _check_FPF_valid)
    if (unit.firingStatus === 'FinalFire') {
        fp = fp / 2;
    }

    // AFPh (Advancing Fire): весь огонь идёт с половинной FP.
    if (PhaseManager.getPhase() === 'advancingFire') {
        fp = fp / 2;
    }

    if (dist > rng * 2) return 0;
    let final;
    if      (dist === 0)   final = fp * 3;   // Triple Point Blank Fire (same hex)
    else if (dist === 1)   final = fp * 2;   // Point Blank Fire (adjacent)
    else if (dist <= rng)  final = fp;
    else                   final = fp / 2;   // long range

    // Assault Fire (A8.3): squad с underlined FP в пределах normal range → +1 FP ПОСЛЕ всех
    // модификаций (включая дистанционный множитель); дробь округляется вверх.
    if (PhaseManager.getPhase() === 'advancingFire'
        && unit.underlinedFP && unit.type === 'squad' && dist <= rng) {
        const before = final;
        final = Math.ceil(final) + 1;
        console.log(`[AssaultFire] ${unit.id}: AFPh fp=${before} → ${final} (+1 бонус)`);
    }

    return final;
}

// ===========================================================================
// Тексты для лога (gameLog). На расчёт стрельбы не влияют — только собирают и пишут строки для окна лога.
// ===========================================================================

// Только для лога. Возвращает итоговый FP юнита + список причин (тегов) — «почему такой FP».
function _fpBreakdownForLog(unit, targetHex) {
    if (unit.broken)            return { fp: 0, reasons: ['broken'] };
    if (unit.type === 'leader') return { fp: 0, reasons: ['leader'] };
    const dist = hexDistance(unit.hex, targetHex);
    const rng  = unit.range;
    const reasons = [];
    if (unit.pinned)                                       reasons.push('pinned');
    if (unit.firingStatus === 'FirstFire')                 reasons.push('SFF');
    if (unit.firingStatus === 'FinalFire')                 reasons.push('FPF');
    if (PhaseManager.getPhase() === 'advancingFire')       reasons.push('AFPh');
    if      (dist === 0)      reasons.push('TPBF');
    else if (dist === 1)      reasons.push('PBF');
    else if (dist <= rng)     reasons.push('normal range');
    else if (dist <= rng * 2) reasons.push('long range');
    else                      reasons.push('out of range');
    if (PhaseManager.getPhase() === 'advancingFire'
        && unit.underlinedFP && unit.type === 'squad' && dist <= rng) {
        reasons.push('assault fire');
    }
    return { fp: calcFirepower(unit, targetHex), reasons };
}

// Только для лога. Пишет в лог стрелков по гексам: стрелки гекса, а сразу под последним из них — дальность и линия до цели.
function _shootersByHexForLog(firegroupUnits, targetHex) {
    const hexKeyOf = u => `${u.hex.col}-${u.hex.row}`;     // ключ гекса юнита, например "38-8"
    // Сортируем по гексу, чтобы стрелки одного гекса шли подряд (порядок внутри гекса сохраняется)
    const sorted = [...firegroupUnits].sort((a, b) => {
        if (hexKeyOf(a) < hexKeyOf(b)) return -1;           // a должен стоять раньше b
        if (hexKeyOf(a) > hexKeyOf(b)) return 1;            // a должен стоять позже b
        return 0;                                           // гекс одинаковый — порядок не меняем
    });

    sorted.forEach((u, i) => {
        const { fp, reasons } = _fpBreakdownForLog(u, targetHex);
        gameLog(`    #${u.id} ${u.type}: fp=${fp} (${reasons.join(', ')})`);

        const nextShooter = sorted[i + 1];                  // следующий стрелок в списке (у последнего в списке его нет)
        // У последнего стрелка следующего нет, поэтому сначала проверяем, что он есть: иначе hexKeyOf(undefined) упадёт с ошибкой
        const nextShooterInSameHex = nextShooter !== undefined && hexKeyOf(nextShooter) === hexKeyOf(u);
        if (nextShooterInSameHex) return;                   // следующий стрелок в том же гексе — гекс ещё не закончился, линию пока не пишем

        const seenSteps = new Set();                        // расстояния от стрелка, для которых гекс уже показан
        const path = _hexLine(u.hex, targetHex)             // линия до цели, уже без отсеянных гексов
            .filter(h => {
                const step = hexDistance(u.hex, h);         // на каком шаге от стрелка стоит этот гекс
                if (seenSteps.has(step)) return false;      // второй гекс пары на том же шаге — не показываем
                seenSteps.add(step);
                return true;
            })
            .map(h => `${h.col}-${h.row}`)
            .join(' → ');
        gameLog(`      range ${hexDistance(u.hex, targetHex)}: ${path}`);
    });
}

// Только для лога. Из чего сложился TEM: тип местности цели, а если у неё TEM нет — Height Advantage.
function _temTextForLog(targetHex, hexUnits, baseTem, ha) {
    const terrain = terrainAt(targetHex.col, targetHex.row);          // типы местности в гексе цели
    if (baseTem > 0) {
        // Woods-Road: юнит выбрал UseWoods — считается лес (как в calcTEM)
        if (terrain.includes('Woods-Road') && hexUnits.some(u => u.usedWoodsRoad)) return 'forest (Woods-Road)';
        return terrain.filter(t => TEM[t] === baseTem).join(', ');    // типы местности, давшие именно этот TEM
    }
    if (ha > 0) return 'height advantage';                            // у местности TEM нет — работает Height Advantage
    return terrain.length > 0 ? terrain.join(', ') : 'open ground';   // TEM нет совсем — просто показываем местность цели
}

// Только для лога. Причины Hindrance для одного гекса стрелков: список { text, value }.
// Повторяет правила checkHindrance: дым — по всей линии, местность — только между стрелком и целью.
function _hindrancePartsForLog(sHex, targetHex) {
    const hexPath = _hexLine(sHex, targetHex);                        // линия от стрелка до цели
    const parts = [];

    for (const h of hexPath) {                                        // дым — в любом гексе линии, включая гекс стрелка и цели
        const smokeDrm = terrainAt(h.col, h.row).map(s => SMOKE_DRM[s]).find(v => v);
        if (!smokeDrm) continue;                                      // в этом гексе дыма нет
        const value = isSameHex(h, sHex) ? 1 : smokeDrm;              // из дыма +1, сквозь дым и в дым — по таблице
        parts.push({ text: `${h.col}-${h.row} smoke`, value });
    }

    if (_los_stays_on_road_in_Orchard(sHex, targetHex, hexPath)) return parts;   // дорога в саду: местность не считается

    for (const h of hexPath) {                                        // местность — только между стрелком и целью
        if (isSameHex(h, sHex) || isSameHex(h, targetHex)) continue;
        const hindering = terrainAt(h.col, h.row).filter(t => HINDRANCE_TERRAINS.includes(t));   // типы местности гекса, дающие Hindrance
        if (hindering.length > 0) parts.push({ text: `${h.col}-${h.row} ${hindering.join('+')}`, value: hindering.length });
    }
    return parts;
}

// Только для лога. Текст " (37-6 orchard +1, 37-5 smoke +2)" — причины Hindrance. Пустая строка, если Hindrance = 0.
// Берём тот гекс стрелков, где сумма наибольшая: checkHindrance тоже берёт максимум по гексам стрелков.
function _hindranceTextForLog(shooterHexes, targetHex) {
    const sumOf = parts => parts.reduce((s, p) => s + p.value, 0);    // сумма Hindrance по списку причин
    let worst = [];                                                   // причины самого «тяжёлого» гекса стрелков (пока пусто, сумма 0)
    for (const sHex of shooterHexes) {
        const parts = _hindrancePartsForLog(sHex, targetHex);
        if (sumOf(parts) > sumOf(worst)) worst = parts;               // нашли гекс с большей суммой — запоминаем
    }
    if (worst.length === 0) return '';                                // Hindrance 0 — объяснять нечего
    return ` (${worst.map(p => `${p.text} +${p.value}`).join(', ')})`;
}
// Только для лога. Лидеры группы, которым правило 3.4 запрещает руководить. Пустая строка, если таких нет.
function _leaderBlockedTextForLog(firegroupUnits) {
    const blocked = firegroupUnits.filter(u => u.type === 'leader' && !_mayLeaderDirect(u, firegroupUnits));
    if (blocked.length === 0) return '';
    const names = blocked.map(u => `#${u.id}`).join(', ');
    return ` (leader ${names} cannot direct: other firers than in his first group, 3.4)`;
}
// --- конец блока «тексты для лога» ---

function calcTotalFirepower(units, targetHex) {
    return units.reduce((s, u) => s + calcFirepower(u, targetHex), 0);
}

// ===========================================================================
// Elevation + Height Advantage
// ===========================================================================
function calcElevation(hex) {
    const terrain = terrainAt(hex.col, hex.row);
    return (terrain.includes('hill') || terrain.includes('crestLine')) ? 1 : 0;
}

function calcHeightAdvantage(shooterHexes, targetHex, hexUnits = []) {
    if (shooterHexes.length === 0) return 0;
    const targetElev     = calcElevation(targetHex);
    const minShooterElev = Math.min(...shooterHexes.map(h => calcElevation(h)));
    if (minShooterElev >= targetElev) return 0;
    if (calcTEM(targetHex, hexUnits) > 0) return 0;

    // Exception (ASL): unit не получает HA если, входя в target-хекс, пересекает crest line
    // через тот же hexside, что и firer's LoS входит в target-хекс.
    // HA снимается только если ВСЕ хексы стрелков совпадают (наихудший для стрелка = TEM 1).
    if (terrainAt(targetHex.col, targetHex.row).includes('crestLine')) {
        for (const u of hexUnits) {
            if (!u.hasStartedMoving) continue;
            if (!u.path || u.path.length < 2) continue;
            const prevHex = u.path[u.path.length - 2].hex;
            const allMatch = shooterHexes.every(sHex => {
                const hexPath  = _hexLine(sHex, targetHex);
                const losEntry = hexPath[hexPath.length - 2];
                return isSameHex(losEntry, prevHex);
            });
            if (allMatch) return 0;
        }
    }

    return 1;
}

// ===========================================================================
// Hindrance + LOS
// ===========================================================================
const HINDRANCE_TERRAINS = ['orchard', 'grain', 'brush'];

// DRM для дыма (fire through/into). Fire out of smoke — константа +1.
const SMOKE_DRM = {
    smokeGrenade: 2,   // ½" Smoke от дымовых гранат
};

// Уровень дыма по типу. Новый дым нельзя ставить в гекс, где уже есть дым такого же или более высокого уровня.
const SMOKE_LEVEL = {
    smokeGrenade: 1,
};

// Наибольший уровень дыма в гексе (0 — дыма нет).
function smokeLevelInHex(hex) {
    const levels = terrainAt(hex.col, hex.row)
        .filter(t => SMOKE_LEVEL[t] !== undefined)
        .map(t => SMOKE_LEVEL[t]);
    if (levels.length === 0) return 0;
    return Math.max(...levels);
}

// Smoke DRM вдоль LoS: в хексах пути — +DRM (through/into), в shooter hex — +1 (out of)
function _calcSmokeDRM(sHex, targetHex, hexPath) {
    let d = 0;
    for (const h of hexPath) {
        const t = terrainAt(h.col, h.row);
        const drm = t.map(s => SMOKE_DRM[s]).find(v => v);   // первый найденный smoke в терпейне
        if (!drm) continue;
        if (isSameHex(h, sHex)) d += 1;   // fire out of smoke
        else d += drm;                                            // through / into
    }
    return d;
}

// Pixel-based hex line: пробегает пиксели Bresenham'ом от центра fromHex до
// центра toHex, конвертирует каждый в hex через pixelToHex (Voronoi-nearest).
// Затем: (1) отбрасывает "чирки" углов через фильтр perp_dist > R√3/2;
//        (2) для hexspine случаев (linia строго по границе) выбирает
//            hex с большим hindrance-вкладом (худший для стрелка).
const R_SHORT   = R * Math.sqrt(3) / 2;   // ≈ 32.33 — короткий радиус hex'а (центр→ребро)
const SPINE_TOL = 0.5;                    // px допуск для детекции hexspine

function _hexLine(fromHex, toHex) {
    const from = hexToPixel(fromHex.col, fromHex.row);
    const to   = hexToPixel(toHex.col, toHex.row);
    // 1. Bresenham + Voronoi pixelToHex + дедуп подряд идущих
    const raw  = [];
    let prevKey = null;
    for (const { x, y } of bresenham(from.x, from.y, to.x, to.y)) {
        const h   = pixelToHex(x, y);
        const key = `${h.col},${h.row}`;
        if (key === prevKey) continue;
        raw.push(h);
        prevKey = key;
    }
    // 2. Фильтр чирков + resolution hexspine
    const dx = to.x - from.x, dy = to.y - from.y;
    const len = Math.sqrt(dx * dx + dy * dy) || 1;
    const out = [];
    for (const h of raw) {
        if (isSameHex(h, fromHex) || isSameHex(h, toHex)) { out.push(h); continue; }
        const c = hexToPixel(h.col, h.row);
        const cross = (c.x - from.x) * dy - (c.y - from.y) * dx;
        const perpDist = Math.abs(cross) / len;
        if (perpDist > R_SHORT + SPINE_TOL) continue;                              // чирок угла — выкинуть
        if (perpDist >= R_SHORT - SPINE_TOL) {
            out.push(_worseHindrance(h, _mirrorHex(h, from, to)));                 // spine — худший из пары
        } else {
            out.push(h);                                                           // строго внутри hex
        }
    }
    // Дедуп повторов — spine-pick может возвращать один hex многократно.
    const seen = new Set();
    return out.filter(h => {
        const k = `${h.col},${h.row}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
    });
}

// Отражает центр hex'а через линию from-to → возвращает hex по зеркальной точке.
function _mirrorHex(h, from, to) {
    const c = hexToPixel(h.col, h.row);
    const dx = to.x - from.x, dy = to.y - from.y;
    const t = ((c.x - from.x) * dx + (c.y - from.y) * dy) / (dx * dx + dy * dy);
    const mirrorX = 2 * (from.x + t * dx) - c.x;
    const mirrorY = 2 * (from.y + t * dy) - c.y;
    return pixelToHex(mirrorX, mirrorY);
}

function _hindranceCount(h) {
    return terrainAt(h.col, h.row).filter(t => HINDRANCE_TERRAINS.includes(t)).length;
}

function _worseHindrance(a, b) {
    return _hindranceCount(b) > _hindranceCount(a) ? b : a;
}

// hex h есть в списке list?
function _hexInList(h, list) {
    return list.some(x => isSameHex(x, h));
}

// Разбивает массив хексов на группы связанных соседей (hexDistance === 1) через BFS
function array_of_adjacent_Hexes_arrays(hexes) {
    const visited = new Set();
    const result  = [];
    for (const start of hexes) {
        const startKey = `${start.col},${start.row}`;
        if (visited.has(startKey)) continue;

        const adjacent_Hexes_array = [];
        const adjacent_Hexes       = [start];
        while (adjacent_Hexes.length) {
            const cur    = adjacent_Hexes.shift();
            const curKey = `${cur.col},${cur.row}`;
            if (visited.has(curKey)) continue;
            visited.add(curKey);
            adjacent_Hexes_array.push(cur);
            for (const other of hexes) {
                if (hexDistance(cur, other) === 1) adjacent_Hexes.push(other);
            }
        }
        result.push(adjacent_Hexes_array);
    }
    return result;
}

// Отсеивает хексы стрелков, у которых нет LoS до target или hindrance ≥ 6
function filter_hexes_with_Los(hexes, targetHex, orchardInSeason = false) {
    return hexes.filter(h =>
        checkLOS(h, targetHex, orchardInSeason) && checkHindrance([h], targetHex) < 6
    );
}

// Возвращает:
//   hexPath — упорядоченный список хексов от shooter к target (через cube-lerp)
//   shield  — true iff весь путь orchard-road И ни один пиксель луча не в roads-Set
// Правило Orchard-Road (ASL SK): выстрел вдоль tree-lined road не даёт hindrance
// и разрешает FFMO (-1 DRM), даже если target в orchard-хексе.
function _los_stays_on_road_in_Orchard(shooterHex, targetHex, hexPath) {
    const from = hexToPixel(shooterHex.col, shooterHex.row);
    const to   = hexToPixel(targetHex.col, targetHex.row);
    let anyRoadCrossing = false;
    let roadHitPx = null;
    for (const { x, y } of bresenham(from.x, from.y, to.x, to.y)) {
        // Пропускаем пиксели в shooter/target хексе — road-outline там не считается crossing
        const h = pixelToHex(x, y);
        if (isSameHex(h, shooterHex)) continue;
        if (isSameHex(h, targetHex))  continue;
        if (pixel_is_on_Obstacle_set('roads', x, y)) {
            anyRoadCrossing = true;
            roadHitPx = { x, y };
            break;
        }
    }
                                    // если  пиксель LoS пересёк road , то мы вернем false 
    let shield = !anyRoadCrossing;  // если  пиксель LoS не пересёк road, то прикрытие под Orchard-Road невозможно
    let failHex = null;
    if (shield) {                   // если  пиксель LoS не пересёк road
        for (const h of hexPath) {              // бежим по hexPath
            const t = terrainAt(h.col, h.row);  // получаем terrain-хекса
            if (!(t.includes('orchard') && (t.includes('dirtRoad') || t.includes('pavedRoad')))) {  // и если  hex не orchard-road
                shield = false;                 // то 
                failHex = { hex: h, terrain: t };
                break;
            }
        }
    }
    console.log(`[shield] shooter=(${shooterHex.col},${shooterHex.row}) target=(${targetHex.col},${targetHex.row}) hexPath=${hexPath.map(h => `(${h.col},${h.row})`).join('→')} anyRoad=${anyRoadCrossing}${roadHitPx ? ` roadHitPx=(${roadHitPx.x},${roadHitPx.y})` : ''} shield=${shield}${failHex ? ` failedAt=(${failHex.hex.col},${failHex.hex.row}) terrain=[${failHex.terrain}]` : ''}`);
    return shield;
}


function checkHindrance(shooterHexes, targetHex) {
    return Math.max(...shooterHexes.map(sHex => {
        const hexPath = _hexLine(sHex, targetHex);
        // Smoke DRM всегда, поверх остального (tree-lined road shield его не снимает)
        let total = _calcSmokeDRM(sHex, targetHex, hexPath);
        if (_los_stays_on_road_in_Orchard(sHex, targetHex, hexPath)) return total;
        for (const h of hexPath) {
            if (isSameHex(h, sHex))      continue;
            if (isSameHex(h, targetHex)) continue;
            const terrain = terrainAt(h.col, h.row);
            for (const t of terrain) {
                if (HINDRANCE_TERRAINS.includes(t)) total += 1;
            }
        }
        return total;
    }));
}

// Чистая геометрическая проверка LoS между двумя хексами (fromHex → toHex).
// Возвращает true, если LoS не заблокирован препятствиями.
// Hindrance-порог (>=6) вынесен наружу — здесь только геометрия.
function checkLOS(fromHex, toHex, orchardInSeason = false) {
    setLastHit(null);

    // Elevation концов: hill-хекс = level 1, иначе 0 (crestLine тоже level 1 по "hex center dot")
    const fTerrain = terrainAt(fromHex.col, fromHex.row);
    const fHill = fTerrain.includes('hill') || fTerrain.includes('crestLine');
    const tTerrain = terrainAt(toHex.col, toHex.row);
    const tHill = tTerrain.includes('hill') || tTerrain.includes('crestLine');
    // "хотя бы один на ground" — ключевой флаг для применения hill-правил
    const anyOnGround = !fHill || !tHill;

    // Пиксельные центры хексов — начало и конец луча
    const from = hexToPixel(fromHex.col, fromHex.row);
    const to   = hexToPixel(toHex.col, toHex.row);

    // Один проход Брезенхема по пикселям луча
    for (const { x, y } of bresenham(from.x, from.y, to.x, to.y)) {
        const h = pixelToHex(x, y);

        // Пиксели from-хекса не блокируют — стрелок стоит там, а не смотрит сквозь свой террейн
        if (isSameHex(h, fromHex)) continue;
        // Первый же пиксель в to-хексе — прерываем: все дальнейшие тоже там
        if (isSameHex(h, toHex))   break;

        // Пиксель LoS попал в hill-хекс? (crestLine тоже level 1)
        const pTerrain = terrainAt(h.col, h.row);
        const pixel_of_LoS_is_on_hex_with_Hill = pTerrain.includes('hill') || pTerrain.includes('crestLine');

        // Правило: in-season orchard блокирует LoS между стрелком и целью на разных elevation'ах.
        if (orchardInSeason && fHill !== tHill && pTerrain.includes('orchard')) {
            setLastHit({ x, y, type: 'orchard' });
            return false;
        }

        // Проверяем каждый тип препятствия
        for (const type of OBSTACLES) {
            if (!pixel_is_on_Obstacle_set(type, x, y)) continue;

            let los_is_blocked = false;
            if (type === 'hills') {
                // hills блокирует только если LoS involves ground-юнит
                los_is_blocked = anyOnGround;
            } else {
                // woods/buildings блокирует если пиксель LoS на hill-хексе, ИЛИ хотя бы один юнит на ground
                los_is_blocked = pixel_of_LoS_is_on_hex_with_Hill || anyOnGround;
            }

            if (los_is_blocked) {
                setLastHit({ x, y, type });
                return false;
            }
        }
    }

    // Геометрия чиста — LoS не заблокирован
    return true;
}

// ===========================================================================
// FFNAM / FFMO
// ===========================================================================
function calcFFNAM(unit) {
    if (PhaseManager.getPhase() === 'defensiveFire') return 0;   // Final Fire: FFNAM не применяется
    if (!unit.hasStartedMoving) return 0;
    if (unit.broken)            return -1;
    if (unit.pinned)            return 0;
    if (unit.assaultMovement)   return 0;
    return -1;
}

function calcFFMO(unit, targetHex, treeLinedShield = false) {
    if (PhaseManager.getPhase() === 'defensiveFire') return 0;   // Final Fire: FFMO не применяется
    if (!unit.hasStartedMoving) return 0;
    if (unit.pinned)            return 0;
    if (calcTEM(targetHex, [unit]) > 0) return 0;
    // orchard не Open Ground — отменяет FFMO,
    // ЗА ИСКЛЮЧЕНИЕМ tree-lined road shield (правило Orchard-Road)
    const terrain = terrainAt(targetHex.col, targetHex.row);
    if (terrain.includes('orchard') && !treeLinedShield) return 0;
    return -1;
}

// ===========================================================================
// Leadership DRM (3.2.2)
// ===========================================================================
function calcLeadershipDRM(firegroupUnits) {
    const leaders = firegroupUnits.filter(u => u.type === 'leader' && !u.pinned && _mayLeaderDirect(u, firegroupUnits));   // 3.4: лидер, связанный с другой группой, не руководит
    if (leaders.length === 0) return 0;

    const fgHexes     = new Set(firegroupUnits.map(u => hexLabel(u.hex.col, u.hex.row)));
    const leaderHexes = new Set(leaders.map(l => hexLabel(l.hex.col, l.hex.row)));

    // Case 1: single-hex FG → максимальный бонус (самый негативный)
    if (fgHexes.size === 1) {
        return Math.min(...leaders.map(l => l.leadershipModifier ?? 0));
    }

    // Case 2: multi-hex — нужен лидер в каждом гексе
    const allHexesHaveLeader = [...fgHexes].every(h => leaderHexes.has(h));
    if (!allHexesHaveLeader) return 0;

    // наименьший бонус (ближайший к 0)
    return Math.max(...leaders.map(l => l.leadershipModifier ?? 0));
}

// Огонь «управляется лидером» (3.2.2): нужен неприжатый лидер в КАЖДОМ гексе огневой группы.
// Для группы в одном гексе это значит «в группе есть неприжатый лидер».
function _isLeaderDirected(firegroupUnits) {
    const leaders = firegroupUnits.filter(u => u.type === 'leader' && !u.pinned && _mayLeaderDirect(u, firegroupUnits));   // прижатый лидер не руководит; лидер, связанный правилом 3.4 с другой группой, тоже
    if (leaders.length === 0) return false;
    const fgHexes     = new Set(firegroupUnits.map(u => hexLabel(u.hex.col, u.hex.row)));  // гексы, в которых стоят стрелки
    const leaderHexes = new Set(leaders.map(l => hexLabel(l.hex.col, l.hex.row)));         // гексы, в которых стоят лидеры
    return [...fgHexes].every(h => leaderHexes.has(h));                                    // в каждом гексе группы есть лидер
}

// Правило 3.4: лидер, уже руководивший в этот Player Turn, может руководить только теми же стрелками (или их частью).
function _mayLeaderDirect(leader, firegroupUnits) {
    if (!leader.directedFirers) return true;                                    // ещё не руководил — может
    const firers = firegroupUnits.filter(u => u.type !== 'leader');             // стрелки группы без лидеров
    return firers.every(u => leader.directedFirers.includes(u.id));             // все стрелки были в его первой группе
}

// Лидеры, которые реально руководят этой группой (для записи по правилу 3.4).
function directingLeaders(firegroupUnits) {
    if (!_isLeaderDirected(firegroupUnits)) return [];                          // группа не под командой лидера
    return firegroupUnits.filter(u => u.type === 'leader' && !u.pinned && _mayLeaderDirect(u, firegroupUnits));
}

// ===========================================================================
// Fire Effect + apply
// ===========================================================================
// Cowering: doubles на не-leader-directed атаке → сдвиг колонки IFT влево.
// Inexperienced юнит в FG → сдвиг на 2 колонки вместо 1.
// Возвращает новую колонку либо null если ушли ниже минимальной (промах).
function _applyCowering(units, col, red, white) {
    if (_isLeaderDirected(units)) {
        gameLog(`    cowering (doubles ${red}+${white}): negated, a leader directs the fire`);
        return col;   // огонь под командой лидера → cowering отменяется
    }
    const inexperienced = units.some(u => u.quality === 'Inexperienced');
    const shift = inexperienced ? 2 : 1;
    const currentIdx = IFT_COLUMNS.indexOf(col);
    const newIdx = currentIdx - shift;
    console.log(`[cowering] doubles ${red}+${white} → shift ${shift} col left (${col} → ${IFT_COLUMNS[newIdx] ?? 'below'})`);
    if (newIdx < 0) {
        console.log(`[cowering] ниже минимальной колонки → без эффекта`);
        gameLog(`    cowering (doubles ${red}+${white}): shifts the IFT column ${shift} left, below the lowest one → no effect`);
        return null;
    }
    const reason = inexperienced ? ', Inexperienced' : '';           // почему сдвиг на 2
    gameLog(`    cowering (doubles ${red}+${white}): IFT column ${col} → ${IFT_COLUMNS[newIdx]} (shift ${shift}${reason})`);
    return IFT_COLUMNS[newIdx];
}

function _rollD6_() {
    if (rollQueue) return rollQueue.shift();
    return Math.floor(Math.random()*6) + 1;
}

// Возвращает Set id weapons, у которых сработал B# (malfunction).
// Effective B# = weapon.breakdownNumber - 2 если weapon уже был FirstFire/FinalFire до этой атаки.
function _calc_malfunction(weaponsInFG, baseDr) {
    const broken = new Set();
    weaponsInFG.forEach(u => {
        const bReduce    = (u.firingStatus === 'FirstFire' || u.firingStatus === 'FinalFire') ? 2 : 0;
        const effectiveB = u.breakdownNumber - bReduce;
        const reduceNote = bReduce > 0 ? ` (${u.breakdownNumber} - ${bReduce}: ${u.firingStatus} counter)` : '';   // почему B# ниже печатного
        if (baseDr >= effectiveB) {
            console.log(`[weapon ${u.id}] B# hit: DR=${baseDr} >= ${effectiveB} → malfunctioned`);
            gameLog(`    weapon #${u.id} ${u.type}: DR ${baseDr} >= B# ${effectiveB}${reduceNote} → broken`);
            broken.add(u.id);
        }
    });
    return broken;
}

// Выстрел «без LoS»: сам выстрел состоялся (counters поставятся вне этой функции),
// но на цели эффекта не будет, из self-эффектов остаётся только breakdown weapon-ов.
// Бросаем DR (без target-DRM, т.к. цели нет), проверяем B# у каждого carried-weapon в FG.
// FPF Self-NMC здесь не нужен — он триггерится только при стрельбе в соседний гекс,
// а в соседний гекс LoS гарантирован правилами, т.е. сюда не попадёт.
export function breakdownCheckNoLoS(firegroupUnits) {
    const coloredDie = 1 + Math.floor(Math.random() * 6);
    const whiteDie   = 1 + Math.floor(Math.random() * 6);
    const baseDr = coloredDie + whiteDie;
    const weaponsInFG   = firegroupUnits.filter(u => u.category === 'carried');

    console.log(`[fire noLoS] breakdown DR: ${coloredDie}+${whiteDie}=${baseDr}, weapons=[${weaponsInFG.map(w=>w.id).join(',')}]`);
    gameLog(`Fire (no LoS): breakdown DR ${coloredDie}+${whiteDie}=${baseDr}`);

    const brokenWeapons     = _calc_malfunction(weaponsInFG, baseDr);
    const weaponsKeepingRoF = _calc_weapons_kept_RoF(weaponsInFG, coloredDie, brokenWeapons);
    const changes = {};
    for (const id of brokenWeapons) changes[id] = 'broken';   // строки про поломку и RoF пишут сами _calc_malfunction и _calc_weapons_kept_RoF
    return { changes, coloredDie, whiteDie, weaponsKeepingRoF };
}

// Возвращает массив id weapons, сохранивших RoF (не бампаем их firingStatus). Сломанные пропускаются.
function _calc_weapons_kept_RoF(weaponsInFG, coloredDie, brokenWeapons) {
    const kept = [];
    weaponsInFG.forEach(u => {
        if (brokenWeapons.has(u.id)) return;
        if (coloredDie <= u.rof) {
            console.log(`[weapon ${u.id}] RoF preserved: coloredDie=${coloredDie} <= rof=${u.rof}`);
            gameLog(`    weapon #${u.id} ${u.type}: RoF ${u.rof}, colored die ${coloredDie} → keeps RoF`);
            kept.push(u.id);
        }
    });
    return kept;
}

// Residual FP оставленный defensive fire атакой в target-хексе (правило 3.3.5).
// FP исключает malfunctioned/keptRoF weapons — их вклад в атаке не даёт residual.
// Column shift за каждый positive external DRM source:
//   1) leader в FG с положительным leadershipModifier (плохой лидер)
//   2) CX (exhausted) shooter в FG
//   3) hindrance > 0 (сам факт наличия)
// HA и негативный leader-DRM не влияют. Cowering не влияет.
function _calc_residual_FP(firegroupUnits, targetHex, hindrance, brokenWeapons, weaponsKeepingRoF) {
    // weapons сломавшиеся или сохранившие RoF — не вносят FP в residual
    const excludeIds = new Set([...brokenWeapons, ...weaponsKeepingRoF]);

    // Суммируем FP оставшихся членов FG (calcFirepower уже учитывает range/pinned/SFF halving)
    const adjustedFP = firegroupUnits
        .filter(u => !excludeIds.has(u.id))
        .reduce((s, u) => s + calcFirepower(u, targetHex), 0);
    if (adjustedFP <= 0) return 0;

    // Original IFT-колонка (до cowering) по оставшемуся FP
    const adjustedCol = getIFTColumn(adjustedFP);

    // Считаем сдвиги колонок влево за external DRM sources
    let shifts = 0;
    if (firegroupUnits.some(u => u.type === 'leader' && (u.leadershipModifier ?? 0) > 0)) shifts++;
    if (firegroupUnits.some(u => u.exhausted)) shifts++;
    if (hindrance > 0) shifts++;

    // Применяем сдвиги, не ниже 0-го индекса
    const colIdx      = IFT_COLUMNS.indexOf(adjustedCol);
    const residualIdx = Math.max(0, colIdx - shifts);
    const residualCol = IFT_COLUMNS[residualIdx];

    // Residual FP = residualCol / 2 (round down, max 12)
    const residualFP  = Math.min(12, Math.floor(residualCol / 2));

    console.log(`[residual] adjustedFP=${adjustedFP} col=${adjustedCol}, shifts=${shifts}, residualCol=${residualCol}, residualFP=${residualFP}`);
    return residualFP;
}

function calcFireEffect(units, targetHex, drm = 0) {
    const fp    = calcTotalFirepower(units, targetHex);
    let col     = getIFTColumn(fp);
    const red   = _rollD6_();
    const white = _rollD6_();
    const dr    = red + white;
    gameLog(`  DR ${red}+${white}=${dr}`);                         // бросок пишем сразу, чтобы строка miss шла после него

    if (red === white) {
        const newCol = _applyCowering(units, col, red, white);
        if (newCol === null) return { effect: false, baseDr: dr, coloredDie: red, whiteDie: white };
        col = newCol;
    }

    const arr = IFT[col];
    // rawIdx может уйти ниже 0 при большом отрицательном DRM — клампим к arr[0].
    const rawIdx = dr + drm;
    const idx = Math.max(0, rawIdx);
    console.log(`[calcFireEffect] FP=${fp}, col=${col}, DR=${dr} (${red}+${white}), DRM=${drm}, idx=${idx}`);
    if (idx >= arr.length) {
        console.log(`[calcFireEffect] промах (idx ${idx} >= length ${arr.length})`);
        gameLog(`    miss: DR ${dr} + DRM ${drm} = ${rawIdx}, the IFT gives no result above ${arr.length - 1} for this attack`);
        return { effect: false, baseDr: dr, coloredDie: red, whiteDie: white };
    }
    console.log(`[calcFireEffect] результат:`, arr[idx]);
    return { effect: arr[idx], baseDr: dr, coloredDie: red, whiteDie: white };
}

// Обработка MC для группы целей.
// Лидеры проверяются первыми (лучший по морали → худший), каждый использует
// накопленный лидер-DRM от прошедших unharmed. Non-leaders — с полным DRM.
// Прогоняет MC для каждого юнита из targets. МУТИРУЕТ переданный объект result:
// на каждого пострадавшего пишет result[unitId] = 'broken' | 'pinned' | 'reduced' |
// 'eliminated' | 'quality_reduce' | 'reduce_then_quality'. Юниты, прошедшие check
// без последствий, в result не пишутся.
// Аккумуляция в один result нужна когда одна серия огня триггерит MC + LLMC + LLTC —
// все накопятся вместе, потом engine применит одним махом.
// k       — доп DRM к DR цели (например IFT-column "1MC" = k=1, FFMO interdiction = k=1).
// fixedDr — если задан, используется вместо 2d6 (для сценариев/тестов).
function _processMC(targets, k, result, fixedDr = null) {
    targets = targets.filter(u => u.category !== 'carried');   // weapons без morale — не проходят MC
    const isBroken  = u => u.broken || result[u.id] === 'broken';   // сломан раньше или в этом же выстреле (результат ещё не применён к юниту)
    // Сортировка лидеров по эффективной морали (broken → brokenMorale)
    const effMorale = u => isBroken(u) ? u.brokenMorale : u.morale;
    const leaders    = targets.filter(u => u.type === 'leader').sort((a,b) => effMorale(b) - effMorale(a));
    const nonLeaders = targets.filter(u => u.type !== 'leader');

    let leaderDRM = 0;   // накопленный лидер-DRM для последующих юнитов

    const rollMC = (u, drm) => {
        // юнит уже устранён этим огнём — не роллит
        const inProgress = result[u.id];
        if (inProgress === 'eliminated') return null;
        const morale  = effMorale(u);
        // fixedDr — если задан, используется вместо ролла (например для FPF NMC)
        const baseDr  = fixedDr ?? roll2d6();
        const finalDr = baseDr + k + drm;
        const original12  = baseDr === 12 ? ' (original 12)' : '';   // 12 на кубах — особое правило, видно в логе
        const moraleLabel = isBroken(u) ? 'broken morale' : 'morale';   // у сломанного юнита другая мораль
        gameLog(`    MC #${u.id} ${u.type}: DR ${baseDr}${original12} (MC mod ${k}, leader ${drm}) = ${finalDr} vs ${moraleLabel} ${morale}`);

        // Broken юниты тоже проходят MC. Провал → Casualty Reduction:
        //   leader → wound severity (_woundLeader)
        //   halfSquad/crew → eliminated
        //   squad → reduced (→ HS)
        if (isBroken(u)) {
            // A3.5: broken-no-DM цель, участвующая в MC/NMC-ролле от FP → ставим DM независимо от исхода
            if (!u.desperationMorale) _placeDM(u);
            if (baseDr === 12) {
                console.log(`[MC broken original 12] ${u.id} → eliminated`);
                return 'eliminated';
            }
            console.log(`[MC broken] ${u.id}: DR=${baseDr}, k=${k}, leaderDRM=${drm}, итог=${finalDr}, brokenMorale=${morale} → ${finalDr > morale ? 'CR' : 'ok'}`);
            if (finalDr > morale) {
                u.broken = true;   // мутация чтобы _replace_unit унаследовал broken (юнит мог сломаться в этом же выстреле)
                return _casualtyReduction(u);
            }
            gameLog('      → no effect');                // сломанный юнит прошёл проверку
            return 'ok';
        }

        console.log(`[MC] ${u.id}: DR=${baseDr}, k=${k}, leaderDRM=${drm}, итог=${finalDr}, morale=${morale} → ${
            finalDr > morale ? 'broken' :
            finalDr === morale ? 'pinned' : 'ok'
        }`);
        if (finalDr > morale) {
            // NMC-fail: broken + DM, снимаем Pin и CX
            _placeDM(u);
            u.pinned = false;
            u.exhausted = false;
            if (baseDr === 12) {
                console.log(`[MC original 12] ${u.id} → CR + possible quality reduce`);
                u.broken = true;   // мутация чтобы _replace_unit унаследовал broken на HS
                const crResult = _casualtyReduction(u);
                // CR + ELR fail → engine делает CR, потом quality reduce на новом юните
                if (crResult === 'reduced' && finalDr - morale > u.elr) return 'reduce_then_quality';
                return crResult;
            }
            // ELR check (5.1): fail превышает ELR → quality reduce вместо простого broken
            if (finalDr - morale > u.elr) {
                console.log(`[ELR] ${u.id}: failedBy=${finalDr - morale} > ELR=${u.elr} → quality reduce to ${u.lowerQuality}`);
                u.broken = true;   // мутация чтобы _replace_unit унаследовал broken
                return 'quality_reduce';
            }
            return 'broken';
        }
        if (finalDr === morale && !u.pinned)      return 'pinned';
        gameLog('      → no effect');                    // прошёл проверку, либо уже был прижат
        return 'ok';
    };

    leaders.forEach(u => {
        const outcome = rollMC(u, leaderDRM);
        if (outcome === null) return;
        if (outcome !== 'ok') result[u.id] = outcome;
        // прошёл unharmed И не broken → его leadership DRM в пул для остальных.
        // (broken лидер не помогает; wound уже был применён мутацией u.leadershipModifier)
        if (outcome === 'ok' && !u.pinned && !u.broken && !result[u.id]) {   // !result[u.id]: пострадавший в этом выстреле лидер не помогает
            leaderDRM = Math.min(leaderDRM, u.leadershipModifier ?? 0);
        }
    });

    nonLeaders.forEach(u => {
        const outcome = rollMC(u, leaderDRM);
        if (outcome === null) return;
        if (outcome !== 'ok') result[u.id] = outcome;
    });
}

// Desperation Morale — маркер на юните. Ставится при КИА-survive без broken.
// Мутирует u.desperationMorale = true.
function _placeDM(u) {
    u.desperationMorale = true;
    console.log(`[DM] ${u.id} → desperation morale placed`);
    gameLog(`    unit #${u.id} ${u.type}: desperation morale placed`);
}

// Casualty Reduction — единая точка для K/, broken-MC-fail, KIA-survivor-broken.
//   leader → wound severity (_woundLeader)
//   halfSquad/crew → eliminated (уже уменьшенный дальше не редуцируется)
//   squad → reduced (→ HS)
function _casualtyReduction(u) {
    if (u.type === 'leader') return _woundLeader(u);
    if (u.size === 'halfSquad' || u.size === 'crew') {
        console.log(`[casualty reduction] ${u.id} → eliminated`);
        return 'eliminated';
    }
    console.log(`[casualty reduction] ${u.id} → reduced`);
    return 'reduced';
}

// Ранение лидера (SMC casualty reduction).
// Wound severity dr: 1-4 = light wound (мораль-1, DRM+1, флаг wounded),
//                    5-6 = eliminated. Уже раненный получает +1 к severity dr.
// МУТИРУЕТ юнита: u.wounded, u.morale, u.leadershipModifier — статус wound перманентен.
function _woundLeader(u) {
    const dr = rollD6() + (u.wounded ? 1 : 0);
    const alreadyWounded = u.wounded ? ' (+1, already wounded)' : '';   // для лога, считаем до смены u.wounded
    console.log(`[wound severity] ${u.id}: dr=${dr}${u.wounded ? ' (+1 already wounded)' : ''}`);
    if (dr > 4) {
        gameLog(`    leader #${u.id}: wound severity dr ${dr}${alreadyWounded} → eliminated`);
        return 'eliminated';
    }
    u.wounded = true;
    u.morale -= 1;
    u.brokenMorale -= 1;   // wound действует и на broken-стороне SMC
    u.leadershipModifier = (u.leadershipModifier ?? 0) + 1;
    u.mf = Math.min(u.mf, 3);   // wounded SMC has 3 MF
    console.log(`[wound light] ${u.id}: morale→${u.morale}, brokenMorale→${u.brokenMorale}, DRM→${u.leadershipModifier}, mf→${u.mf}`);
    gameLog(`    leader #${u.id}: wound severity dr ${dr}${alreadyWounded} → wounded (morale ${u.morale}, leadership DRM ${u.leadershipModifier}, MF ${u.mf})`);
    return 'wounded';
}

// Каскадная обработка потерь лидеров (LLTC/LLMC).
// Каждый лидер триггерит свой check только один раз (Set triggered).
// Порядок: сначала LLMC (elim), потом LLTC (broken) — LLMC может создать
// новых сломанных лидеров, которые в следующей итерации попадают в LLTC.
function _checkLeaderLoss(targets, result) {
    const triggered = new Set();
    while (true) {
        const newElim   = targets.filter(u => u.type === 'leader' && result[u.id] === 'eliminated' && !triggered.has(u.id));
        const newBroken = targets.filter(u => u.type === 'leader' && result[u.id] === 'broken'     && !triggered.has(u.id));
        if (newElim.length === 0 && newBroken.length === 0) break;

        for (const leader of newElim)   { triggered.add(leader.id); _llmc(leader, targets, result); }
        for (const leader of newBroken) { triggered.add(leader.id); _lltc(leader, targets, result); }
    }
}

// Leader Loss Task Check — negative leadership DRM применяется как штраф.
// affected: юниты с эффективной моралью меньше эффективной морали сломанного лидера.
// Уже устранённых/сломанных/пиннутых этим огнём исключаем (по result[u.id]).
function _lltc(leader, targets, result) {
    const effMorale = u => u.broken ? u.brokenMorale : u.morale;
    const penalty  = -(leader.leadershipModifier ?? 0);
    const affected = targets.filter(u => {
        const s = result[u.id];
        if (s === 'eliminated' || s === 'broken' || s === 'pinned') return false;
        return effMorale(u) < effMorale(leader);
    });
    if (affected.length === 0) {
        console.log(`[LLTC] leader ${leader.id} broken → нет affected: у всех подчинённых мораль ≥ лидерской (${effMorale(leader)})`);
        gameLog(`    LLTC: leader #${leader.id} broken — nobody affected (either all subordinates have morale ≥ ${effMorale(leader)}, or they are already eliminated, broken or pinned)`);
    } else {
        console.log(`[LLTC] leader ${leader.id} broken → PTC penalty=${penalty}, affected: ${affected.map(u=>u.id).join(',')}`);
        const names = affected.map(u => `#${u.id}`).join(', ');           // кого касается проверка
        gameLog(`    LLTC: leader #${leader.id} broken — PTC for ${names} (penalty ${penalty})`);
        _processPTC(affected, penalty, result);
    }
}

// Leader Loss Morale Check — то же самое, только NMC вместо PTC.
function _llmc(leader, targets, result) {
    // «Текущая» мораль: юнит, сломанный в этом же выстреле, уже на стороне broken (результат ещё не применён к юниту)
    const effMorale = u => (u.broken || result[u.id] === 'broken') ? u.brokenMorale : u.morale;
    const penalty  = -(leader.leadershipModifier ?? 0);
    const affected = targets.filter(u => {
        if (result[u.id] === 'eliminated') return false;   // исключаем только уничтоженных: сломанные и прижатые тоже проходят LLMC
        return effMorale(u) < effMorale(leader);
    });
    if (affected.length === 0) {
        console.log(`[LLMC] leader ${leader.id} eliminated → нет affected: у всех подчинённых мораль ≥ лидерской (${effMorale(leader)})`);
        gameLog(`    LLMC: leader #${leader.id} eliminated — nobody affected (either all subordinates have morale ≥ ${effMorale(leader)}, or they are already eliminated)`);
    } else {
        console.log(`[LLMC] leader ${leader.id} eliminated → NMC penalty=${penalty}, affected: ${affected.map(u=>u.id).join(',')}`);
        const names = affected.map(u => `#${u.id}`).join(', ');           // кого касается проверка
        gameLog(`    LLMC: leader #${leader.id} eliminated — NMC for ${names} (penalty ${penalty})`);
        _processMC(affected, penalty, result);
    }
}

// PTC для группы целей: лидеры первыми (лучший по морали),
// накопленный leadership DRM применяется к последующим (себе не помогает).
function _processPTC(targets, drm, result) {
    targets = targets.filter(u => u.category !== 'carried');   // weapons не проходят PTC
    // Broken/pinned не роллят PTC (правило "Units cannot be pinned more than once per Player Turn").
    // Сортировка лидеров по эффективной морали.
    const effMorale = u => u.broken ? u.brokenMorale : u.morale;
    const leaders    = targets.filter(u => u.type === 'leader').sort((a,b) => effMorale(b) - effMorale(a));
    const nonLeaders = targets.filter(u => u.type !== 'leader');

    let leaderDRM = 0;

    const rollPTC = (u, leaderDrmForThis) => {
        if (u.broken || u.pinned) {
            const why = u.broken ? 'broken' : 'already pinned';          // почему юнит не бросает
            gameLog(`    PTC #${u.id} ${u.type}: skipped (${why})`);
            return null;
        }
        // если результат уже установлен на этом юните в текущем applyFireEffect — не роллим повторно
        const inProgress = result[u.id];
        if (inProgress === 'broken' || inProgress === 'pinned' || inProgress === 'eliminated') {
            gameLog(`    PTC #${u.id} ${u.type}: skipped (already ${inProgress} by this attack)`);
            return null;
        }
        const morale = effMorale(u);
        const baseDr = roll2d6();
        const finalDr = baseDr + drm + leaderDrmForThis;
        console.log(`[PTC] ${u.id}: DR=${baseDr}, drm=${drm}, leaderDRM=${leaderDrmForThis}, итог=${finalDr}, morale=${morale} → ${finalDr > morale ? 'pinned' : 'ok'}`);
        const outcome = finalDr > morale ? 'pinned' : 'ok';
        gameLog(`    PTC #${u.id} ${u.type}: DR ${baseDr} (PTC mod ${drm}, leader ${leaderDrmForThis}) = ${finalDr} vs morale ${morale} → ${outcome}`);
        return outcome;
    };

    leaders.forEach(u => {
        const outcome = rollPTC(u, leaderDRM);
        if (outcome === null) return;
        if (outcome === 'pinned') result[u.id] = 'pinned';
        // прошёл unharmed → его leadership DRM в пул
        if (outcome === 'ok') {
            leaderDRM = Math.min(leaderDRM, u.leadershipModifier ?? 0);
        }
    });

    nonLeaders.forEach(u => {
        const outcome = rollPTC(u, leaderDRM);
        if (outcome === null) return;
        if (outcome === 'pinned') result[u.id] = 'pinned';
    });
}

function applyFireEffect(effect, targets) {
    const result = {};
    if (effect === false) return result;
    targets = targets.filter(u => u.category !== 'carried');   // weapons никогда не в целях
    const [k, type] = effect;

    switch (type) {
        case 'MC': {
            _processMC(targets, k, result);
            break;
        }
        case 'PTC': {
            _processPTC(targets, 0, result);
            break;
        }
        case 'KIA': {
            gameLog(`    KIA ${k}: ${Math.min(k, targets.length)} of ${targets.length} units are killed, chosen at random`);
            const shuffled = [...targets].sort(() => Math.random() - 0.5);
            shuffled.slice(0, k).forEach(u => {
                console.log(`[KIA] ${u.id} → eliminated`);
                gameLog(`    KIA: #${u.id} ${u.type} → eliminated`);
                result[u.id] = 'eliminated';
            });
            shuffled.slice(k).forEach(u => {
                if (u.broken) {
                    // выживший, но уже сломан → Casualty Reduction
                    result[u.id] = _casualtyReduction(u);
                    console.log(`[KIA survivor already broken] ${u.id} → CR: ${result[u.id]}`);
                    gameLog(`    KIA survivor: #${u.id} ${u.type} was already broken → casualty reduction: ${result[u.id]}`);
                } else {
                    console.log(`[KIA survivor] ${u.id} → broken + DM`);
                    gameLog(`    KIA survivor: #${u.id} ${u.type} → broken`);
                    result[u.id] = 'broken';
                    _placeDM(u);
                }
            });
            break;
        }
        case 'K/': {
            const idx    = Math.floor(Math.random() * targets.length);
            const victim = targets[idx];
            const others = targets.filter((_, i) => i !== idx);

            result[victim.id] = _casualtyReduction(victim);
            console.log(`[K/ casualty] ${victim.id} → ${result[victim.id]}`);
            gameLog(`    K/: #${victim.id} ${victim.type} chosen at random → casualty reduction: ${result[victim.id]}`);
            _processMC(others, k, result);
            break;
        }
    }
    _checkLeaderLoss(targets, result);
    return result;
}

// KEU = unconcealed enemy unit к которому у нас есть LOS.
// Пока LOS всегда true (кроме hindrance≥6), concealment не реализовано.
// Когда добавятся геометрия/сокрытие — семантика будет корректна автоматически.
function _closest_enemy_distance(shooter, units, orchardInSeason = false) {
    let min = Infinity;
    for (const u of Object.values(units)) {
        if (u.nation === shooter.nation) continue;
        if (!checkLOS(shooter.hex, u.hex, orchardInSeason)) continue;   // геометрия LoS блокирована → не KEU
        if (checkHindrance([shooter.hex], u.hex) >= 6) continue;     // hindrance-порог тоже блокирует
        // TODO: concealed check когда появится (u.concealed)
        const d = hexDistance(shooter.hex, u.hex);
        if (d < min) min = d;
    }
    return min;
}

// Final Fire (DFPh): FirstFire-стрелок может атаковать только adjacent/same hex.
// Нарушение любого юнита → вся FG не стреляет.
function _check_DFPh_FinalFire_valid(firegroupUnits, targetHex) {
    for (const u of firegroupUnits) {
        if (u.firingStatus === 'FirstFire' && hexDistance(u.hex, targetHex) > 1) {
            console.log(`[Final Fire blocked] ${u.id}: FirstFire → только adjacent/same hex`);
            gameLog(`    Final Fire blocked: #${u.id} ${u.type} (${u.hex.col}-${u.hex.row}) has a First Fire counter: target ${targetHex.col}-${targetHex.row} is at distance ${hexDistance(u.hex, targetHex)}, it can fire only at the same or an adjacent hex`);
            return false;
        }
    }
    return true;
}

// FPF-precondition: FinalFire-стрелок может атаковать только adjacent или same hex
function _check_FPF_valid(firegroupUnits, targetHex) {
    for (const u of firegroupUnits) {
        if (u.firingStatus !== 'FinalFire') continue;
        const dist = hexDistance(u.hex, targetHex);
        if (dist > 1) {
            console.log(`[FPF blocked] ${u.id}: dist ${dist} > 1 (must be adjacent/same hex)`);
            gameLog(`    FPF blocked: #${u.id} ${u.type} (${u.hex.col}-${u.hex.row}) has a Final Fire counter: target ${targetHex.col}-${targetHex.row} is at distance ${dist}, FPF needs the same or an adjacent hex`);
            return false;
        }
    }
    return true;
}

// SFF-precondition: любой SFF-стрелок в FG обязан быть в normal range И не дальше ближайшего KEU
function _check_SFF_valid(firegroupUnits, targetHex, units, orchardInSeason = false) {
    for (const u of firegroupUnits) {
        if (u.firingStatus !== 'FirstFire') continue;   // не SFF — пропускаем
        const dist = hexDistance(u.hex, targetHex);
        if (dist > u.range) {
            console.log(`[SFF blocked] ${u.id}: dist ${dist} > normal range ${u.range}`);
            gameLog(`    SFF blocked: #${u.id} ${u.type} (${u.hex.col}-${u.hex.row}): target ${targetHex.col}-${targetHex.row} is at distance ${dist}, beyond normal range ${u.range}`);
            return false;
        }
        const closest = _closest_enemy_distance(u, units, orchardInSeason);
        if (dist > closest) {
            console.log(`[SFF blocked] ${u.id}: dist ${dist} > closest KEU distance ${closest}`);
            gameLog(`    SFF blocked: #${u.id} ${u.type} (${u.hex.col}-${u.hex.row}): target ${targetHex.col}-${targetHex.row} is at distance ${dist}, but the closest known enemy is at distance ${closest}`);
            return false;
        }
    }
    return true;
}

// Residual FP атака (правило 3.3.5) — одна IFT DR на всех вошедших юнитов.
// applyFireEffect уже сортирует лидеров first и обрабатывает leader-help pool.
// DRM = TEM/Smoke цели + FFNAM/FFMO по первому юниту (как hexUnits[0] в fireAttack).
function residualAttack(residualFP, targetUnits, targetHex) {
    const col = getIFTColumn(residualFP);
    const arr = IFT[col];

    const dr  = roll2d6();

    const tem     = calcTEM(targetHex, targetUnits);
    const ffnam   = targetUnits.length > 0 ? calcFFNAM(targetUnits[0]) : 0;
    const ffmoRaw = targetUnits.length > 0 ? calcFFMO(targetUnits[0], targetHex, false) : 0;
    // TEM в target отменяет FFMO
    const ffmo    = (tem > 0) ? 0 : ffmoRaw;
    // Smoke в target hex — для residual нет источника, только "into"
    const targetTerrain = terrainAt(targetHex.col, targetHex.row);
    const smokeDRM = targetTerrain.map(t => SMOKE_DRM[t]).find(v => v) ?? 0;
    const drm     = tem + ffnam + ffmo + smokeDRM;

    const idx = Math.max(0, dr + drm);
    console.log(`[residual attack] targets=[${targetUnits.map(u=>u.id).join(',')}], FP=${residualFP}, col=${col}, DR=${dr}, DRM=${drm} (TEM=${tem}, FFNAM=${ffnam}, FFMO=${ffmo}, smoke=${smokeDRM}), idx=${idx}`);
    gameLog(`  DR ${dr}`);
    gameLog(`  DRM: TEM=${tem} (${_temTextForLog(targetHex, targetUnits, tem, 0)}), FFNAM=${ffnam}, FFMO=${ffmo}, smoke=${smokeDRM} → totalDRM=${drm}`);
    if (idx >= arr.length) {
        console.log('[residual attack] промах');
        gameLog(`    miss: DR ${dr} + DRM ${drm} = ${dr + drm}, the IFT gives no result above ${arr.length - 1} for this attack`);
        return {};
    }
    console.log('[residual attack] эффект:', arr[idx]);
    gameLog(`  → effect: ${arr[idx]}`);
    return applyFireEffect(arr[idx], targetUnits);
}

// Правило 3.2.2: юниты в одном hex, атакующие одну цель, обязаны стрелять как единая FG.
// Если в текущей FG есть юнит из shooter-hex'а, которого не было в оригинальной группе
// стрелявших по этой цели → нарушение. Возвращает true если нарушено (лог внутри).
// firedFromRecord = State.fired_from_on_target_in_hex (передаётся, чтобы rules остались pure).
// Good Order shooter: способен interdict / вызывать must-rout condition (b).
// unbroken, unpinned, не CX (halved FP), не FirstFire/FinalFire (halved FP), FP > 0.
function _isGoodOrderShooter(u) {
    if (u.broken || u.pinned) return false;
    if (u.exhausted) return false;                                  // CX = halved FP
    if (u.firingStatus === 'FirstFire' || u.firingStatus === 'FinalFire') return false;
    if (u.type === 'leader') return false;                          // одиночный leader не стреляет (упрощение)
    if (!u.firepower || u.firepower <= 0) return false;
    return true;
}

// Возвращает потенциальные укрытия для router'а (RtPh):
// woods/building/Woods-Road хексы, до которых реально дойти за 6 MF по легальному
// (не сокращающему range к KEU) пути. Из всех достижимых оставляет только БЛИЖАЙШИЕ
// по MF (могут быть несколько с одинаковой минимальной ценой — ничья).
// Кэшируется на юните (unit.shelterHexes) при mustRout identification.
function findRoutShelter(router, keuUnits) {
    // Dijkstra от юнита. Возвращает минимальную MF-цену до каждого достижимого хекса.
    // Фильтр рёбер — правило KEU (не сокращать range).
    // Стоимость шага — checkCost, Woods-Road автоматически как forest в rout-фазе.
    const { bestCostToReach } = dijkstraHexes(
        router.hex,
        6,   // MF-бюджет
        (from, to) => check_KEU_range_and_adjacency(from, to, keuUnits),
        (from, to) => {
            const t = terrainAt(to.col, to.row);
            const asForest = t.includes('Woods-Road') ? 'forest' : null;
            return checkCost(to, from, asForest);
        }
    );

    // Собираем все shelter-хексы (по terrain'у) с их MF-стоимостью.
    const candidates = [];
    for (const [key, cost] of bestCostToReach) {
        const [col, row] = key.split(',').map(Number);
        const terrain = terrainAt(col, row);
        const isShelter = terrain.some(t =>
            t === 'forest' || t === 'woodenBuilding' || t === 'stoneBuilding' || t === 'Woods-Road'
        );
        if (isShelter) candidates.push({ col, row, cost });
    }
    if (!candidates.length) return [];

    // Правило ASL: юнит рутится к БЛИЖАЙШЕМУ (в MF) shelter'у. Оставляем только те,
    // что достижимы за минимальную цену — если несколько с равной ценой, все считаются
    // одинаково валидными, игрок выберет любой.
    const minCost = Math.min(...candidates.map(c => c.cost));
    return candidates
        .filter(c => c.cost === minCost)
        .map(({ col, row }) => ({ col, row }));
}

// -----------------------------------------------------------------------------
// Строит карту кратчайших расстояний (в MF) от startHex до каждого хекса,
// куда можно легально дойти в бюджете maxCost. Использует Dijkstra.
//
// Внутри всё: per-step KEU-фильтр + Woods-Road как forest (rout-правило).
//
// Флаг reverse:
//   false — forward Dijkstra от startHex (волна вперёд, шаги current → neighbor).
//   true  — reverse Dijkstra: волна назад от startHex, но forward-шаг это
//           neighbor → current (в направлении к startHex). Даёт "min MF от каждого
//           хекса ДО startHex по forward-легальному пути".
//
// Возвращает Map<"col,row", mfCost>.
// -----------------------------------------------------------------------------
function calc_hex_to_every_hex_dist_map(startHex, keuUnits, maxCost = 6, reverse = false) {
    const hexKey = h => `${h.col},${h.row}`;
    const hexToHexesCostsMap = new Map([[hexKey(startHex), 0]]);
    const queue = [[startHex, 0]];

    while (queue.length) {
        queue.sort((a, b) => a[1] - b[1]);
        const [currentHex, costSoFar] = queue.shift();
        if (costSoFar > hexToHexesCostsMap.get(hexKey(currentHex))) continue;

        for (const neighborHex of calcNearestHexes(currentHex)) {
            // Всегда моделируем FORWARD-шаг. При reverse=false он = current→neighbor;
            // при reverse=true = neighbor→current (волна назад, шаг вперёд).
            const from = reverse ? neighborHex : currentHex;
            const to   = reverse ? currentHex  : neighborHex;

            if (!check_KEU_range_and_adjacency(from, to, keuUnits)) continue;

            // Цена входа В to (target forward-шага).
            const t = terrainAt(to.col, to.row);
            const asForest = t.includes('Woods-Road') ? 'forest' : null;
            const cost = costSoFar + checkCost(to, from, asForest);
            if (cost > maxCost) continue;

            const neighborKey = hexKey(neighborHex);
            const known = hexToHexesCostsMap.get(neighborKey) ?? Infinity;
            if (cost >= known) continue;

            hexToHexesCostsMap.set(neighborKey, cost);
            queue.push([neighborHex, cost]);
        }
    }
    return hexToHexesCostsMap;
}

// -----------------------------------------------------------------------------
// Из карты цен от current выбирает shelter-хексы с минимальной MF-стоимостью
// (nearest-by-MF). Ничьи возвращает все.
// -----------------------------------------------------------------------------
function pickNearestShelters(costsFromCurrent, routerId, units) {
    const candidates = [];
    costsFromCurrent.forEach((cost, key) => {
        if (cost === 0) return;   // текущий хекс — не destination, надо двигаться
        const [col, row] = key.split(',').map(Number);
        const t = terrainAt(col, row);
        const isShelter = t.some(x =>
            x === 'forest' || x === 'woodenBuilding' || x === 'stoneBuilding' || x === 'Woods-Road'
        );
        if (!isShelter) return;
        // По ASL: shelter, куда не влезаем по stacking limits, обязательно игнорируем.
        if (!checkOverstack({ col, row }, [routerId], units)) return;
        candidates.push({ col, row, cost });
    });
    if (!candidates.length) return [];

    const minCost = Math.min(...candidates.map(c => c.cost));
    return candidates
        .filter(c => c.cost === minCost)
        .map(({ col, row }) => ({ col, row }));
}

// Враг, из-за которого гекс можно проигнорировать: гекс не дальше от него, чем стартовый. undefined — такого нет.
function findKeuNotFarther(hex, startHex, keuUnits) {
    return keuUnits.find(k => hexDistance(hex, k.hex) <= hexDistance(startHex, k.hex));
}

// Выбор укрытий по 3.6. Укрытие можно проигнорировать, если оно не дальше от врага (KEU),
// чем стартовый гекс. Если так со всеми ближайшими — добавляем ближайшие из тех, что игнорировать нельзя.
// Возвращает { nearest, further }.
function selectShelters(costs, routerId, units, startHex, keuUnits) {
    // Можно ли проигнорировать этот гекс.
    const canBeIgnored = hex => findKeuNotFarther(hex, startHex, keuUnits) !== undefined;

    const nearest = pickNearestShelters(costs, routerId, units);

    // Нет укрытий вовсе, или хотя бы одно ближайшее игнорировать нельзя — дальше не ищем.
    if (nearest.length === 0) return { nearest, further: [] };
    const allCanBeIgnored = nearest.every(canBeIgnored);
    if (allCanBeIgnored === false) return { nearest, further: [] };

    // Из всех достижимых гексов оставляем те, что игнорировать нельзя, и ищем среди них.
    const otherCosts = new Map();
    for (const [key, cost] of costs) {
        const [col, row] = key.split(',').map(Number);
        const ignored = canBeIgnored({ col, row });
        if (ignored === false) otherCosts.set(key, cost);
    }
    return { nearest, further: pickNearestShelters(otherCosts, routerId, units) };
}

// Interdiction NMC для broken routing unit. Escort leader (если есть) добавляет
// свой leadershipModifier как DRM. Отличие от обычного broken MC: результат
// "равно морали" (pin) прерывает раут — юнит остаётся стоять с pinned=true.
// CCT: колонка → kill number (3.8 CCPh).
const CCT = {
    '<1:8':  0,
    '1:8':   1,
    '1:6':   2,
    '1:4':   3,
    '1:2':   4,
    '1:1':   5,
    '3:2':   6,
    '2:1':   7,
    '3:1':   8,
    '4:1':   9,
    '6:1':  10,
    '8:1':  11,
    '10:1': 12,
    '>10:1': 13,
};

// Ratio atkFP/defFP → колонка CCT (округление вниз в пользу защитника).
// Вызывается симметрично: attacker attack → (atkFP, defFP); defender attack → (defFP, atkFP).
function ccOddsColumn(atkFP, defFP) {
    if (defFP === 0) return '>10:1';
    const r = atkFP / defFP;
    if (r > 10)     return '>10:1';
    if (r === 10)   return '10:1';
    if (r >= 8)     return '8:1';
    if (r >= 6)     return '6:1';
    if (r >= 4)     return '4:1';
    if (r >= 3)     return '3:1';
    if (r >= 2)     return '2:1';
    if (r >= 1.5)   return '3:2';
    if (r >= 1)     return '1:1';
    if (r >= 0.5)   return '1:2';
    if (r >= 0.25)  return '1:4';
    if (r >= 1/6)   return '1:6';
    if (r >= 0.125) return '1:8';
    return '<1:8';
}

// Kill number по CCT-колонке. finalDR < killNumber → eliminated; == → CR; > → miss.
function ccKillNumber(column) {
    return CCT[column];
}

// Ambush eligible: woods или building hex.
function isAmbushEligibleHex(hex) {
    const t = terrainAt(hex.col, hex.row);
    return t.includes('forest') || t.includes('woodenBuilding') || t.includes('stoneBuilding') || t.includes('Woods-Road');
}

// DRM к ambush dr для одной стороны (юниты этой стороны в hex'e).
// +1 CX, +1 pinned, +1 Inexperienced, + leadership drm (если leader не один в стороне).
function calcAmbushDRM(sideUnits) {
    let drm = 0;
    if (sideUnits.some(u => u.exhausted)) drm += 1;
    if (sideUnits.some(u => u.pinned))    drm += 1;
    if (sideUnits.some(u => u.quality === 'Inexperienced')) drm += 1;
    const leaders = sideUnits.filter(u => u.type === 'leader');
    const hasMMC  = sideUnits.some(u => u.type !== 'leader');
    if (leaders.length && hasMMC) {
        drm += Math.min(...leaders.map(l => l.leadershipModifier ?? 0));
    }
    return drm;
}

// Прогон Ambush check. Возвращает 'attacker' | 'defender' | null.
function rollAmbush(hex, units) {
    const inHex = Object.values(units).filter(u => u.category === 'infantry' && isSameHex(u.hex, hex));
    const atk = inHex.filter(u => u.side === 'attacker');
    const def = inHex.filter(u => u.side === 'defender');
    const atkDr = rollD6() + calcAmbushDRM(atk);
    const defDr = rollD6() + calcAmbushDRM(def);
    console.log(`[Ambush] atk dr+drm=${atkDr}, def dr+drm=${defDr}`);
    if (defDr - atkDr >= 3) return 'attacker';
    if (atkDr - defDr >= 3) return 'defender';
    return null;
}

// В hex'е есть infantry обеих сторон (attacker + defender), и хотя бы один из них unbroken → Melee.
function check_if_both_sides_still_in_hex(hex, units) {
    let hasAtk = false, hasDef = false, hasUnbroken = false;
    for (const u of Object.values(units)) {
        if (u.category !== 'infantry') continue;
        if (!isSameHex(u.hex, hex)) continue;
        if (!u.broken) hasUnbroken = true;
        if (u.side === 'attacker') hasAtk = true;
        else if (u.side === 'defender') hasDef = true;
    }
    return hasAtk && hasDef && hasUnbroken;
}

function interdictionAttack(unit, escortLeader = null) {
    const baseDr = roll2d6();
    const leaderDrm = escortLeader ? (escortLeader.leadershipModifier ?? 0) : 0;
    const finalDr = baseDr + leaderDrm;
    const morale = unit.brokenMorale;
    console.log(`[Interdiction NMC] ${unit.id}: DR=${baseDr}, leaderDRM=${leaderDrm}, итог=${finalDr}, brokenMorale=${morale}`);

    gameLog(`    NMC: DR ${baseDr} (leader ${leaderDrm}) = ${finalDr} vs broken morale ${morale}`);

    let outcome = 'ok';
    if (baseDr === 12) outcome = 'eliminated';
    else if (finalDr > morale)   outcome = _casualtyReduction(unit);   // 'reduced' | 'eliminated' | 'wounded'
    else if (finalDr === morale) outcome = 'pinned';                    // interdiction-specific pin

    const outcomeText = {
        ok: 'no effect',
        pinned: 'pinned — rout stops',
        reduced: 'casualty reduction: reduced to half squad',
        wounded: 'leader wounded',
        eliminated: 'eliminated',
    };
    gameLog(`    → ${outcomeText[outcome]}`);
    return outcome;
}

// Легальный ли шаг для routing unit:
//   1) не сокращает range ни до одного KEU;
//   2) если сейчас adjacent к KEU — нельзя шагать в другой хекс тоже adjacent к тому же KEU
//      (unless leaving that enemy's location — т.е. выход из стека с ним).
function check_KEU_range_and_adjacency(fromHex, toHex, keuUnits) {
    for (const keu of keuUnits) {
        const oldDist = hexDistance(fromHex, keu.hex);
        const newDist = hexDistance(toHex, keu.hex);
        if (newDist < oldDist) return false;
        // adjacent → adjacent к тому же KEU запрещено (кроме выхода из его хекса).
        if (oldDist === 1 && newDist === 1 && !isSameHex(fromHex, keu.hex)) return false;
    }
    return true;
}

// Легальные adjacent-hex'ы для одного шага routing unit'а.
function legalRoutNeighbors(unit, keuUnits) {
    return calcNearestHexes(unit.hex).filter(h => check_KEU_range_and_adjacency(unit.hex, h, keuUnits));
}

// KEU-list для routing юнита: все enemy юниты, имеющие LoS до него.
// Строится один раз при выборе router'а, persistent на весь RtPh для этого юнита.
// Используется для правила "may not rout in any way which decreases range to KEU" —
// LoS достаточно (даже broken enemy, per rule "even if broken").
function buildKEUList(unit, units, orchardInSeason = false) {
    const keu = [];
    for (const other of Object.values(units)) {
        if (other.side === unit.side) continue;
        if (other.category === 'carried') continue;
        if (!checkLOS(other.hex, unit.hex, orchardInSeason)) continue;
        keu.push(other);
    }
    return keu;
}

// Причина обязательного раута сломанного юнита в RtPh (3.6): { kind, enemyId } или null, если раутиться не обязан.
//   kind 'adjacent'       — (a) в том же или соседнем гексе с целым врагом enemyId;
//   kind 'openGroundFire' — (b) в Open Ground unemplaced + в normal range + LoS Good Order enemy enemyId с FP≥1.
function mustRoutCause(unit, units, orchardInSeason = false) {
    if (!unit.broken) return null;
    if (unit.category === 'carried') return null;                   // weapon сам по себе не раутится

    // (a) adjacent или same hex к unbroken enemy
    for (const other of Object.values(units)) {
        if (other.side === unit.side) continue;
        if (other.broken) continue;
        if (other.category === 'carried') continue;
        if (hexDistance(unit.hex, other.hex) <= 1) return { kind: 'adjacent', enemyId: other.id };
    }

    // (b) в Open Ground + Good Order enemy в normal range + LoS
    const terrain = terrainAt(unit.hex.col, unit.hex.row);
    // Open Ground: пустой террейн; crestLine — маркер границы, укрытия не даёт;
    // hill без другого террейна — тоже Open Ground (ASL: hill hex devoid of other terrain).
    const noCoverTypes = new Set(['crestLine', 'hill', 'dirtRoad', 'pavedRoad']);
    const openGround = terrain.every(t => noCoverTypes.has(t));
    if (openGround) {
        for (const other of Object.values(units)) {
            if (other.side === unit.side) continue;
            if (other.category === 'carried') continue;   // оружие само не стреляет — стреляет владелец
            if (!_isGoodOrderShooter(other)) continue;
            if (hexDistance(other.hex, unit.hex) > other.range) continue;
            if (!checkLOS(other.hex, unit.hex, orchardInSeason)) continue;
            // HA: broken выше стрелка → не subject к Interdiction, значит и не mustRout по нему.
            if (calcHeightAdvantage([other.hex], unit.hex, [unit]) > 0) continue;
            return { kind: 'openGroundFire', enemyId: other.id };
        }
    }
    return null;
}

function _check_separate_attack(targets, firegroupUnits, firedFromRecord) {
    for (const shooter of firegroupUnits) {
        const shooterLabel = hexLabel(shooter.hex.col, shooter.hex.row);
        const record = firedFromRecord[shooterLabel] || {};
        for (const t of targets) {
            const entry = record[t.id];
            if (!entry) continue;
            const shootersFromThisHex = firegroupUnits
                .filter(f => hexLabel(f.hex.col, f.hex.row) === shooterLabel)
                .map(f => f.id);
            if (shootersFromThisHex.some(id => !entry.firers.includes(id))) {
                console.log(`Rule 3.2.2: юниты в одном hex, стреляющие в одну цель, обязаны стрелять как единая FG (hex ${shooterLabel}, цель ${t.id})`);
                const earlier   = entry.firers.map(id => `#${id}`).join(', ');                                                  // кто стрелял по этой цели раньше
                const newcomers = shootersFromThisHex.filter(id => !entry.firers.includes(id)).map(id => `#${id}`).join(', ');   // кого не было среди них
                gameLog(`    3.2.2 blocked: units of hex ${shooterLabel} fire at #${t.id} as one group — earlier firers: ${earlier}; not among them: ${newcomers}`);
                return true;
            }
        }
    }
    
    return false;
}

// Правило 3.3.3: количество выстрелов из одного hex по одной цели не должно превышать MF,
// которые цель потратила на вход в текущий гекс. Возвращает true если нарушено (лог внутри).
function _check_shots_exceed_mf(targets, firegroupUnits, firedFromRecord) {
    for (const shooter of firegroupUnits) {
        const shooterLabel = hexLabel(shooter.hex.col, shooter.hex.row);
        const record = firedFromRecord[shooterLabel] || {};
        for (const t of targets) {
            const entry = record[t.id];
            if (!entry) continue;
            if (entry.count >= t.mf_spent_in_current_hex) {
                console.log(`Rule 3.3.3: из hex ${shooterLabel} по цели ${t.id} уже ${entry.count} выстрел(ов) = MF цели (${t.mf_spent_in_current_hex}), больше нельзя`);
                gameLog(`    3.3.3 blocked: hex ${shooterLabel} already fired ${entry.count} time(s) at #${t.id}, the target spent ${t.mf_spent_in_current_hex} MF in this hex (shots cannot exceed MF spent)`);
                return true;
            }
        }
    }
    return false;
}

// DM по атаке (правило DM): сломанный юнит без DM получает DM, если атака хотя бы теоретически
// могла дать NMC: колонка FP со сдвигом за возможный cowering + лучший бросок 2 + все DRM.
// Результат KIA / K/ / MC (включая 0MC = NMC) → true; PTC или промах → false.
function _attackCouldInflictNMC(firegroupUnits, targetHex, totalDRM) {
    const baseCol = getIFTColumn(calcTotalFirepower(firegroupUnits, targetHex));
    let col = baseCol;

    // Шаг 1: лидер огнём не руководит → сдвиг влево как при cowering (как в _applyCowering).
    if (!_isLeaderDirected(firegroupUnits)) {
        const shift  = firegroupUnits.some(u => u.quality === 'Inexperienced') ? 2 : 1;
        const newIdx = IFT_COLUMNS.indexOf(baseCol) - shift;
        if (newIdx < 0) return false;   // ниже минимальной колонки — эффекта быть не может
        col = IFT_COLUMNS[newIdx];
    }

    // Шаги 2–3: бросок 2 + DRM → строка таблицы.
    const arr = IFT[col];
    const idx = Math.max(0, 2 + totalDRM);
    if (idx >= arr.length) return false;   // промах
    return arr[idx][1] !== 'PTC';
}

function fireAttack(firegroupUnits, targetHex, hexUnits, units, orchardInSeason = false) {
    // SFF/FPF валидируются вызывающим кодом (engine._handleFire) до adjacency-split.

    // Нет FP (например, только лидер в FG) — стрелять нечем
    const totalFP = calcTotalFirepower(firegroupUnits, targetHex);
    if (totalFP <= 0) {
        console.log('[fireAttack] total FP = 0 — стрелять нечем');
        return null;
    }

    // Геометрический LoS — от каждого хекса стрелков; блокировка хотя бы одного = нет LoS
    const shooterHexes = firegroupUnits.map(u => u.hex);
    const losOk        = shooterHexes.every(h => checkLOS(h, targetHex, orchardInSeason));
    const hindrance    = checkHindrance(shooterHexes, targetHex);
    const los          = losOk && hindrance < 6;
    console.log(`[fireAttack] LOS=${los}`);
    if (!los) {
        console.log('[fireAttack] нет LOS — огонь невозможен');
        return { changes: {} };
    }

    const baseTem       = calcTEM(targetHex, hexUnits);
    const shooterHexesForHA = firegroupUnits.map(u => u.hex);
    const ha                = calcHeightAdvantage(shooterHexesForHA, targetHex, hexUnits);
    const tem           = baseTem > 0 ? baseTem : ha;
    let shield = false;
    if (firegroupUnits.length > 0) {
        const sHex = firegroupUnits[0].hex;
        shield = _los_stays_on_road_in_Orchard(sHex, targetHex, _hexLine(sHex, targetHex));
    }
    const ffnam         = hexUnits.length > 0 ? calcFFNAM(hexUnits[0]) : 0;
    const ffmoRaw       = hexUnits.length > 0 ? calcFFMO(hexUnits[0], targetHex, shield) : 0;
    const ffmo          = (ha > 0 || hindrance > 0) ? 0 : ffmoRaw;
    const leadershipDRM = calcLeadershipDRM(firegroupUnits);
    const totalDRM      = tem + hindrance + ffnam + ffmo + leadershipDRM;

    // DM: сломанные цели без DM — если атака могла дать NMC, ставим DM до броска (независимо от исхода).
    if (_attackCouldInflictNMC(firegroupUnits, targetHex, totalDRM)) {
        hexUnits
            .filter(u => u.category === 'infantry' && u.broken && !u.desperationMorale)
            .forEach(u => _placeDM(u));
    }

    console.log(`[fireAttack] TEM=${tem}, HINDRANCE=${hindrance}, FFNAM=${ffnam}, FFMO=${ffmo}, LEADER=${leadershipDRM}, totalDRM=${totalDRM}`);

    const { effect, baseDr, coloredDie, whiteDie } = calcFireEffect(firegroupUnits, targetHex, totalDRM);

    gameLog(`  DRM: TEM=${tem} (${_temTextForLog(targetHex, hexUnits, baseTem, ha)}), HINDRANCE=${hindrance}${_hindranceTextForLog(shooterHexes, targetHex)}, FFNAM=${ffnam}, FFMO=${ffmo}, LEADER=${leadershipDRM}${_leaderBlockedTextForLog(firegroupUnits)} → totalDRM=${totalDRM}`);
    _shootersByHexForLog(firegroupUnits, targetHex);       // юниты по гексам, под каждой группой — дальность и линия
    gameLog(`    total FP=${totalFP}`);                     // сумма по подгруппе — по ней выбирается колонка таблицы огня
    gameLog(`  → effect: ${effect || 'None'}`);

    const changes = applyFireEffect(effect, hexUnits);

    // B# (malfunction) и RoF (сохранение статуса) для weapons в FG
    const weaponsInFG       = firegroupUnits.filter(u => u.category === 'carried');
    const brokenWeapons     = _calc_malfunction(weaponsInFG, baseDr);
    for (const id of brokenWeapons) changes[id] = 'broken';   // флип на brokenSrc через _apply_changes_for_targets
    const weaponsKeepingRoF = _calc_weapons_kept_RoF(weaponsInFG, coloredDie, brokenWeapons);
    const residualFP        = _calc_residual_FP(firegroupUnits, targetHex, hindrance, brokenWeapons, weaponsKeepingRoF);

    // FPF Self-NMC: если FinalFire-стрелки в FG, они (+ directing leaders)
    // проходят NMC с original DR + leadership DRM (k=0, только leader help).
    const fpfShooters = firegroupUnits.filter(u => u.firingStatus === 'FinalFire');
    if (fpfShooters.length > 0) {
        const nmcSubjects = firegroupUnits.filter(u =>
            u.firingStatus === 'FinalFire' || (u.type === 'leader' && _mayLeaderDirect(u, firegroupUnits))   // 3.4: лидер, которому нельзя руководить, не «directing leader»
        );
        console.log(`[FPF NMC] subjects: ${nmcSubjects.map(u => u.id).join(',')}, fixedDr=${baseDr}`);
        gameLog(`    FPF self-NMC: ${nmcSubjects.map(u => `#${u.id}`).join(', ')} roll with the attack DR ${baseDr}`);
        _processMC(nmcSubjects, 0, changes, baseDr);
        _checkLeaderLoss(nmcSubjects, changes);
    }

    return { changes, weaponsKeepingRoF, residualFP, coloredDie, whiteDie };
}

// Стоимость входа в гекс по типу террейна (MF)
const TERRAIN_COST = {
    forest:         2,
    woodenBuilding: 2,
    stoneBuilding:  2,
    brush:          2,
    orchard:        1,
    hill:           1,
    dirtRoad:       1,
    pavedRoad:      1,
};

function isAdjacent(fromHex, targetHex) {
    return hexDistance(fromHex, targetHex) === 1;
}

export function checkOverstack(targetHex, movementGroup, units) {
    let squadCount  = 0;
    let leaderCount = 0;
    // Лимит стека считается per-side (ASL): враждебные юниты в hex'е не влияют на свой лимит.
    const movingSide = movementGroup.length ? units[movementGroup[0]].side : null;

    const countUnit = (u) => {
        if (u.type === 'leader') {
            leaderCount += 1;
        } else if (u.type === 'squad') {
            const half = u.size === 'halfSquad' || u.size === 'crew';
            squadCount += half ? 0.5 : 1;
        }
    };

    Object.values(units).forEach(u => {
        if (movementGroup.includes(u.id)) return;
        if (movingSide && u.side !== movingSide) return;   // чужая сторона не считается
        const inTargetHex = u.hex && isSameHex(u.hex, targetHex);
        if (!inTargetHex) return;
        countUnit(u);
    });

    movementGroup.forEach(id => countUnit(units[id]));

    if (squadCount  > 3) return false;
    if (leaderCount > 4) return false;
    return true;
}

// принимает overrideTerrain (UseWoods='forest' / UseRoad='dirtRoad' / null=обычный)
export function _isRoadHex(hex, overrideTerrain = null) {
    if (overrideTerrain) {
        return overrideTerrain === 'dirtRoad' || overrideTerrain === 'pavedRoad';
    }
    const terrain = terrainAt(hex.col, hex.row);
    return terrain.includes('dirtRoad') || terrain.includes('pavedRoad');
}

// гекс содержит Woods-Road — надо спросить игрока (UseWoods / UseRoad)
export function _hasWoodsRoad(targetHex) {
    return terrainAt(targetHex.col, targetHex.row).includes('Woods-Road');
}

function _all_path_is_road(path) {
    return path.every(p => p.isRoad);
}

function hasLeader(mg, units) {
    return mg.some(id => units[id].type === 'leader');
}

// linker — соседний non-leader юнит в FG
function _check_link_for_firing_group(unit, fg, units) {
    return fg.some(id => {
        const u = units[id];
        if (u.type === 'leader') return false;
        return hexDistance(u.hex, unit.hex) === 1;
    });
}

// тот же гекс, что у любого FG-юнита
function _check_if_unit_is_in_same_hex_as_fg(unit, fg, units) {
    return fg.some(id => {
        const u = units[id];
        return isSameHex(u.hex, unit.hex);
    });
}

function road_bonus_is_possible(targetHex, u, overrideTerrain = null) {
    if (u.usedWoodsRoad) return false;   // использовал Woods-Road защиту → нет road bonus
    // Smoke в target hex → +1 MF при входе → road bonus не применяется (правило 1.2.5)
    const targetTerrain = terrainAt(targetHex.col, targetHex.row);
    if (targetTerrain.some(t => SMOKE_DRM[t])) return false;
    return _isRoadHex(targetHex, overrideTerrain) && _all_path_is_road(u.path) && u.roadBonus === 1;
}

function lead_bonus_is_possible(u, mg, units) {
    return u.leaderBonus > 0 && hasLeader(mg, units);
}

// Стоимость входа в targetHex с учётом откуда приходим (нужно для crestLine)
// overrideTerrain — игрок явно выбрал тип (UseWoods/UseRoad) для Woods-Road гекса
function checkCost(targetHex, fromHex, overrideTerrain = null) {
    let targetTerrain = terrainAt(targetHex.col, targetHex.row);

    // Smoke в target hex → +1 MF при входе (правило: не за выход).
    // Считаем ДО overrideTerrain — smoke живёт в overlay независимо от Woods-Road выбора.
    const smokeExtra = targetTerrain.some(t => SMOKE_DRM[t]) ? 1 : 0;

    // Woods-Road: игрок выбрал UseWoods/UseRoad → террейн интерпретируется одним типом
    if (overrideTerrain) targetTerrain = [overrideTerrain];

    // crestLine — особый случай: цена зависит от того, поднимаемся ли мы или спускаемся
    if (targetTerrain.includes('crestLine')) {
        // другие террейны в гексе (без самого crestLine) — задают базовую цену
        const others = targetTerrain.filter(t => t !== 'crestLine');
        // others.map(...) — превращаем массив имён террейнов в массив их стоимостей
        //   t => TERRAIN_COST[t] ?? 1   — подставляем 1 если террейна нет в TERRAIN_COST
        // Math.max(...arr) — берём наибольшее (если в гексе несколько террейнов,
        //   двигаемся по самому дорогому: forest+hill → 2, а не 1)
        // если other пуст (чистый crestLine) — открытое поле, стоимость 1
        const baseCost = others.length === 0
            ? 1
            : Math.max(...others.map(t => TERRAIN_COST[t] ?? 1));

        // если приходим сверху (с hill или другого crestLine) — обычная цена,
        // иначе подъём по crestLine стоит вдвое
        const fromTerrain = terrainAt(fromHex.col, fromHex.row);
        const fromAbove   = fromTerrain.includes('hill') || fromTerrain.includes('crestLine');

        return (fromAbove ? baseCost : baseCost * 2) + smokeExtra;
    }

    // open ground — нет ни static, ни dynamic (в т.ч. smoke) → всегда 1
    if (targetTerrain.length === 0) return 1;
    // обычный гекс: максимум по террейнам
    return Math.max(...targetTerrain.map(t => TERRAIN_COST[t] ?? 1)) + smokeExtra;
}

function mf_after_move(unit, targetHex, overrideTerrain = null) {
    return unit.mf - checkCost(targetHex, unit.hex, overrideTerrain);
}

// Portage penalty (4.0): PP possessed weapons сверх IPC → штраф MF.
// Считается динамически при каждом move-check — drop/pickup оружия сразу меняет excess.
function _portageExcess(u, units, mg = null) {
    if (u.category !== 'infantry') return 0;
    const possessedPP = Object.values(units)
        .filter(w => w.category === 'carried' && w.possessorId === u.id)
        .reduce((s, w) => s + (w.portagePoints ?? 0), 0);

    // SMC contribution: каждый Good Order лидер в MG добавляет +1 IPC ОДНОЙ MMC —
    // той, которой это реально нужно (у кого максимальный перевес без бонуса).
    // Так результат не зависит от порядка добавления в MG: игрок, скорее всего, хочет,
    // чтобы лидер помогал тому, кто тащит тяжёлое, а не первому попавшемуся.
    let smcBonus = 0;
    if (mg && u.type === 'squad') {
        // Все MMC (squad'ы) в MG — кандидаты на SMC-бонус.
        const mmcsInMg = mg.filter(id => units[id].type === 'squad');
        // Для каждой считаем «перевес» без SMC-бонуса: possessedPP − baseIPC (учитывая CX).
        const needs = mmcsInMg.map(id => {
            const squad = units[id];
            const pp = Object.values(units)
                .filter(w => w.category === 'carried' && w.possessorId === id)
                .reduce((s, w) => s + (w.portagePoints ?? 0), 0);
            const baseIpc = squad.ipc - (squad.exhausted ? 1 : 0);   // CX → -1 IPC
            return { id, excess: Math.max(0, pp - baseIpc) };
        });
        // Сортируем по убыванию «нужды»; побеждает MMC с наибольшим перевесом.
        needs.sort((a, b) => b.excess - a.excess);
        const chosen = needs[0]?.id;
        // Если текущий юнит — тот самый выбранный, выдаём ему бонус = количество Good Order лидеров в MG.
        if (chosen === u.id) {
            smcBonus = mg.filter(id => {
                const l = units[id];
                return l.type === 'leader' && !l.broken && !l.pinned && !l.wounded;
            }).length;
        }
    }
    const baseIPC = u.ipc - (u.exhausted ? 1 : 0);   // CX → IPC -1
    const effectiveIPC = Math.max(0, baseIPC + smcBonus);
    return Math.max(0, possessedPP - effectiveIPC);
}

// Новый mf после хода (с учётом реактивно потраченных бонусов).
// null => "нет реакции" — двигаться нельзя.
function calc_mf(u, targetHex, mg, units, overrideTerrain = null) {
    const rawM   = mf_after_move(u, targetHex, overrideTerrain);
    const excess = _portageExcess(u, units, mg);
    // effective m: доступный MF (u.mf - excess) минус cost. По нему проверяем бонусы.
    const m = rawM - excess;

    // Возврат сырой u.mf - cost (без excess), чтобы не bakes penalty в u.mf → dynamic.
    if (m >= 0) return rawM;

    if (m === -1 && lead_bonus_is_possible(u, mg, units))                                                return 0;
    if (m === -1 && !lead_bonus_is_possible(u, mg, units) && road_bonus_is_possible(targetHex, u, overrideTerrain) && u.leaderBonus ==1 )       return null;
    if (m === -1 && !lead_bonus_is_possible(u, mg, units) && road_bonus_is_possible(targetHex, u, overrideTerrain))       return 0;
    if (m === -1)                                                                                       return null;

    if (m === -2 && lead_bonus_is_possible(u, mg, units) && u.leaderBonus === 2)                         return 0;
    if (m === -2 && lead_bonus_is_possible(u, mg, units) && u.leaderBonus === 1 && road_bonus_is_possible(targetHex, u, overrideTerrain)) return 0;
    if (m === -2)                                                                                       return null;

    if (m === -3 && lead_bonus_is_possible(u, mg, units) && u.leaderBonus === 2 && road_bonus_is_possible(targetHex, u, overrideTerrain)) return 0;
    if (m === -3)                                                                                       return null;

    return null;
}

// Остаток leaderBonus после хода
function calc_leader_bonus(u, targetHex, mg, units, overrideTerrain = null) {
    const rawM   = mf_after_move(u, targetHex, overrideTerrain);
    const excess = _portageExcess(u, units, mg);
    const m = rawM - excess;

    if (!hasLeader(mg, units))                  return u.leaderBonus;
    if (!lead_bonus_is_possible(u, mg, units))  return u.leaderBonus;

    if (m === -3 && road_bonus_is_possible(targetHex, u, overrideTerrain) && u.leaderBonus === 2) return 0;
    if (m === -2 && road_bonus_is_possible(targetHex, u, overrideTerrain) && u.leaderBonus === 1) return 0;

    if (m >= 0) return u.leaderBonus;

    return u.leaderBonus + m;   // включает m == -2 и -1
}

// Остаток roadBonus после хода
function calc_road_bonus(u, targetHex, mg, units, overrideTerrain = null) {
    const rawM   = mf_after_move(u, targetHex, overrideTerrain);
    const excess = _portageExcess(u, units, mg);
    const m = rawM - excess;

    if (m === -1 && road_bonus_is_possible(targetHex, u, overrideTerrain) && !hasLeader(mg, units))     return 0;
    if (m === -1 && road_bonus_is_possible(targetHex, u, overrideTerrain) && u.leaderBonus === 0)       return 0;
    if (m === -2 && road_bonus_is_possible(targetHex, u, overrideTerrain) && u.leaderBonus === 1)       return 0;
    if (m === -3 && road_bonus_is_possible(targetHex, u, overrideTerrain) && u.leaderBonus === 2)       return 0;

    return u.roadBonus;
}

function calc_mf_per_unit(mg, units, targetHex, result, overrideTerrain = null) {
    let no_reaction = false;
    mg.forEach(id => {
        const mf = calc_mf(units[id], targetHex, mg, units, overrideTerrain);
        if (mf === null) no_reaction = true;
        result[id] = { mf };
    });
    if (no_reaction) return null;
    return result;
}

function calc_leader_bonus_per_unit(mg, units, result, targetHex, overrideTerrain = null) {
    mg.forEach(id => {
        result[id].leaderBonus = calc_leader_bonus(units[id], targetHex, mg, units, overrideTerrain);
    });
    return result;
}

function calc_road_bonus_per_unit(mg, units, result, targetHex, overrideTerrain = null) {
    mg.forEach(id => {
        result[id].roadBonus = calc_road_bonus(units[id], targetHex, mg, units, overrideTerrain);
    });
    return result;
}

export const Rules = {
    checkIfAddingToMovementGroupIsValid(unit, movementStackHex, movingSide, mg, units) {
        if (unit.pinned)    {
            console.log(`Не можем двигаться этим юнитом - юнит pinned (${unit.id})`);
            gameLog(`unit #${unit.id} ${unit.type} cannot be added to Move Group — unit is pinned`);
            return false;
        }
        if (unit.broken)    {
            console.log(`Не можем двигаться этим юнитом - юнит broken (${unit.id})`);
            gameLog(`unit #${unit.id} ${unit.type} cannot be added to Move Group — unit is broken`);
            return false;
        }
        if (unit.prepFired) {
            console.log(`Не можем двигаться этим юнитом - стрелял в PFPh (${unit.id})`);
            gameLog(`unit #${unit.id} ${unit.type} cannot be added to Move Group — fired in PFPh`);
            return false;
        }
        if (unit.movementCompleted) {
            console.log(`Не можем двигаться этим юнитом - уже закончил движение в MPh (${unit.id})`);
            gameLog(`unit #${unit.id} ${unit.type} cannot be added to Move Group — already finished moving this MPh`);
            return false;
        }

        const isInSameHex = unit.hex.col === movementStackHex.col &&
                            unit.hex.row === movementStackHex.row;
        if (!isInSameHex) {
            console.log(`Не можем двигаться этим юнитом - он в (${unit.hex.col},${unit.hex.row}), а группа формируется в (${movementStackHex.col},${movementStackHex.row})`);
            gameLog(`unit #${unit.id} ${unit.type} cannot be added to Move Group — different hex (${unit.hex.col}-${unit.hex.row}) than the group's (${movementStackHex.col}-${movementStackHex.row})`);
            return false;
        }
        if (unit.side !== movingSide) {
            console.log(`Не можем двигаться этим юнитом - чужая сторона (${unit.side}, ждём ${movingSide})`);
            return false;
        }

        // не смешиваем двинувшихся с не-двинувшимися
        if (mg && mg.length > 0) {
            const mgMoved = mg.some(id => units[id].hasStartedMoving);
            if (mgMoved !== unit.hasStartedMoving) {
                console.log(`Не можем добавить ${unit.id} - группа уже начала движение, а этот юнит ещё нет (или наоборот)`);
                gameLog(`unit #${unit.id} ${unit.type} cannot be added to Move Group — mix of moved and not-yet-moved units. Finish moving of previous units first.`);
                return false;
            }
        }
        return true;
    },

    checkIfAddingToFireGroupIsValid(unit, firingSide, fg, units) {
        // сломанный юнит (пехота или weapon) — не стреляет
        if (unit.broken) {
            gameLog(`unit #${unit.id} ${unit.type} cannot be added to Fire Group — unit is broken`);
            return false;
        }

        // В DFPh юнит или оружие с FinalFire counter не может стрелять (правило Final Fire)
        if (PhaseManager.getPhase() === 'defensiveFire' &&
            unit.firingStatus === 'FinalFire') {
            gameLog(`unit #${unit.id} ${unit.type} cannot be added to Fire Group — Final Fire counter in DFPh`);
            return false;
        }

        // PFPh: юнит, уже отстрелявшийся в этой PFPh, стрелять повторно не может.
        // Weapon, удержавший RoF (prepFired=false), сюда не попадёт и сможет стрельнуть снова.
        if (PhaseManager.getPhase() === 'prepFire') {
            if (unit.prepFired) {
                gameLog(`unit #${unit.id} ${unit.type} cannot be added to Fire Group — already fired in PFPh`);
                return false;
            }
        }

        // AFPh (Advancing Fire) ограничения:
        //   — юнит, стрелявший в PFPh (prepFired) — не может.
        //   — юнит, уже стрелявший в AFPh (advFired) — не может ("no weapon fires more than once").
        //   — MMG/HMG, если possessor двигался в MPh — не может.
        if (PhaseManager.getPhase() === 'advancingFire') {
            if (unit.prepFired) {
                gameLog(`unit #${unit.id} ${unit.type} cannot be added to Fire Group — already fired in PFPh`);
                return false;
            }
            if (unit.advFired)  {
                gameLog(`unit #${unit.id} ${unit.type} cannot be added to Fire Group — already fired in AFPh`);
                return false;
            }
            if (unit.category === 'infantry' && unit.hasStartedMoving && false) { /* infantry не блокируется движением в AFPh */ }
        }

        if (unit.category === 'carried') {
            // валяется без хозяина
            if (!unit.possessorId) {
                gameLog(`weapon #${unit.id} ${unit.type} cannot be added to Fire Group — weapon has no possessor`);
                return false;
            }
            const possessor = units[unit.possessorId];
            // хозяин не в форме — оружие не стреляет
            if (possessor.broken || possessor.pinned) {
                gameLog(`weapon #${unit.id} ${unit.type} cannot be added to Fire Group — possessor is broken/pinned`);
                return false;
            }
            // Национальность weapon = национальность possessor'а (можно владеть трофейным)
            if (possessor.side !== firingSide) {
                gameLog(`weapon #${unit.id} ${unit.type} cannot be added to Fire Group — possessor is on the wrong side`);
                return false;
            }

            // AFPh: MMG/HMG не могут стрелять если оружие двигалось в MPh (сам weapon, не possessor).
            if (PhaseManager.getPhase() === 'advancingFire' &&
                (unit.mgClass === 'MMG' || unit.mgClass === 'HMG') &&
                unit.movedThisMPh) {
                gameLog(`weapon #${unit.id} ${unit.type} cannot be added to Fire Group — MMG/HMG moved this MPh (no AFPh fire)`);
                return false;
            }
            // AFPh: weapon уже стрелял в AFPh?
            if (PhaseManager.getPhase() === 'advancingFire' && unit.advFired) {
                gameLog(`weapon #${unit.id} ${unit.type} cannot be added to Fire Group — weapon already fired in AFPh`);
                return false;
            }
            // AFPh: possessor стрелял в PFPh → его weapon тоже не может.
            if (PhaseManager.getPhase() === 'advancingFire' && possessor.prepFired) {
                gameLog(`weapon #${unit.id} ${unit.type} cannot be added to Fire Group — possessor fired in PFPh`);
                return false;
            }
        } else {
            // Своя национальность у пехоты
            if (unit.side !== firingSide) {
                gameLog(`unit #${unit.id} ${unit.type} cannot be added to Fire Group — wrong side (${unit.side}, expected ${firingSide})`);
                return false;
            }
        }

        // Общие правила смежности (те же для пехоты и weapon)
        if (!fg || fg.length === 0) return true;
        if (_check_if_unit_is_in_same_hex_as_fg(unit, fg, units)) return true;
        if (_check_link_for_firing_group(unit, fg, units)) return true;
        gameLog(`unit #${unit.id} ${unit.type} cannot be added to Fire Group — not adjacent to current FG`);
        return false;
    },

    checkDoubleTimeCapability(id, units) {
        const u = units[id];
        if (u.type !== 'squad' && u.type !== 'leader') return false;
        if (u.broken || u.pinned || u.wounded || u.exhausted) return false;
        if (u.hasStartedMoving) return false;
        if (u.assaultMovement) return false;
        if (u.wasExhaustedLastTurn) return false;   // A8.2: нельзя DT если в прошлой MPh юнит был CX
        return true;
    },

    checkIfDoubleTimeForMovementGroupIsValid(mg, units) {
        if (mg.length === 0) return false;
        return mg.every(id => this.checkDoubleTimeCapability(id, units));
    },

    checkAssaultMovementCapability(id, units) {
        const u = units[id];
        if (u.type !== 'squad' && u.type !== 'leader') return false;
        if (u.broken || u.pinned || u.wounded || u.exhausted) return false;
        if (u.hasStartedMoving) return false;
        if (u.doubleTime) return false;
        return true;
    },

    checkIfAssaultMovementForMovementGroupIsValid(mg, units) {
        if (mg.length === 0) return false;
        return mg.every(id => this.checkAssaultMovementCapability(id, units));
    },

    checkDropCapability(mg, units) {
        return mg.some(id => Object.values(units).some(
            unit => unit.category === 'carried' && unit.possessorId === id
        ));
    },

    // Ищет пару (юнит из MG, оружие в его hex) для попытки Recover.
    // MVP: первый годный юнит × первое годное оружие.
    // Возвращает { unitId, weaponId } или null.
    findRecoverCandidate(mg, units) {
        for (const uid of mg) {
            const u = units[uid];
            if (u.category !== 'infantry') continue;   // carried сами не подбирают
            // На Recover нужен 1 MF: свой MF + бонус лидера (если в группе есть лидер).
            const leaderBonusAvailable = hasLeader(mg, units) ? u.leaderBonus : 0;
            if (u.mf + leaderBonusAvailable < 1) continue;
            // Ищем в hex'e юнита unpossessed weapon, ещё не двигавшееся в этой MPh
            const weapon = Object.values(units).find(w =>
                w.category === 'carried' &&
                w.possessorId === null &&
                !w.movedThisMPh &&
                w.hex && isSameHex(w.hex, u.hex)
            );
            if (weapon) return { unitId: uid, weaponId: weapon.id };
        }
        return null;
    },

    rollRecoverAttempt(u) {
        const raw = _rollD6_();
        const dr  = raw + (u.exhausted ? 1 : 0);
        const success = dr < 6;
        console.log(`[recover] ${u.id}: dr=${raw}${u.exhausted ? '+1 CX' : ''}=${dr} → ${success ? 'ok' : 'fail'}`);
        const cxNote  = u.exhausted ? ' + 1 CX' : '';
        const outcome = success ? 'success' : 'fail';
        gameLog(`    Recovery #${u.id} ${u.type}: DR ${raw}${cxNote} = ${dr} → ${outcome}`);
        return { success };
    },

    // Repair одного оружия (RPh): dr ≤ repairNumber → repaired; dr === 6 → permanent elimination; иначе fail.
    rollRepairAttempt(weapon) {
        const dr = _rollD6_();
        if (dr === 6)                  return { result: 'eliminated', dr };
        if (dr <= weapon.repairNumber) return { result: 'repaired',   dr };
        return { result: 'fail', dr };
    },

    // Rally (self или unit): dr + selfPenalty (1 для self-rally, 0 для unit-rally) + 4 (DM)
    // + (-1 если woods/building) + leaderDRM (0 для self-rally).
    // Pass если итог ≤ brokenMorale. Original dr === 12 → CR (обрабатывает caller).
    rollRallyAttempt(unit, { selfPenalty = 0, leaderDRM = 0, kind = 'Rally' } = {}) {
        const dr = roll2d6();
        const terrain = terrainAt(unit.hex.col, unit.hex.row);
        const inCover = terrain.includes('forest') || terrain.includes('woodenBuilding') || terrain.includes('stoneBuilding');
        const drmDM      = unit.desperationMorale ? 4 : 0;
        const drmTerrain = inCover ? -1 : 0;
        const final = dr + selfPenalty + drmDM + drmTerrain + leaderDRM;
        const pass  = final <= unit.brokenMorale;
        console.log(`[${kind}] ${unit.id}: dr=${dr}${selfPenalty?`+${selfPenalty}self`:''}${drmDM?`+${drmDM}DM`:''}${drmTerrain?`${drmTerrain}cover`:''}${leaderDRM?`${leaderDRM>0?'+':''}${leaderDRM}leader`:''}=${final} vs brokenMorale=${unit.brokenMorale} → ${pass?'rallied':'fail'}`);
        const parts = [`DR ${dr}`];                                   // из чего сложился итог
        if (selfPenalty) parts.push(`self +${selfPenalty}`);
        if (drmDM)       parts.push(`DM +${drmDM}`);
        if (drmTerrain)  parts.push(`cover ${drmTerrain}`);
        if (leaderDRM)   parts.push(`leader ${leaderDRM}`);
        const verdict = pass ? 'rallied' : 'failed';
        gameLog(`    ${kind} #${unit.id} ${unit.type}: ${parts.join(', ')} = ${final} vs broken morale ${unit.brokenMorale} → ${verdict}`);
        return { pass, originalTwelve: dr === 12 };
    },

    calcLeadershipDRM,

    checkPlaceSmokeCapability(id, units, mg = null) {
        const u = units[id];
        if (u.type !== 'squad') return false;
        if (!u.smokeExponent)   return false;   // нет SE — не может размещать
        if (u.smokeAttempted)   return false;   // уже пытался в этом MPh
        if (u.broken || u.pinned || u.wounded) return false;   // CX допускается — +1 DRM учтён в rollSmokePlacementAttempts
        // Доступный MF = свой MF + бонус лидера (если в группе есть лидер) − перегруз по оружию.
        const leaderBonusAvailable = (mg !== null && hasLeader(mg, units)) ? u.leaderBonus : 0;
        if (u.mf + leaderBonusAvailable - _portageExcess(u, units, mg) < 1) return false;
        return true;
    },

    checkIfPlaceSmokeForMovementGroupIsValid(mg, units) {
        if (mg.length === 0) return false;
        return mg.some(id => this.checkPlaceSmokeCapability(id, units, mg));   // хотя бы один способен → показываем кнопку
    },

    // Роллит dr для попытки размещения дыма юнитами из mg по очереди — до первого успеха.
    // Возвращает { [id]: { success, mfEnded, rawDr, drmDr, smokeExponent, cx } } только для тех, кто бросал.
    // State-мутации делает engine.
    rollSmokePlacementAttempts(units, unitIds, mfCost = 1) {
        const results = {};
        for (const id of unitIds) {
            const u = units[id];
            if (!this.checkPlaceSmokeCapability(id, units, unitIds)) continue;
            const leaderBonusAvailable = hasLeader(unitIds, units) ? u.leaderBonus : 0;
            if (u.mf + leaderBonusAvailable - _portageExcess(u, units, unitIds) < mfCost) continue;

            const rawDr = _rollD6_();
            const drmDr = u.exhausted ? rawDr + 1 : rawDr;
            const success = drmDr <= u.smokeExponent;
            console.log(`[smoke] ${id}: dr=${rawDr}${u.exhausted ? '+1 CX' : ''}=${drmDr} vs SE=${u.smokeExponent} → ${success ? 'placed' : 'failed'}`);
            results[id] = { success, mfEnded: rawDr === 6, rawDr, drmDr, smokeExponent: u.smokeExponent, cx: u.exhausted };
            // Дым поставлен — второй в этот гекс ставить нельзя: остальные юниты не бросают и MF не тратят.
            if (success) break;
        }
        return results;
    },

    _isRoadHex,
    _hasWoodsRoad,
    _all_path_is_road,
    hasLeader,
    calcFirepower,
    checkCost,
    checkOverstack,

    // огонь
    fireAttack,
    checkSFFValid: _check_SFF_valid,
    checkFPFValid: _check_FPF_valid,
    checkDFPhFinalFireValid: _check_DFPh_FinalFire_valid,
    check_separate_attack:   _check_separate_attack,
    check_shots_exceed_mf:   _check_shots_exceed_mf,
    mustRoutCause,
    SMOKE_LEVEL,
    smokeLevelInHex,
    buildKEUList,
    checkHindrance,
    checkLOS,
    findRoutShelter,
    interdictionAttack,
    ccOddsColumn,
    ccKillNumber,
    check_if_both_sides_still_in_hex,
    isAmbushEligibleHex,
    rollAmbush,
    roll2d6,
    check_KEU_range_and_adjacency,
    _portageExcess,
    legalRoutNeighbors,
    calc_hex_to_every_hex_dist_map,
    pickNearestShelters,
    selectShelters,
    findKeuNotFarther,
    residualAttack,
    filter_hexes_with_Los,
    array_of_adjacent_Hexes_arrays,
    breakdownCheckNoLoS,
    directingLeaders,
    hexInList: _hexInList,

    arrangeMovement(ctx) {
        if (ctx.movementGroup.length === 0) {
            console.log('[move] MG пусто');
            gameLog('Move rejected: Move Group is empty');
            return null;
        }

        const fromHex = ctx.units[ctx.movementGroup[0]].hex;
        if (!isAdjacent(fromHex, ctx.targetHex)) {
            console.log(`[move] target (${ctx.targetHex.col},${ctx.targetHex.row}) не соседний с (${fromHex.col},${fromHex.row})`);
            gameLog(`Move rejected: target ${ctx.targetHex.col}-${ctx.targetHex.row} is not adjacent to ${fromHex.col}-${fromHex.row}`);
            return null;
        }
        if (!checkOverstack(ctx.targetHex, ctx.movementGroup, ctx.units)) {
            console.log(`[move] overstack в target hex (макс 3 squads / 4 leaders)`);
            gameLog('Move rejected: overstack in target hex (max 3 squads / 4 leaders)');
            return null;
        }
        // Запрет входа в hex с вражеской infantry (не Melee в MPh). Оружие на земле не считается.
        const movingSide = ctx.units[ctx.movementGroup[0]].side;
        const enemyInfantryInTarget = Object.values(ctx.units).some(u =>
            u.category === 'infantry' && u.side !== movingSide && isSameHex(u.hex, ctx.targetHex)
        );
        if (enemyInfantryInTarget) {
            console.log(`[move] blocked: enemy infantry в target hex (${ctx.targetHex.col},${ctx.targetHex.row})`);
            gameLog(`Move rejected: enemy infantry in target hex ${ctx.targetHex.col}-${ctx.targetHex.row}`);
            return null;
        }

        const overrideTerrain = ctx.overrideTerrain || null;

        // Assault Move-ограничения: только 1 шаг, и нельзя съесть весь MF
        for (const id of ctx.movementGroup) {
            const u = ctx.units[id];
            if (!u.assaultMovement) continue;
            // Юнит на AM уже сделал свой единственный шаг: после шага с AM arrangeMovement ставит ему movementCompleted.
            // Трата MF на дым шагом не считается — дым movementCompleted не ставит.
            if (u.movementCompleted) {
                console.log(`[move] Assault Move: ${id} уже начал движение — нельзя`);
                gameLog(`Move rejected: unit #${id} ${u.type} on Assault Move already moved`);
                return null;
            }
            if (u.mf - checkCost(ctx.targetHex, u.hex, overrideTerrain) - _portageExcess(u, ctx.units, ctx.movementGroup) <= 0) {
                console.log(`[move] Assault Move: ${id} истратил бы весь MF (запрещено правилом Assault Move)`);
                gameLog(`Move rejected: unit #${id} ${u.type} on Assault Move would spend all MF (not allowed)`);
                return null;
            }
        }

        let result = {};
        result = calc_mf_per_unit(ctx.movementGroup, ctx.units, ctx.targetHex, result, overrideTerrain);
        if (result === null) {
            // Детальный лог: кто именно не может и почему
            for (const id of ctx.movementGroup) {
                const u = ctx.units[id];
                const cost   = checkCost(ctx.targetHex, u.hex, overrideTerrain);
                const excess = _portageExcess(u, ctx.units, ctx.movementGroup);
                const eff    = u.mf - excess - cost;
                const m      = calc_mf(u, ctx.targetHex, ctx.movementGroup, ctx.units, overrideTerrain);
                if (m === null) {
                    console.log(`[move] ${id}: mf=${u.mf} excess=${excess} cost=${cost} → effective=${eff}, бонусы не покрывают (leaderBonus=${u.leaderBonus}, roadBonus=${u.roadBonus})`);
                    gameLog(`Move rejected: unit #${id} ${u.type} not enough MF (mf=${u.mf}, excess=${excess}, cost=${cost}, effective=${eff}; bonuses don't cover)`);
                }
            }
            return null;
        }

        result = calc_leader_bonus_per_unit(ctx.movementGroup, ctx.units, result, ctx.targetHex, overrideTerrain);
        result = calc_road_bonus_per_unit (ctx.movementGroup, ctx.units, result, ctx.targetHex, overrideTerrain);

        // финализация
        for (const id in result) {
            result[id].hasStartedMoving = true;
        }
        for (const id in result) {
            const u = ctx.units[id];
            const newPath = [...u.path, { hex: ctx.targetHex, isRoad: _isRoadHex(ctx.targetHex, overrideTerrain) }];

            const effMf = result[id].mf - _portageExcess(u, ctx.units, ctx.movementGroup);

            result[id].movementCompleted = false;

            if (effMf <= 0 &&
                !hasLeader(ctx.movementGroup, ctx.units) &&
                !_all_path_is_road(newPath)) {
                result[id].movementCompleted = true;
            }

            if (effMf <= 0 &&
                !hasLeader(ctx.movementGroup, ctx.units) &&
                _all_path_is_road(newPath) &&
                result[id].roadBonus === 0) {
                result[id].movementCompleted = true;
            }

            if (effMf <= 0 &&
                hasLeader(ctx.movementGroup, ctx.units) &&
                result[id].leaderBonus === 0 &&
                !_all_path_is_road(newPath)) {
                result[id].movementCompleted = true;
            }

            if (effMf <= 0 &&
                hasLeader(ctx.movementGroup, ctx.units) &&
                result[id].leaderBonus === 0 &&
                _all_path_is_road(newPath) &&
                result[id].roadBonus === 0) {
                result[id].movementCompleted = true;
            }

            if (u.assaultMovement) {
                result[id].movementCompleted = true;
            }
        }

        return { unitChanges: result };
    }
}
