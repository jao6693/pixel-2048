# Pixel 2048 Automated Solver — Architecture & Integration Blueprint (`SPEC.md`)

## 1. Overview & Goals

Build a high-performance, non-invasive **Expectimax AI Solver** for the legacy single-file retro arcade game in `index.html`. The solver replaces the existing naive greedy autoplay stub (`down -> right -> left -> up`) with a dedicated Web Worker search engine, connects to the legacy `Game2048` runtime through a decoupled **bidirectional DOM `CustomEvent` bus**, and mounts a self-contained 8-bit **AI HUD** inside the arcade cabinet frame.

### Core Design Principles
1. **Sidecar Modularity**: All solver logic, Web Worker search, and HUD rendering live in TypeScript ES modules under `src/solver/`. `index.html` receives only minimal, surgical lifecycle hooks.
2. **Zero-Jank 60fps UI**: Expectimax tree search executes off the main thread in a dedicated Web Worker so CSS transitions, scanlines, and user inputs never stutter.
3. **Deterministic Concurrency**: Monotonic state sequence IDs (`seqId`) prevent stale Worker results from applying after manual human takeover, undo, or reset.
4. **Fair Arcade Persistence**: Human personal bests (`pixel2048_best`) are strictly isolated from AI-assisted runs (`pixel2048_ai_best`).

---

## 2. File Structure & Module Boundaries

```text
pixel-2048/
├── index.html                    # Legacy game + minimal surgical hooks + <script type="module"> entry
├── package.json                  # Vite + TypeScript + Vitest scripts
├── SPEC.md                       # This specification
├── src/
│   └── solver/
│       ├── index.ts              # Bootstrapper: binds CustomEvent bus, HUD, and window.solver API
│       ├── types.ts              # Shared TS types, CustomEvent payloads, Window augmentations
│       ├── bitboard.ts           # 64-bit BigInt nybble board + 65,536-entry precomputed row lookup tables
│       ├── expectimax.ts         # Expectimax search, 90/10 chance nodes, heuristics, transposition table
│       ├── worker.ts             # Dedicated Web Worker entry wrapping expectimax.ts
│       ├── controller.ts         # Pacing loop, seqId guard, manual takeover, auto-loop & session stats
│       └── ui.ts                 # Self-contained #solver-hud .pixel-box component & scoped retro styles
└── tests/
    ├── bitboard.test.ts          # Equivalence tests: bitboard moves/merges vs Game2048.move()
    ├── expectimax.bench.test.ts  # Headless simulation benchmark (>= 90% 2048 win rate)
    └── integration.test.ts       # CustomEvent contract, manual takeover, win-overlay & score taint tests
```

---

## 3. Surgical Changes to Legacy `index.html`

`Game2048` and `SoundSynth` remain intact in `index.html` with only the following targeted modifications:

1. **Sequence Counter & Score Taint State**:
   - Add `this.seqId = 0` (incremented on every `reset()`, `undo()`, and successful `move()`).
   - Add `this.isAiAssisted = false` (reset to `false` in `reset()`; set to `true` permanently for the current game once any solver move executes; **never** cleared by `undo()`).
   - Guard header high-score persistence (`localStorage.setItem('pixel2048_best', ...)`) so `#best-score` only updates when `!this.isAiAssisted`.

2. **2048 Win-Overlay Fix**:
   - Add `<button class="btn btn-secondary" id="btn-overlay-continue">KEEP PLAYING</button>` inside `#game-overlay` alongside `#btn-overlay-restart`.
   - When `mergedVal === 2048` triggers `checkGameState()`:
     - Emit `game:win` event.
     - If the move `source === 'manual'` (or if the solver explicitly requests pausing at 2048), display `#game-overlay` with `#btn-overlay-continue` visible (`#btn-overlay-continue` removes `.active` from `#game-overlay` so human play continues cleanly).
     - If the solver is actively running in **Endless** mode (`!stopAt2048`), play `sound.playWin()` without activating `#game-overlay` so tiles remain visible past `2048` (`4096`, `8192`, etc.).

3. **Fast-Mode Transition & SFX Hooks**:
   - Add CSS rule `.tiles-container.solver-fast .tile { transition: none !important; animation: none !important; }`.
   - When fast pacing is active (`solverFastMode === true`), skip the `110ms` `toRemove` cleanup `setTimeout` in `move()` (prune `toRemove` tiles immediately) and suppress `sound.playMove()` / `sound.playMerge()` while preserving `sound.playWin()` and `sound.playGameOver()`.

