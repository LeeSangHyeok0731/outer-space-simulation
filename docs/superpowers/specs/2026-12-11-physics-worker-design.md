# 물리 엔진 Web Worker 이전 — 설계 초안 (브레인스토밍 진행 중)

> 상태: **초안**. 아직 사용자 승인 전이며 구현을 시작하지 않았다.
> 성능 개선 2단계다. 1단계(`feat/physics-perf`)는 [2026-12-11-physics-perf-design.md](./2026-12-11-physics-perf-design.md)에 있다.

## 목표

물리 계산 속도 자체는 그대로 둔다. 무거운 상황(512개, 64×)에서도 카메라·UI·천체 움직임이 60fps로 부드럽게 유지되게 한다.

## 사용자가 확정한 결정

1. **2단계 방향**: 물리 엔진을 Worker로 옮긴다. 여러 코어 병렬화와 WASM SIMD는 하지 않는다.
2. **무거울 때의 동작**: 천체는 부드럽게 움직이고 실제 배속은 자동으로 내려간다.
   - Worker는 매 틱 시간 예산(약 12ms) 안에서만 계산한다. 남은 시간은 버린다.
   - 지금도 `MAX_SUBSTEPS` 상한 때문에 512개 64×의 실제 배속은 약 4.7×에 그친다. 그래서 시뮬레이션이 전진하는 속도는 지금과 거의 같다.
   - HUD에 `64× (실제 4.7×)`처럼 실제 배속을 표시한다.
   - 기각한 대안: 128스텝을 한 번에 계산하는 방식(천체가 뚝뚝 끊김), 스냅샷 보간(최대 약 250ms 지연, 구현이 복잡함).

## 접근 방식 (제안함, 사용자 승인 대기)

**A. postMessage + transferable ArrayBuffer 핑퐁**을 추천했다.
- 버퍼 2개를 번갈아 쓴다. 512개 기준 프레임당 약 70KB다.
- 서버 헤더를 바꿀 필요가 없다.

기각한 대안:
- **SharedArrayBuffer**: COOP/COEP 헤더가 필요하고 외부 리소스 로딩을 깨뜨릴 수 있다. 읽는 도중 값이 바뀌는 문제(tearing) 때문에 결국 이중 버퍼가 필요하다.
- **메인 스레드에서 시간 예산만 두기**: 렌더링과 16ms를 나눠 써서 실제 배속이 A의 약 절반이 된다.

## 설계 1: 구조 (제안함, 사용자 승인 대기 — 여기서 중단)

```
[메인 스레드]                                [Worker]
Bodies.useFrame
  └ client.sync() ── 버퍼 반납 + 틱 요청 ──▶  WorkerHost: engine.step(실제 경과시간, 예산 ~12ms)
       ◀── 스냅샷(천체 배열·이벤트·simTime·실제 배속) ──┘
  └ 미러 BodyBuffer를 읽어 렌더 (지금과 동일)
UI → client.spawn/setMass/... ──명령──▶  engine에 그대로 적용
```

**엔진 변경**
- `lib/sim/engine.ts`: `step(realDt, budgetMs?)`로 시간 예산을 받는다.
  - 예산을 넘기면 남은 시간은 버린다. 128 상한에 걸렸을 때와 같은 방식이다.
  - 그 틱에 실제로 나간 배속을 기록한다.
  - 다른 물리 코드는 바꾸지 않는다.

**`lib/sim/worker/` (새 폴더, 순수 TS)**
- `protocol.ts`: 명령과 스냅샷 메시지 타입.
- `host.ts`: 엔진을 들고 명령을 처리하고 스냅샷을 만드는 클래스. Worker 없이 Vitest로 테스트한다.
- `client.ts`: 메인 쪽 대리인.
  - 미러 `bodies`(`BodyBuffer`), `events`, `simTime`, `paused`, `timeScale`을 가진다.
  - 기존 엔진과 같은 이름의 명령 메서드를 제공하고, `sync()`도 가진다.
- `physics.worker.ts`: host를 연결하는 얇은 진입점.

**명령을 어디서 처리하나**
- 프리셋(`applyPreset`)과 무리 소환(`scatterOrbital`/`scatterChaotic`)은 Worker 안에서 실행한다.
  - 이유: 생성 직후 반환된 id와 `engine.bodies`를 바로 읽는다(`findPrimary`, `collapseToBlackHole(id)`).
  - 명령 형태: `{type:'preset', key}`, `{type:'scatter', mode, opts}`.
- 저장(`serialize`)과 궤도 예측(`predictTrajectory`)은 메인의 미러 데이터로 처리한다.
  - `serialize` 본문은 버퍼와 simTime을 받는 공용 함수로 분리해서 재사용한다.

**씬 컴포넌트**
- 대부분 `engine.bodies`를 그대로 읽는다. 바뀌는 곳은 `Bodies.tsx`의 `engine.step(delta)` → `client.sync()` 한 곳뿐이다.
- 새 스냅샷이 없는 프레임에는 미러 `events`를 비운다. 그래야 효과(병합·증발·제트 플레어)가 중복으로 생기지 않는다.

**틱 흐름**
- 메인이 매 프레임 버퍼를 반납하면 Worker가 한 틱을 돈다. 화면이 멈추면(탭 숨김) 물리도 멈춘다. 지금 동작과 같다.
- 일시정지 중에도 명령 반영용 스냅샷은 계속 보낸다.

**Worker 생성**
- `'use client'` 컴포넌트도 서버에서 렌더되므로 `useEffect`에서 생성하고 정리할 때 `terminate`한다.
- StrictMode가 effect를 두 번 실행해도 안전하게 만든다.
- Turbopack 지원 형식을 쓴다: `new Worker(new URL('./physics.worker.ts', import.meta.url))`.
  - 근거: `node_modules/next/dist/docs/01-app/03-api-reference/08-turbopack.md`에 `new Worker()` 지원이 언급돼 있다.

**규칙 문서**
- `.claude/rules/frontend-architecture.md`의 "Bodies가 `engine.step()`의 유일한 호출자" 규칙을 "Bodies가 `client.sync()`의 유일한 호출자"로 고친다.
- 컨텍스트의 `engine` 타입이 `SimulationEngine`에서 클라이언트로 바뀐다는 점도 반영한다.

## 남은 브레인스토밍 단계

1. 설계 1(구조)을 사용자가 승인해야 한다.
2. 설계 2를 제시한다: 오류 처리(Worker 오류 시 콘솔 로그, 폴백은 YAGNI)와 테스트.
   - 테스트는 가짜 port로 client와 host를 이은 통합 테스트로 한다. 소환이 미러에 반영되는지, 이벤트가 한 번만 전달되는지, 예산 초과 시 배속이 내려가는지 확인한다.
3. 이 문서를 확정본으로 정리하고 커밋한다. 그다음 writing-plans로 넘어간다.
4. 브랜치는 `feat/physics-worker`로 하고 `feat/physics-perf` 위에 쌓는다.
5. 모든 개선이 끝나면 `pnpm bench`로 기준선과 비교한다. 사용자의 원래 요청이다.
