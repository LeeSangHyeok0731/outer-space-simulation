/**
 * 물리 엔진 성능 측정. `pnpm bench`로 실행한다.
 *
 * 실행 방식: Vite로 한 파일에 번들링한 뒤 순수 Node로 돌린다. Vitest 안에서 재면 import가
 * 모듈 객체 속성 접근으로 변환돼 핫 루프가 약 3배 느리게 나온다(실측: 1.1ms → 3.1ms).
 * 번들링된 코드는 실제 앱(Next 번들)과 같은 형태라 브라우저 V8에 가까운 값을 준다.
 *
 * - 첫 실행: 결과를 기준선(`.perf/baseline.json`)으로 저장하고 `PERFORMANCE.md`에 기록한다.
 * - 이후 실행: 기준선과 비교한 표를 `PERFORMANCE.md`에 다시 쓴다 (개선 전/후 비교용).
 * - 기준선을 다시 잡으려면 `.perf/baseline.json`을 지우고 실행한다.
 *
 * 두 결과 파일은 .gitignore에 들어 있다 — 측정값은 기계마다 달라 커밋할 대상이 아니다.
 *
 * 측정 대상은 실제 엔진 코드(`SimulationEngine.step`)다. 브라우저 렌더링(WebGL)은 포함하지
 * 않는다 — 1차 측정에서 병목이 물리 쪽으로 확인돼, 여기서는 프레임당 물리 비용만 잰다.
 */
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BodyBuffer } from '../lib/sim/bodies';
import { resolveCollisions } from '../lib/sim/collisions';
import { SimulationEngine } from '../lib/sim/engine';
import { computeAccelerations } from '../lib/sim/integrator';
import { scatterOrbital } from '../lib/sim/scatter';
import { applyPreset } from '../lib/sim/scenes';
import { BODY_PRESETS, MAX_BODIES, radiusFromMass } from '../lib/sim/units';

// pnpm 스크립트는 항상 프로젝트 루트에서 실행된다.
const ROOT = process.cwd();
const PERF_DIR = path.join(ROOT, '.perf');
const BASELINE_PATH = path.join(PERF_DIR, 'baseline.json');
const LATEST_PATH = path.join(PERF_DIR, 'latest.json');
const REPORT_PATH = path.join(ROOT, 'PERFORMANCE.md');

/** 60fps 화면의 한 프레임 길이. 엔진은 이 실시간 dt를 받아 배속만큼 서브스텝을 돈다. */
const FRAME_DT = 1 / 60;
const FRAME_BUDGET_MS = 1000 / 60;

/**
 * 전체 항목을 몇 바퀴 번갈아 돌린다. 노트북 CPU는 성능/효율 코어 전환·터보 때문에
 * 한 바퀴만 재면 같은 코드가 ±50%까지 흔들린다(실측). 바퀴별 중앙값의 중앙값을 쓰면
 * 한 바퀴가 통째로 느린 구간에 걸려도 결과가 끌려가지 않는다.
 */
const ROUNDS = 3;
const WARMUP = 3;
const MAX_SAMPLES = 30;
const MIN_SAMPLES = 8;
/** 한 바퀴에서 항목 하나에 쓰는 측정 시간 목표. 무거운 항목은 샘플 수를 줄여 전체를 몇 분 안에 끝낸다. */
const TIME_BUDGET_MS = 3_000;

// ─── 측정 도구 ───────────────────────────────────────────────────────────

interface Result {
  id: string;
  label: string;
  bodies: number;
  /** 프레임 시나리오의 배속. 함수 단위 측정은 null. */
  timeScale: number | null;
  medianMs: number;
  p95Ms: number;
  /** 바퀴별 중앙값의 퍼짐 (최대−최소)/중앙값. 클수록 이 항목의 측정을 덜 믿어야 한다. */
  spreadPct: number;
  samples: number;
}

/** 측정할 항목. sample()은 한 번 잰 시간(ms)을 돌려준다 — 준비 작업은 그 안에서 시간 밖으로 뺀다. */
interface Case {
  id: string;
  label: string;
  bodies: number;
  timeScale: number | null;
  sample: () => number;
}

interface RunMeta {
  date: string;
  branch: string;
  commit: string;
  node: string;
  cpu: string;
  os: string;
}