4. **Keyboard Shortcut Disambiguation**:
   - Update `#btn-autoplay` text to `AUTO [P]` (and `STOP [P]` when active) and update `.workshop-info` footer instructions accordingly.
   - Keep `W / A / S / D` and `Arrow*` dedicated to manual directional moves (`source: 'manual'`).
   - Bind `P` / `p` (plus `Shift+A` as a backward-compatible alias) to toggle autoplay.
   - Bind `.` (Period) to dispatch `solver:ui-step` and `H` / `h` to dispatch `solver:ui-hint`.

5. **Retire Naive Stub & Load Module Entry**:
   - Replace the naive 4-direction `setInterval` inside `Game2048.startAutoplay` / `stopAutoplay` / `toggleAutoplay` with event dispatches (`solver:toggle`, `solver:start`, `solver:stop`) so `#btn-autoplay` and `window.startAutoplay()` delegate directly to the Expectimax controller.
   - Add `<script type="module" src="/src/solver/index.ts"></script>` at the end of `<body>`.

---

## 4. DOM Event Hook Contract (`CustomEvent` Bus)

All events are dispatched on `window` using standard `CustomEvent<T>`.

### 4.1 Canonical Snapshot Schema

```ts
export type Direction = 'up' | 'right' | 'down' | 'left';
export type MoveSource = 'init' | 'manual' | 'solver' | 'undo' | 'reset';

export interface GameStateSnapshot {
  seqId: number;               // Monotonic state counter for stale-worker rejection
  board: number[][];           // Deep-cloned 4x4 matrix (0 for empty, 2..65536 for tiles)
  score: number;
  bestScore: number;           // Human best score (pixel2048_best)
  gameOver: boolean;
  gameWon: boolean;
  hasContinued: boolean;
  isAiAssisted: boolean;       // True if >= 1 solver move occurred in this run
}
```

### 4.2 Events Emitted by `Game2048` (`Game -> Solver`)

| Event Name | Trigger Point | `event.detail` Payload |
| :--- | :--- | :--- |
| `game:ready` | End of `Game2048.init()` (also queryable via `window.getGameState()`) | `{ state: GameStateSnapshot }` |
| `game:statechange` | After every successful `move()`, `reset()`, or `undo()` | `{ state: GameStateSnapshot, source: MoveSource, direction?: Direction, mergedScore?: number }` |
| `game:win` | First time a `2048` tile is created in a run | `{ state: GameStateSnapshot, source: 'manual' | 'solver' }` |
| `game:gameover` | When no empty cells or valid merges remain | `{ state: GameStateSnapshot, source: 'manual' | 'solver' }` |
| `game:undo` | After `undo()` restores previous state | `{ state: GameStateSnapshot }` |
| `game:reset` | After `reset()` spawns initial two tiles | `{ state: GameStateSnapshot }` |

### 4.3 Events Listened to by `Game2048` (`Solver -> Game`)

| Event Name | Purpose | `event.detail` Payload |
| :--- | :--- | :--- |
| `solver:move` | Execute one AI move if `detail.seqId === game.seqId` | `{ direction: Direction, seqId: number }` |
| `solver:reset` | Reset board for `AUTO-LOOP` benchmarking | `{ reason: 'auto-loop' | 'api' }` |
| `solver:fast-mode` | Toggle transition & move-SFX suppression | `{ enabled: boolean }` |

### 4.4 Events Emitted by `SolverController` (`Solver -> HUD / Consumers`)

| Event Name | Purpose | `event.detail` Payload |
| :--- | :--- | :--- |
| `solver:status` | Broadcasts controller state changes (syncs `#btn-autoplay` & HUD) | `{ status: 'idle' | 'running' | 'paused', speed: SpeedTier, stopAt2048: boolean, autoLoop: boolean }` |
| `solver:eval` | Broadcasts latest Worker evaluation (used by Telemetry & Hint UI) | `{ seqId: number, bestMove: Direction \| null, directionScores: Record<Direction, number \| null>, depth: number, nodesEvaluated: number, elapsedMs: number, mode: 'auto' \| 'step' \| 'hint' }` |
| `solver:stats` | Broadcasts updated session & AI high-score metrics | `SessionStats` |

---

## 5. Expectimax Engine & Web Worker Design

### 5.1 64-Bit Bitboard Representation (`src/solver/bitboard.ts`)
- Encode the 4x4 board into a 64-bit unsigned `BigInt` where each cell occupies a 4-bit nybble (`exponent = log2(tileValue)`, `0` for empty, up to `15` = `32768`; fallback handling or clamped exponent if `65536` reached).
- Precompute 65,536-entry (`2^16`) row lookup tables at Worker startup:
  - `rowLeftTable[row16]` / `rowRightTable[row16]`: O(1) row movement and merge result.
  - `rowScoreTable[row16]`: Exact game score delta produced by merges in that row.
  - `rowHeuristicTable[row16]`: Precomputed weighted evaluation per row.
