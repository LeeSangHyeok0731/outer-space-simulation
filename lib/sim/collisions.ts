import type { BodyBuffer } from './bodies';
import { EventKind, type EventBuffer } from './events';
import { BodyType, C, iscoRadiusKerr, mergeKickSpeed, schwarzschildRadius } from './units';

/**
 * 두 천체가 합쳐지는 거리.
 *
 * 일반 천체끼리는 표면이 닿을 때(반지름 합)다. 블랙홀은 다르다 — **ISCO 안에 들어오면
 * 속도와 무관하게 삼켜진다.** 뉴턴 중력에서는 아무리 가까워도 빠르기만 하면 궤도를 돌 수
 * 있지만, 실제 블랙홀 근처(3 r_s 안쪽)에는 안정 궤도가 존재하지 않고 무엇이든 나선을
 * 그리며 빨려든다. 이 한 줄이 블랙홀을 '검은 항성'이 아니게 만든다.
 */
function captureDistance(b: BodyBuffer, i: number, j: number): number {
  const iBH = b.type[i] === BodyType.BLACK_HOLE;
  const jBH = b.type[j] === BodyType.BLACK_HOLE;

  if (!iBH && !jBH) return b.radius[i] + b.radius[j];

  // 커 흡수: 상대 궤도 각운동량의 방향(부호)이 블랙홀 스핀과 같으면(prograde) ISCO가
  // 좁아져 더 가까이 살아남고, 반대면(retrograde) 넓어져 더 멀리서 잡힌다. (r × v)_y의
  // 부호로 j가 i를 도는 방향을 알아낸다. 스핀 0이면 iscoRadiusKerr가 3 r_s로 수렴한다.
  const rx = b.posX[j] - b.posX[i];
  const rz = b.posZ[j] - b.posZ[i];
  const vrx = b.velX[j] - b.velX[i];
  const vrz = b.velZ[j] - b.velZ[i];
  const orbitSense = Math.sign(rz * vrx - rx * vrz); // j가 i 주위를 도는 방향

  // 블랙홀이 둘이면 각자의 Kerr ISCO 중 더 큰 값이 이긴다.
  let d = 0;
  if (iBH) d = Math.max(d, iscoRadiusKerr(b.mass[i], b.spin[i] * orbitSense));
  // i가 j를 도는 방향은 반대 부호다.
  if (jBH) d = Math.max(d, iscoRadiusKerr(b.mass[j], b.spin[j] * -orbitSense));
  return d;
}

/**
 * j번 천체를 i번 천체에 흡수시킨다. 보존량:
 *   질량   m = m₁ + m₂
 *   운동량 v = (m₁v₁ + m₂v₂) / m
 *
 * 정체성(id·색·타입)과 반지름은 블랙홀 여부에 따라 다르다:
 *   - 블랙홀이 관여하면: 정체성은 블랙홀이 승리, 반지름은 사건의 지평선
 *   - 일반 천체끼리면: 정체성은 무거운 쪽이 승리, 반지름은 부피 보존 r = ∛(r₁³ + r₂³)
 *
 * 고정(pinned)은 예외다 — 고정이 이긴다. 한쪽이라도 고정돼 있으면 합쳐진 천체는
 * 그 고정된 위치에 그대로 머물고 속도 0으로 계속 고정 상태로 남는다. 질량만 불어난다.
 * '닻'으로 쓰려고 고정한 항성이 소행성 하나 맞았다고 풀려버리면 기능 자체가 무의미해진다.
 */