interface RunFile {
  meta: RunMeta;
  results: Result[];
}

/** 재현 가능한 난수 (mulberry32). 같은 시드면 매번 같은 씬이 만들어진다. */
function seededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function measureOnce(sample: () => number): { medianMs: number; p95Ms: number; samples: number } {
  let warm = 0;
  for (let i = 0; i < WARMUP; i++) warm = sample();
  const samples = Math.max(MIN_SAMPLES, Math.min(MAX_SAMPLES, Math.floor(TIME_BUDGET_MS / warm)));
  const times: number[] = [];
  for (let i = 0; i < samples; i++) times.push(sample());
  times.sort((x, y) => x - y);
  return { medianMs: quantile(times, 0.5), p95Ms: quantile(times, 0.95), samples };
}

// ─── 시나리오 ─────────────────────────────────────────────────────────────

/** 프리셋을 깔고, 남은 자리를 소행성 고리로 채워 총 target개로 만든다. */
function buildScene(engine: SimulationEngine, preset: string, target: number, seed: number): void {
  const rng = seededRng(seed);
  applyPreset(engine, preset, rng);
  const missing = target - engine.bodies.count;
  if (missing > 0) {
    scatterOrbital(
      engine,
      { count: missing, mass: BODY_PRESETS.asteroid.mass, color: BODY_PRESETS.asteroid.color },
      rng,
    );
  }
}

interface SceneDef {
  id: string;
  label: string;
  preset: string;
  /** 0이면 프리셋 그대로. */
  target: number;
}

const SCENES: SceneDef[] = [
  { id: 'solar', label: '안정된 태양계 (첫 화면)', preset: 'solar', target: 0 },
  { id: 'blackhole', label: '블랙홀 프리셋', preset: 'blackhole', target: 0 },
  { id: 'dense-256', label: '태양계 + 소행성 → 256개', preset: 'solar', target: 256 },
  { id: 'dense-512', label: '태양계 + 소행성 → 512개 (최대)', preset: 'solar', target: MAX_BODIES },
  { id: 'bh-512', label: '블랙홀 + 소행성 → 512개 (최대)', preset: 'blackhole', target: MAX_BODIES },
];

const TIME_SCALES = [1, 16, 64];

/**
 * 한 프레임(engine.step(1/60))의 물리 비용.
 *
 * 매 샘플마다 같은 스냅숏에서 다시 시작한다 — 병합으로 천체 수가 줄어 뒤로 갈수록
 * 가벼워지는 걸 막아, 개선 전후가 같은 일을 하도록 한다. 로드 직후 첫 프레임은
 * 가속도 재계산이 한 번 더 끼므로 시간 밖에서 한 프레임 돌린 뒤 다음 프레임을 잰다.
 */
function frameCase(scene: SceneDef, timeScale: number): Case {
  const engine = new SimulationEngine();
  buildScene(engine, scene.preset, scene.target, 42);
  const snapshot = engine.serialize();
  engine.timeScale = timeScale;

  return {
    id: `frame/${scene.id}/x${timeScale}`,
    label: scene.label,
    bodies: snapshot.bodies.length,
    timeScale,
    sample: () => {
      engine.load(snapshot);
      engine.step(FRAME_DT);
      const t0 = performance.now();
      engine.step(FRAME_DT);
      return performance.now() - t0;
    },
  };
}

/** 겹치지 않는 격자 배치 — 충돌 판정은 전부 돌지만 병합은 일어나지 않는다. */
function gridBuffer(n: number): BodyBuffer {
  const b = new BodyBuffer(n);
  const side = Math.ceil(Math.cbrt(n));
  const mass = BODY_PRESETS.asteroid.mass;
  for (let i = 0; i < n; i++) {
    b.add({
      x: (i % side) * 20,
      y: Math.floor(i / side) % side * 20,
      z: Math.floor(i / (side * side)) * 20,
      vx: 0,
      vy: 0,
      vz: 0,
      mass,
      radius: radiusFromMass(mass),
    });
  }
  return b;
}

/** 한 샘플 안에서 여러 번 돌려 평균 낸다 — 1회가 너무 짧아 타이머 오차에 묻히는 걸 막는다. */
const INNER_REPS = 20;