- Column moves (`up` / `down`) transpose the 64-bit board with bitwise masks and reuse the row tables.

### 5.2 Heuristic & Search (`src/solver/expectimax.ts`)
- **Tree Alternation**:
  - **Max Node (Player)**: Evaluates all legal directions (`up`, `right`, `down`, `left`) that change the board, returning both `bestMove` and `directionScores` at the root.
  - **Chance Node (Tile Spawn)**: Enumerates empty cells, branching on `2` (`weight = 0.9 / emptyCount`) and `4` (`weight = 0.1 / emptyCount`). Branches with cumulative probability `< 0.0001` are pruned.
- **Dynamic Search Depth**:
  - Scales depth automatically based on distinct tile types and empty cell count (minimum depth `3` on open boards, scaling to `5–7`+ on constrained boards, bounded by a configurable per-move time ceiling so UI responsiveness stays snappy).
- **Transposition Table**:
  - Fixed-budget cache mapping `boardBigInt -> { depth, evalScore }`, cleared or aged across moves.
- **Evaluation Heuristics**:
  - **Snake / Corner Monotonic Gradient**: Strong positional bias anchoring maximum tiles into a corner chain.
  - **Row/Column Monotonicity Penalty**: Penalizes inversions along rows and columns.
  - **Smoothness / Merge Potential**: Rewards equal or adjacent-rank neighbors.
  - **Empty Cell Bonus**: Heavy non-linear reward for open cells to prevent board lockup.

### 5.3 Worker Protocol (`src/solver/worker.ts`)
- Request: `{ type: 'EVALUATE', seqId: number, board: number[][], maxTimeMs?: number }`
- Response: `{ type: 'EVAL_RESULT', seqId: number, bestMove: Direction | null, directionScores: Record<Direction, number | null>, depth: number, nodesEvaluated: number, elapsedMs: number }`
- Because the Worker is stateless per request, canceling an outdated search requires zero shared-memory locks: `SolverController` simply ignores any `EVAL_RESULT` whose `seqId !== currentState.seqId`.

---

## 6. UI Control Boundaries & Interaction Rules

### 6.1 Layout Placement
Inside `.container` (`max-width: 440px`), beneath `.crt-overlay` (`z-index: 100`), `src/solver/ui.ts` mounts `#solver-hud.pixel-box` directly below `.board-container` (above the D-Pad + `.workshop-info` footer row), matching the exact 8-bit `Press Start 2P` aesthetic and CSS custom properties.

### 6.2 Docked 8-Bit AI HUD (`#solver-hud`) Controls & Readouts
1. **Primary Controls**:
   - **Header `#btn-autoplay` (`AUTO [P]` / `STOP [P]`)**: Remains the primary Start/Stop button in the top `.controls` bar; mirrored by status badge in `#solver-hud`.
   - **`STEP [.]`**: Pauses continuous autoplay if active, computes one Expectimax move for the current board, and dispatches `solver:move` (taints run as AI-assisted).
   - **`HINT [H]`**: Computes optimal move and displays a prominent blinking directional arrow + per-direction scores in the HUD (and subtle directional cue) **without** moving tiles and **without** tainting the human high score. Cleared automatically on the next move/undo/reset.
   - **Speed Selector**:
     - `WATCH` (`130ms` minimum cadence — full `110ms` CSS slide animations + normal 8-bit audio).
     - `FAST` (`40ms` cadence — suppresses CSS tile transitions & move SFX; keeps Win/Game Over fanfare).
     - `TURBO` (`requestAnimationFrame` cadence — maximum throughput as fast as Worker responds; suppresses CSS transitions & move SFX).
   - **Mode Toggles**:
     - `2048 CAP`: Off by default (**Endless** mode). When enabled, solver automatically pauses upon reaching `2048` and shows `#game-overlay` (`YOU WIN!`).
     - `AUTO-LOOP`: Off by default. When enabled during autoplay, reaching `game:gameover` (or `2048` if `2048 CAP` is also on) records run metrics and automatically dispatches `solver:reset` after a brief (`400ms`) summary beat to start the next game.