function mergeInto(b: BodyBuffer, i: number, j: number, events?: EventBuffer): void {
  const m1 = b.mass[i];
  const m2 = b.mass[j];
  const m = m1 + m2;
  const inv = 1 / m;

  const iBH = b.type[i] === BodyType.BLACK_HOLE;
  const jBH = b.type[j] === BodyType.BLACK_HOLE;
  const anyBH = iBH || jBH;
  const bothBH = iBH && jBH;

  const iPinned = b.pinned[i] === 1;
  const jPinned = b.pinned[j] === 1;
  const anyPinned = iPinned || jPinned;

  let vx = (m1 * b.velX[i] + m2 * b.velX[j]) * inv;
  let vy = (m1 * b.velY[i] + m2 * b.velY[j]) * inv;
  let vz = (m1 * b.velZ[i] + m2 * b.velZ[j]) * inv;

  let px = (m1 * b.posX[i] + m2 * b.posX[j]) * inv;
  let py = (m1 * b.posY[i] + m2 * b.posY[j]) * inv;
  let pz = (m1 * b.posZ[i] + m2 * b.posZ[j]) * inv;

  // 블랙홀 쌍성 병합의 중력파 반동(킥). 운동량 보존 속도 위에 더한다 —
  // 중력파가 운동량을 실어 나르므로 잔여 블랙홀은 반동한다(운동량은 깨진다, 그게 맞다).
  // 방향은 병합 직전 상대속도(궤도면 방향)로 근사한다. 스핀이 없어 방향만 근사이고,
  // 크기 법칙(mergeKickSpeed, 피치트)은 근사가 아니라 실제 물리다.
  if (bothBH) {
    const rvx = b.velX[j] - b.velX[i];
    const rvy = b.velY[j] - b.velY[i];
    const rvz = b.velZ[j] - b.velZ[i];
    const rspeed = Math.sqrt(rvx * rvx + rvy * rvy + rvz * rvz);
    if (rspeed > 1e-9) {
      const k = mergeKickSpeed(m1, m2) / rspeed; // 정규화 + 크기
      vx += rvx * k;
      vy += rvy * k;
      vz += rvz * k;
    }
  }

  if (anyPinned) {
    // 고정이 이긴다: 킥도 운동량도 무시하고 닻 위치에 속도 0으로 멈춘다.
    const anchor = iPinned && jPinned ? (m2 > m1 ? j : i) : iPinned ? i : j;
    px = b.posX[anchor];
    py = b.posY[anchor];
    pz = b.posZ[anchor];
    vx = 0;
    vy = 0;
    vz = 0;
  }

  // 커 스핀: 결과가 블랙홀이면 잔여 스핀을 정한다. 원본 위치·속도가 아직 살아 있을 때
  // (아래에서 덮어쓰기 전) 계산해 둔다. 궤도 각운동량 L_y(COM 기준) + 입력 블랙홀의
  // 기존 스핀 각운동량(J = a*·M²/C, a* = Jc/GM² 역산)을 합쳐 a* = J·C/M²로 되돌린다.
  let newSpin = 0;
  if (anyBH) {
    const cx = (m1 * b.posX[i] + m2 * b.posX[j]) * inv;
    const cz = (m1 * b.posZ[i] + m2 * b.posZ[j]) * inv;
    const cvx = (m1 * b.velX[i] + m2 * b.velX[j]) * inv;
    const cvz = (m1 * b.velZ[i] + m2 * b.velZ[j]) * inv;
    // (r × v)_y = r_z·v_x − r_x·v_z, 각 천체의 COM 기준 궤도 각운동량
    let J =
      m1 * ((b.posZ[i] - cz) * (b.velX[i] - cvx) - (b.posX[i] - cx) * (b.velZ[i] - cvz)) +
      m2 * ((b.posZ[j] - cz) * (b.velX[j] - cvx) - (b.posX[j] - cx) * (b.velZ[j] - cvz));
    if (iBH) J += (b.spin[i] * m1 * m1) / C;
    if (jBH) J += (b.spin[j] * m2 * m2) / C;
    newSpin = Math.max(-1, Math.min(1, (J * C) / (m * m)));
  }

  const r1 = b.radius[i];
  const r2 = b.radius[j];
  const radius = Math.cbrt(r1 * r1 * r1 + r2 * r2 * r2);

  // 정체성(id·색·타입): 보통은 무거운 쪽이 이기지만, 블랙홀이 있으면 블랙홀이 이긴다.
  const takeJ = iBH !== jBH ? jBH : m2 > m1;
  if (takeJ) {
    b.id[i] = b.id[j];
    b.type[i] = b.type[j];
    b.colR[i] = b.colR[j];
    b.colG[i] = b.colG[j];
    b.colB[i] = b.colB[j];
  }

  b.mass[i] = m;

  if (anyBH) {
    b.type[i] = BodyType.BLACK_HOLE;
    b.radius[i] = schwarzschildRadius(m);
    b.colR[i] = 0;
    b.colG[i] = 0;
    b.colB[i] = 0;
  } else {
    b.radius[i] = radius;
  }
  b.posX[i] = px;
  b.posY[i] = py;
  b.posZ[i] = pz;
  b.velX[i] = vx;
  b.velY[i] = vy;
  b.velZ[i] = vz;
  b.pinned[i] = anyPinned ? 1 : 0;
  if (anyBH) b.spin[i] = newSpin;

  // 블랙홀 쌍성 병합은 잔물결(MERGE), 블랙홀이 일반 천체를 삼키면 흡수 플레어(ISCO_ABSORB).
  // 둘 다 위치는 잔여 블랙홀 자리(pinned면 닻), payload는 잔여 질량. 씬이 각각 다른 시각효과
  // (중력파 링 / 극 제트 플레어)로 반응한다.
  if (bothBH) {
    events?.push(EventKind.MERGE, px, py, pz, m);
  } else if (anyBH) {
    events?.push(EventKind.ISCO_ABSORB, px, py, pz, m);
  }
}

// ─── 사전 검사: 겹친 쌍이 하나라도 있나 (정렬·스윕) ─────────────────────────
//
// 병합은 드문 사건이라 서브스텝 대부분은 "겹친 쌍 없음"으로 끝난다. 그 판정에 O(N²) 전수
// 검사를 쓰면 512개에서 중력 계산만큼(약 1.3ms) 든다. x축으로 정렬한 뒤 구간이 겹치는
// 쌍만 보면(sweep and prune) 약 0.015ms다. 겹친 쌍이 있을 때만 아래 전수 병합 루프를 돈다
// — 병합 순서·결과는 최적화 전과 완전히 같다.
//
// 정렬 상태는 호출 사이에 재사용한다. 천체는 서브스텝마다 조금씩만 움직이므로 직전 순서가
// 거의 정렬돼 있어 삽입 정렬이 사실상 O(N)이다. 인덱스는 항상 0..count-1로 빽빽하므로
// "count 미만인 항목만 남기고 새 인덱스를 뒤에 붙이면" 다른 버퍼나 천체 수 변화에도 순서
// 배열은 늘 올바른 순열이다(정렬만 덜 돼 있을 뿐, 삽입 정렬이 바로잡는다).