function kernelCase(id: string, label: string, n: number, fn: (b: BodyBuffer) => void): Case {
  const b = gridBuffer(n);
  return {
    id,
    label,
    bodies: n,
    timeScale: null,
    sample: () => {
      const t0 = performance.now();
      for (let r = 0; r < INNER_REPS; r++) fn(b);
      const elapsed = (performance.now() - t0) / INNER_REPS;
      // 측정 중 천체가 사라지면 측정이 무효다
      if (b.count !== n) throw new Error(`${id}: 측정 중 천체 수가 ${n} → ${b.count}로 바뀌었다`);
      return elapsed;
    },
  };
}

function median(values: number[]): number {
  return quantile([...values].sort((x, y) => x - y), 0.5);
}

/** 모든 항목을 ROUNDS바퀴 번갈아 재고, 항목별로 바퀴 중앙값들의 중앙값을 낸다. */
function runCases(cases: Case[]): Result[] {
  const rounds = cases.map(() => ({ medians: [] as number[], p95s: [] as number[], samples: 0 }));
  for (let r = 0; r < ROUNDS; r++) {
    cases.forEach((c, k) => {
      const m = measureOnce(c.sample);
      rounds[k].medians.push(m.medianMs);
      rounds[k].p95s.push(m.p95Ms);
      rounds[k].samples += m.samples;
      console.log(
        `[${r + 1}/${ROUNDS}] ${c.id.padEnd(26)} ${String(c.bodies).padStart(3)}개  ${ms(m.medianMs).padStart(8)}ms`,
      );
    });
  }
  return cases.map((c, k) => {
    const { medians, p95s, samples } = rounds[k];
    const medianMs = median(medians);
    return {
      id: c.id,
      label: c.label,
      bodies: c.bodies,
      timeScale: c.timeScale,
      medianMs,
      p95Ms: median(p95s),
      spreadPct: ((Math.max(...medians) - Math.min(...medians)) / medianMs) * 100,
      samples,
    };
  });
}

// ─── 보고서 ───────────────────────────────────────────────────────────────

