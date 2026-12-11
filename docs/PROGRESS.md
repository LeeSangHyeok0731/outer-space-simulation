# 진행 상황 (세션 인계 문서)

> 새 세션의 Claude를 위한 문서다. "이거 읽어봐" 하면 여기서 맥락을 복원한다.
> 프로젝트 메모리(`.claude/.../memory/`)도 매 세션 자동 로드된다 — 큰 그림은 거기, 세부는 여기.
> **마지막 갱신: 2026-07-24**

## 이 프로젝트가 뭔가

`outer-space-simulation` — **재미 우선 우주 샌드박스 장난감** (교육용 시뮬레이터 아님). 천체를 던지면 중력으로 끌리고 부딪히면 합쳐지는 N-body 우주. 물리는 "그럴듯하고 안정적"이면 충분하고, 반응성·재미가 우선.

- 설계 근거: `docs/superpowers/specs/2026-07-14-space-sandbox-core-design.md`
- **주의:** 이 Next.js는 학습 데이터와 다른 파괴적 변경이 있음. 프레임워크 코드 짜기 전 `node_modules/next/dist/docs/`의 관련 가이드를 읽을 것 (`AGENTS.md` 강제).

## 아키텍처 (세 경계)

```
lib/sim/          순수 TS 물리 엔진 (React·three·브라우저 API 모름, Vitest 대상)
components/scene/  React Three Fiber (<Canvas> 안, 엔진을 매 프레임 읽어 그림)
components/ui/     DOM 오버레이 (Tailwind, <Canvas> 밖)
state/             SimulationProvider — 엔진 인스턴스 + React UI state
docs/superpowers/  살아있는 설계 문서(specs)·구현 계획(plans)
```

**핵심 불변식:** 천체의 위치·속도는 `useState`에 절대 안 들어간다. 엔진의 `Float64Array`(SoA, `lib/sim/bodies.ts`의 `BodyBuffer`)에만 존재하고, `useFrame`이 매 프레임 읽어 `InstancedMesh`에 직접 쓴다. 시뮬레이션 데이터는 리렌더 0회.

규칙 전문: `.claude/rules/frontend-architecture.md`, `debugging.md`, `ui-conventions.md`, `git-workflow.md`.

## 로드맵 상태 (4단계)

| 단계 | 내용 | 상태 |
|---|---|---|
| 1 | 코어 샌드박스 (N-body·던지기·병합·카메라·시간제어) | ✅ 완료 |
| 2 | 신의 손 (질량 편집·삭제·블랙홀화·위치 고정) | ✅ 완료 |
| 3 | 시나리오 프리셋 + 세이브/로드 | ✅ 완료 |
| 4 | 우주선 조종 (추력·스윙바이) | ⚠️ 미착수 — 사용자가 "안 끌린다", 게임 정체성과 결이 다름. 엔진 훅(`applyImpulse`·`BodyType.SHIP`)만 존재 |

**로드맵상 숙제는 사실상 끝.** 4단계는 보류 상태(사용자·나 모두 이 장난감엔 안 맞는다고 봄).

## 블랙홀 물리 팩 (이 프로젝트의 왕관 보석)

로드맵 밖으로 크게 자란 부분. 이미 있는 것:
- 슈바르츠실트 반지름, **ISCO 흡수**(3 r_s, 속도 무관), 호킹 증발(∝M³), 병합 킥(Fitchett 질량비 법칙)
- 광자 구, 중력 시간 지연, **중력 렌즈**, **조석 파괴(스파게티화 스트림)**, 강착원반, 실제 단위 표시
- 이벤트 시스템(`lib/sim/events.ts`): EVAPORATION·MERGE·TIDAL·**ISCO_ABSORB**, 씬(`EffectsController`·`Jets`)이 읽어 시각효과 스폰