let sweepOrder = new Int32Array(0);
let sweepMinX = new Float64Array(0);
let sweepReach = new Float64Array(0);
let sweepCount = 0;

/** 버퍼보다 작으면 키운다. 용량은 고정이라 처음 한 번만 할당된다. */
function ensureSweepCapacity(n: number): void {
  if (sweepOrder.length >= n) return;
  const order = new Int32Array(n);
  order.set(sweepOrder.subarray(0, sweepCount));
  sweepOrder = order;
  sweepMinX = new Float64Array(n);
  sweepReach = new Float64Array(n);
}

/**
 * 천체가 다른 무엇이든 붙잡을 수 있는 최대 거리. 쌍의 포획 거리는 항상 두 값의 합 이하다:
 * 일반끼리는 반지름 합 그대로, 블랙홀이 끼면 그 블랙홀의 ISCO인데 iscoRadiusKerr는 a_eff가
 * 작을수록 커지므로(역행 쪽) a_eff = −|a*|일 때가 가능한 최대다.
 */
function captureReach(b: BodyBuffer, i: number): number {
  return b.type[i] === BodyType.BLACK_HOLE
    ? iscoRadiusKerr(b.mass[i], -Math.abs(b.spin[i]))
    : b.radius[i];
}

/**
 * 포획 거리 안에 든 쌍이 하나라도 있으면 true. resolveCollisions의 판정과 정확히 같다
 * (후보만 걸러낼 뿐, 최종 판정은 같은 captureDistance와 같은 엄격 부등호로 한다).
 */
export function hasCapturePair(b: BodyBuffer): boolean {
  const n = b.count;
  ensureSweepCapacity(n);
  const order = sweepOrder;
  const minX = sweepMinX;
  const reach = sweepReach;
  const px = b.posX;

  if (n !== sweepCount) {
    let w = 0;
    for (let a = 0; a < sweepCount; a++) if (order[a] < n) order[w++] = order[a];
    for (let k = sweepCount; k < n; k++) order[w++] = k;
    sweepCount = n;
  }

  for (let i = 0; i < n; i++) {
    const r = captureReach(b, i);
    reach[i] = r;
    minX[i] = px[i] - r;
  }

  // 구간 시작점(minX) 기준 삽입 정렬. 거의 정렬된 입력이라 대부분 비교 한 번으로 끝난다.
  for (let a = 1; a < n; a++) {
    const k = order[a];
    const key = minX[k];
    let c = a - 1;
    while (c >= 0 && minX[order[c]] > key) {
      order[c + 1] = order[c];
      c--;
    }
    order[c + 1] = k;
  }

  for (let a = 0; a < n; a++) {
    const i = order[a];
    const maxX = px[i] + reach[i];
    for (let c = a + 1; c < n; c++) {
      const j = order[c];
      // 뒤쪽은 시작점이 더 크다 — 여기서 x구간이 안 겹치면 이후도 전부 안 겹친다.
      if (minX[j] >= maxX) break;
      const dx = px[j] - px[i];
      const dy = b.posY[j] - b.posY[i];
      const dz = b.posZ[j] - b.posZ[i];
      // captureDistance는 인자 순서에 따라 스핀 부호가 달라진다 — 전수 루프처럼 항상
      // (작은 인덱스, 큰 인덱스)로 불러야 판정이 정확히 같다.
      const capture = i < j ? captureDistance(b, i, j) : captureDistance(b, j, i);
      if (dx * dx + dy * dy + dz * dz < capture * capture) return true;
    }
  }
  return false;
}

/**
 * 거리 < 반지름 합인 쌍을 모두 병합한다.
 * @returns 병합이 한 번이라도 일어났으면 true (호출자는 가속도를 다시 계산해야 한다)
 */
export function resolveCollisions(b: BodyBuffer, events?: EventBuffer): boolean {
  // 빠른 경로: 겹친 쌍이 없으면 전수 검사를 건너뛴다. 병합이 있을 때만 기존 루프를 돈다.
  if (!hasCapturePair(b)) return false;

  let merged = false;

  for (let i = 0; i < b.count; i++) {
    let j = i + 1;
    while (j < b.count) {
      const dx = b.posX[j] - b.posX[i];
      const dy = b.posY[j] - b.posY[i];
      const dz = b.posZ[j] - b.posZ[i];
      const capture = captureDistance(b, i, j);

      if (dx * dx + dy * dy + dz * dz < capture * capture) {
        mergeInto(b, i, j, events);
        b.removeAt(j); // 마지막 원소가 j 자리로 온다 → j를 증가시키지 않고 다시 검사
        merged = true;
      } else {
        j++;
      }
    }
  }

  return merged;
}