function git(cmd: string): string {
  try {
    return execSync(`git ${cmd}`, { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return '?';
  }
}

function collectMeta(): RunMeta {
  const dirty = git('status --porcelain') !== '' ? ' (커밋 안 된 변경 있음)' : '';
  return {
    date: new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC',
    branch: git('rev-parse --abbrev-ref HEAD'),
    commit: git('rev-parse --short HEAD') + dirty,
    node: process.version,
    cpu: `${os.cpus()[0]?.model.trim() ?? '?'} (${os.cpus().length}스레드)`,
    os: `${os.type()} ${os.release()}`,
  };
}

const ms = (v: number) => v.toFixed(2);
const pct = (v: number) => `${v.toFixed(0)}%`;

/** 물리만으로 낼 수 있는 fps 상한. 렌더링 비용은 별도이므로 실제 fps는 이보다 낮다. */
function fpsCap(medianMs: number): string {
  const fps = Math.min(60, 1000 / medianMs);
  const mark = medianMs <= FRAME_BUDGET_MS ? '✅' : medianMs <= FRAME_BUDGET_MS * 2 ? '⚠️' : '❌';
  return `${mark} ${fps.toFixed(0)}`;
}

/** 이보다 편차가 큰 행은 잡음이 개선 폭을 덮을 수 있어 판정하지 않는다. */
const NOISY_SPREAD_PCT = 15;

function speedup(before: Result, after: Result): string {
  const x = before.medianMs / after.medianMs;
  if (before.spreadPct > NOISY_SPREAD_PCT || after.spreadPct > NOISY_SPREAD_PCT) {
    return `❔ ${x.toFixed(2)}×`;
  }
  const mark = x >= 1.1 ? '🟢' : x <= 0.9 ? '🔴' : '⚪';
  return `${mark} ${x.toFixed(2)}×`;
}

function metaTable(title: string, m: RunMeta): string {
  return [
    `**${title}**`,
    '',
    '| 항목 | 값 |',
    '|---|---|',
    `| 측정 시각 | ${m.date} |`,
    `| 브랜치 / 커밋 | \`${m.branch}\` / \`${m.commit}\` |`,
    `| Node | ${m.node} |`,
    `| CPU | ${m.cpu} |`,
    `| OS | ${m.os} |`,
    '',
  ].join('\n');
}

function renderReport(current: RunFile, baseline: RunFile | null): string {
  const byId = new Map(baseline?.results.map((r) => [r.id, r]) ?? []);
  const frames = current.results.filter((r) => r.timeScale !== null);
  const kernels = current.results.filter((r) => r.timeScale === null);
  const out: string[] = [];

  out.push('# 성능 측정 기록');
  out.push('');
  out.push('> `pnpm bench`가 자동 생성하는 파일이다. 직접 고치지 말 것 (다음 실행 때 덮어쓴다).');
  out.push('> 이 파일과 `.perf/`는 .gitignore에 들어 있어 커밋되지 않는다.');
  out.push('');

  if (baseline) {
    out.push('## 상태: 기준선 대비 비교');
    out.push('');
    out.push(metaTable('기준선 (개선 전)', baseline.meta));
    out.push(metaTable('현재 측정', current.meta));
  } else {
    out.push('## 상태: 기준선 (개선 전)');
    out.push('');
    out.push('이번 결과를 기준선으로 저장했다. 개선 후 `pnpm bench`를 다시 돌리면 이 값과 비교한 표가 나온다.');
    out.push('');
    out.push(metaTable('측정 환경', current.meta));
  }

  out.push('## 1. 프레임당 물리 비용 (`engine.step(1/60)`)');
  out.push('');
  out.push(
    `60fps를 유지하려면 한 프레임이 **${ms(FRAME_BUDGET_MS)}ms** 안에 끝나야 한다. ` +
      '"물리 fps 상한"은 물리만으로 낼 수 있는 최대 fps다 (렌더링 비용 제외 — 실제 fps는 이보다 낮다). ' +
      '✅ 예산 안 · ⚠️ 예산의 2배 안 · ❌ 그 이상.',
  );
  out.push('');
  if (baseline) {
    out.push('| 시나리오 | 천체 | 배속 | 기준 중앙값(ms) | 현재 중앙값(ms) | 현재 p95(ms) | 편차 (기준/현재) | 개선 | 물리 fps 상한 (기준 → 현재) |');
    out.push('|---|---:|---:|---:|---:|---:|---:|---:|---|');
    for (const r of frames) {
      const b = byId.get(r.id);
      out.push(
        `| ${r.label} | ${r.bodies} | ${r.timeScale}× | ${b ? ms(b.medianMs) : '—'} | ${ms(r.medianMs)} | ${ms(r.p95Ms)} | ` +
          `${b ? pct(b.spreadPct) + ' / ' : ''}${pct(r.spreadPct)} | ` +
          `${b ? speedup(b, r) : '새 항목'} | ${b ? fpsCap(b.medianMs) + ' → ' : ''}${fpsCap(r.medianMs)} |`,
      );
    }
  } else {
    out.push('| 시나리오 | 천체 | 배속 | 중앙값(ms) | p95(ms) | 편차 | 물리 fps 상한 |');
    out.push('|---|---:|---:|---:|---:|---:|---|');
    for (const r of frames) {
      out.push(
        `| ${r.label} | ${r.bodies} | ${r.timeScale}× | ${ms(r.medianMs)} | ${ms(r.p95Ms)} | ${pct(r.spreadPct)} | ${fpsCap(r.medianMs)} |`,
      );
    }
  }
  out.push('');

  out.push('## 2. 함수 단위 비용 (1회 호출, 격자 배치·병합 없음)');
  out.push('');
  out.push('1 서브스텝 안에서 각 함수가 한 번 도는 데 걸리는 시간. 64× 배속이면 이것이 프레임당 128번 반복된다.');
  out.push('');
  if (baseline) {
    out.push('| 함수 | 천체 | 기준 중앙값(ms) | 현재 중앙값(ms) | 편차 (기준/현재) | 개선 |');
    out.push('|---|---:|---:|---:|---:|---:|');
    for (const r of kernels) {
      const b = byId.get(r.id);
      out.push(
        `| ${r.label} | ${r.bodies} | ${b ? ms(b.medianMs) : '—'} | ${ms(r.medianMs)} | ` +
          `${b ? pct(b.spreadPct) + ' / ' : ''}${pct(r.spreadPct)} | ${b ? speedup(b, r) : '새 항목'} |`,
      );
    }
  } else {
    out.push('| 함수 | 천체 | 중앙값(ms) | p95(ms) | 편차 |');
    out.push('|---|---:|---:|---:|---:|');
    for (const r of kernels) {
      out.push(`| ${r.label} | ${r.bodies} | ${ms(r.medianMs)} | ${ms(r.p95Ms)} | ${pct(r.spreadPct)} |`);
    }
  }
  out.push('');

  out.push('## 측정 방법');
  out.push('');
  out.push(
    `- 전체 항목을 ${ROUNDS}바퀴 번갈아 잰다. 한 바퀴에서 항목마다 워밍업 ${WARMUP}회 뒤 ` +
      `${MIN_SAMPLES}~${MAX_SAMPLES}회 샘플링한다 (무거운 항목일수록 샘플 수가 적다). ` +
      '표의 값은 바퀴별 중앙값·p95의 중앙값이다.',
  );
  out.push(
    '- **편차** = 바퀴별 중앙값의 (최대−최소)/중앙값. 노트북 CPU의 코어 전환·터보 때문에 생기는 측정 잡음의 크기다. ' +
      '0.1ms 미만의 가벼운 항목은 타이머 해상도 때문에 편차가 크게 나온다.',
  );
  out.push(
    '- **개선** = 기준 중앙값 / 현재 중앙값. 🟢 10% 이상 빨라짐 · 🔴 10% 이상 느려짐 · ⚪ 그 사이(잡음 수준) · ' +
      `❔ 편차가 ${NOISY_SPREAD_PCT}%를 넘어 판정 보류 (주로 0.1ms 미만 항목 — 어차피 병목이 아니다).`,
  );
  out.push('- 실제 앱처럼 번들링한 코드를 순수 Node(V8, Chrome과 같은 엔진)로 돌린다.');
  out.push('- 프레임 측정은 매 샘플마다 같은 스냅숏(시드 고정)에서 다시 시작한다. 병합으로 천체가 줄어 뒤로 갈수록 가벼워지는 걸 막아, 개선 전후가 같은 일을 하게 한다.');
  out.push('- 측정 대상은 실제 엔진 코드다. 브라우저 렌더링(WebGL)은 포함하지 않는다.');
  out.push('- 같은 기계에서 비교해야 의미가 있다. 측정 중엔 다른 무거운 프로그램을 끄고, 노트북이면 전원을 연결한다.');
  out.push('');
  out.push('## 사용법');
  out.push('');
  out.push('```bash');
  out.push('pnpm bench                 # 측정. 기준선이 있으면 비교, 없으면 기준선으로 저장');
  out.push('rm .perf/baseline.json     # 기준선을 다시 잡고 싶을 때');
  out.push('```');
  out.push('');
  return out.join('\n');
}

// ─── 실행 ─────────────────────────────────────────────────────────────────

function main(): void {
  // 다른 프로세스에 CPU를 덜 뺏기게 우선순위를 올린다. 권한이 없으면 그냥 진행한다.
  try {
    os.setPriority(os.constants.priority.PRIORITY_ABOVE_NORMAL);
  } catch {
    /* 무시 */
  }

  const cases: Case[] = [];
  for (const scene of SCENES) {
    for (const ts of TIME_SCALES) cases.push(frameCase(scene, ts));
  }
  for (const n of [128, 256, 512]) {
    cases.push(kernelCase(`kernel/gravity/${n}`, '중력 계산 `computeAccelerations`', n, computeAccelerations));
  }
  cases.push(
    kernelCase('kernel/collisions/512', '충돌 검사 `resolveCollisions`', 512, (b) => {
      resolveCollisions(b);
    }),
  );

  const results = runCases(cases);

  const current: RunFile = { meta: collectMeta(), results };
  const baseline: RunFile | null = existsSync(BASELINE_PATH)
    ? (JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as RunFile)
    : null;

  mkdirSync(PERF_DIR, { recursive: true });
  if (!baseline) writeFileSync(BASELINE_PATH, JSON.stringify(current, null, 2));
  writeFileSync(LATEST_PATH, JSON.stringify(current, null, 2));
  writeFileSync(REPORT_PATH, renderReport(current, baseline));

  console.log(`\n${baseline ? '기준선과 비교' : '기준선 저장'} → ${REPORT_PATH}`);
}

main();