2. **Live Telemetry & Session Stats**:
   - **Live Search Row**: AI State (`IDLE` / `THINK` / `RUN` / `HINT`), Best Direction (`▲` `►` `▼` `◄`) + normalized/compact directional scores (`U`, `R`, `D`, `L`), Search `DEPTH`, Throughput (`kN/s` & `MV/s`), and persistent `AI BEST` (`localStorage['pixel2048_ai_best']`).
   - **Session Benchmark Row**: `RUNS`, `2048%` win rate, `PEAK` max tile achieved in session, and `AVG` score (with a compact `CLR` reset button for session stats).

### 6.3 Contention & Persistence Matrix

| User / System Action | Solver Behavior | `isAiAssisted` Taint | High Score Target |
| :--- | :--- | :--- | :--- |
| Pure manual play (`WASD` / Arrows / Swipe / D-Pad) | Stays `idle` | `false` | `pixel2048_best` (`#best-score`) |
| Request `HINT [H]` during manual play | Computes & displays hint only | Remains `false` | `pixel2048_best` (`#best-score`) |
| Execute `STEP [.]` or `AUTO [P]` | Dispatches `solver:move` | Becomes `true` for rest of run | `pixel2048_ai_best` (HUD) |
| Manual move / Swipe / D-Pad while `AUTO` is running | **Instant Manual Takeover**: pauses solver immediately, increments `seqId` (drops in-flight Worker job), restores normal CSS transitions & audio, applies human move | Remains `true` (already tainted) | `pixel2048_ai_best` (HUD) |
| Press `UNDO [U]` while `AUTO` is running | Pauses solver immediately, increments `seqId`, restores previous board from 10-step ring buffer | Remains `true` if previously tainted | `pixel2048_ai_best` if tainted |
| Press `RESET [R]` | Stops solver (including `AUTO-LOOP`), increments `seqId`, resets board | Resets to `false` | `pixel2048_best` (`#best-score`) |

---

## 7. Global Console API Contract

### 7.1 Legacy Window Hooks (Backward-Compatible)
- `window.startAutoplay(speedMs?: number)`: Starts the Expectimax solver. Maps `speedMs` to `TURBO` (`<= 16`), `FAST` (`<= 70`), or `WATCH` (`> 70`, with optional exact interval override).
- `window.stopAutoplay()`: Pauses/stops the Expectimax solver.
- `window.resetGame()`: Stops solver and resets the game.
- `window.getGameState()`: Returns `{ board, score, bestScore, gameOver, gameWon, isAutoplayRunning, seqId, isAiAssisted }`.

### 7.2 Structured `window.solver` Namespace
```ts
interface SolverGlobalAPI {
  start(options?: { speed?: SpeedTier; stopAt2048?: boolean; autoLoop?: boolean }): void;
  stop(): void;
  step(): Promise<Direction | null>;
  hint(): Promise<{ bestMove: Direction | null; directionScores: Record<Direction, number | null> }>;
  setSpeed(speed: 'watch' | 'fast' | 'turbo'): void;
  getStats(): SessionStats;
  resetStats(): void;
}
```

---

## 8. Verification & Acceptance Criteria (`Vitest`)

Add `vitest` (with `jsdom` or `happy-dom` for DOM integration tests) and `"test": "vitest run"` in `package.json`:

1. **Bitboard & Engine Parity (`tests/bitboard.test.ts`)**:
   - Verify 1,000+ randomized 4x4 board configurations across all 4 directions (`up`, `right`, `down`, `left`) produce identical post-move matrices and merge score deltas between `bitboard.ts` and `Game2048.move()`.
   - Verify high-value tiles (`2048`, `4096`, `8192`, `16384`) encode, merge, and evaluate without overflow.
2. **Event Bus, Takeover & Persistence (`tests/integration.test.ts`)**:
   - Verify `solver:move` with a stale `seqId` is rejected as a no-op.
   - Verify manual keypress (`ArrowLeft` / `w`) or `UNDO` during active autoplay immediately pauses the solver and restores CSS transitions.
   - Verify `HINT` leaves `isAiAssisted === false` and updates `pixel2048_best`, whereas `STEP` or `AUTO` sets `isAiAssisted === true` (persisting across `UNDO`) and routes high scores exclusively to `pixel2048_ai_best`.
   - Verify reaching `2048` in Endless autoplay does not activate `#game-overlay`, while `2048 CAP` pauses autoplay and displays `#game-overlay` with `#btn-overlay-continue`.
3. **Expectimax Win-Rate & Latency Benchmark (`tests/expectimax.bench.test.ts`)**:
   - Run `N = 20` full headless games using standard `90%/10%` stochastic spawns.
   - Assert **>= 90%** of runs reach at least the `2048` tile.
   - Assert p95 single-move search time stays well within interactive bounds (`< 30ms` on standard hardware).