### 확장 3종 (2026-07-22~24 완료, PR #10·#11·#12)
1. **도플러 비밍** (`AccretionDisks.tsx`) — 원반에서 다가오는 쪽 밝고 푸르게/멀어지는 쪽 어둡고 붉게. **시점 의존**(v̂·ŝ 내적). 셰이더 없이 메시 풀 + 정점 색. 설계: `specs/2026-07-22-doppler-beaming-design.md`
2. **상대론적 제트** (`Jets.tsx` + `ISCO_ABSORB` 이벤트) — 극(±Y) 쌍둥이 빔, 평소 희미하고 **삼킬 때 플레어**(flare를 블랙홀 id로 추적·감쇠). 설계: `specs/2026-07-23-relativistic-jets-design.md`
3. **커 블랙홀 스핀** (`spin` 필드 등) — `a*`∈[−1,1], 병합에서 자연 발생(`a*=Jc/GM²`), **스핀 의존 ISCO**(pro 0.5r_s~retro 4.5r_s), **프레임 끌림**, ergosphere, 제트 연동, 스핀 슬라이더. 설계: `specs/2026-07-23-kerr-spin-design.md`

## 이번 세션에 배운 함정 (재발 방지)

- **프레임 끌림은 v×B(가속도)가 아니라 속도 회전으로 해야 안정적.** 이산 립프로그에서 속도 의존 힘은 매 스텝 |v|를 키워 에너지를 349% 펌핑 → 궤도 폭주. 순수 회전은 |v| 보존 → 에너지 주입 0. (`integrator.ts`의 `applyFrameDragging`, `kerr-spin-design.md §4`)
- **배속을 올리려면 버튼만 늘리면 안 됨.** `MAX_SUBSTEPS`(프레임당 물리 스텝 상한)가 천장이라 그것도 같이 올려야 실제로 빨라짐. 지금 128 → 60fps에서 64×.
- **블랙홀 아이디어는 기억 말고 코드부터 확인.** 조석 파괴·중력파 링은 이미 구현돼 있었는데 "새 아이디어"로 착각한 적 있음.

## 워크플로우 (사용자 선호)

- 한 번에 하나씩. 각 작업은 **별도 브랜치**(`feat/<kebab>`)에서. 완료 → **사용자 브라우저 검사** → PR → 사용자가 **머지** → 그다음.
- 앞 작업 머지 전에 다음 시작 안 함. main에 직접 커밋 금지(피처는).
- 커밋은 Conventional Commit(한국어). 시각 변경은 diff로 안 드러나니 사용자 눈 확인이 필수.
- 계획 단계엔 CLI 할 일 목록 안 띄우고, 구현 실행 때만.
- 설계가 바뀌면 스펙 문서를 같은 커밋에서 갱신.

## 다음 후보 (아직 안 한 것)

로드맵 숙제는 끝났고, 여기부턴 "하고 싶은 것" 고르기:
- **📸 관찰/공유 도구** (추천) — 스크린샷·GIF 내보내기, 시네마틱 자동 카메라, 타임랩스. 3단계 세이브/공유와 이어짐. 블랙홀이 볼만해졌으니 "자랑"하게.
- **✋ 신의 손 심화** — 다중 선택, 드래그 이동, 질량 칠하기.
- **🎨 완성도/폴리시** — 사운드, 충돌 이펙트, UI 다듬기, 성능.
- **🚀 4단계 우주선** — 마음 바뀌면.

## 개발 명령

```bash
pnpm install
pnpm dev          # http://localhost:3000
pnpm test         # 물리 엔진 Vitest (현재 211개 통과)
pnpm check-types
pnpm lint
pnpm build
pnpm bench        # 물리 성능 측정 → PERFORMANCE.md (첫 실행=기준선, 이후=비교. 결과는 gitignore)
```

품질 게이트: 구현 후 `pnpm lint && pnpm check-types && pnpm build && pnpm test` + 실제 씬을 브라우저에서 확인.
