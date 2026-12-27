import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const indexHtmlPath = path.resolve(__dirname, '..', 'index.html');
const htmlSource = fs.readFileSync(indexHtmlPath, 'utf8');

// Extract inline <script> block from index.html
const scriptMatch = htmlSource.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(scriptMatch, 'index.html must contain an inline <script> block');
const inlineScript = scriptMatch[1];

// Minimal, faithful DOM environment for running index.html game + solver in Node
function createGameEnvironment() {
  const storage = new Map();
  const localStorage = {
    getItem: (k) => (storage.has(k) ? String(storage.get(k)) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
    clear: () => storage.clear(),
  };

  class MockClassList {
    constructor(el) {
      this.el = el;
    }
    _set() {
      return new Set((this.el.className || '').split(/\s+/).filter(Boolean));
    }
    _sync(set) {
      this.el.className = Array.from(set).join(' ');
    }
    add(...tokens) {
      const s = this._set();
      tokens.forEach((t) => s.add(t));
      this._sync(s);
    }
    remove(...tokens) {
      const s = this._set();
      tokens.forEach((t) => s.delete(t));
      this._sync(s);
    }
    toggle(token, force) {
      const s = this._set();
      const shouldHave = force !== undefined ? !!force : !s.has(token);
      if (shouldHave) s.add(token);
      else s.delete(token);
      this._sync(s);
      return shouldHave;
    }
    contains(token) {
      return this._set().has(token);
    }
  }

  class MockElement extends EventTarget {
    constructor(tagName = 'DIV', id = '', className = '', textContent = '') {
      super();
      this.tagName = tagName.toUpperCase();
      this.id = id;
      this.className = className;
      this._textContent = textContent;
      this.dataset = {};
      this.style = {};
      this.children = [];
      this.parentNode = null;
      this.classList = new MockClassList(this);
    }
    get textContent() {
      return this._textContent;
    }
    set textContent(v) {
      this._textContent = String(v);
    }
    get innerHTML() {
      return '';
    }
    set innerHTML(v) {
      if (v === '') {
        this.children.forEach((c) => { c.parentNode = null; });
        this.children = [];
      }
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      }
    }
    click() {
      this.dispatchEvent(new Event('click'));
    }
    querySelectorAll(selector) {
      if (selector === '.tile') {
        return this.children.filter((c) => c.classList.contains('tile'));
      }
      return [];
    }
    querySelector(selector) {
      const dirMatch = selector.match(/^\[data-dir="(.+)"\]$/);
      if (dirMatch) {
        return this.children.find((c) => c.dataset.dir === dirMatch[1]) || null;
      }
      return null;
    }
  }

  const elementsById = new Map();
  function reg(id, tag = 'DIV', cls = '', text = '') {
    const el = new MockElement(tag, id, cls, text);
    elementsById.set(id, el);
    return el;
  }

  reg('tiles-container', 'DIV', 'tiles-container');
  reg('score', 'DIV', 'score-val', '0');
  reg('best-score', 'DIV', 'score-val', '0');
  reg('game-overlay', 'DIV', 'overlay');
  reg('overlay-title', 'DIV', 'overlay-title', 'GAME OVER');
  reg('btn-overlay-continue', 'BUTTON', 'btn btn-secondary', 'KEEP PLAYING');
  reg('btn-overlay-restart', 'BUTTON', 'btn', 'TRY AGAIN');
  reg('btn-reset', 'BUTTON', 'btn', 'RESET [R]');
  reg('btn-undo', 'BUTTON', 'btn btn-secondary', 'UNDO [U]');
  reg('btn-autoplay', 'BUTTON', 'btn btn-autoplay', 'AUTO [A]');
  reg('btn-sound', 'BUTTON', 'btn btn-secondary', '🔊');
  reg('dpad-up', 'BUTTON', 'dpad-btn dpad-up', '▲');
  reg('dpad-down', 'BUTTON', 'dpad-btn dpad-down', '▼');
  reg('dpad-left', 'BUTTON', 'dpad-btn dpad-left', '◄');
  reg('dpad-right', 'BUTTON', 'dpad-btn dpad-right', '►');

  // HUD elements
  reg('solver-hud', 'DIV', 'pixel-box solver-hud');
  reg('hud-status', 'SPAN', 'solver-badge', 'IDLE');
  reg('hud-ai-best', 'SPAN', '', '0');
  reg('btn-solver-step', 'BUTTON', 'btn-mini accent', 'STEP [.]');
  reg('btn-solver-hint', 'BUTTON', 'btn-mini accent', 'HINT [H]');
  reg('btn-speed-watch', 'BUTTON', 'btn-mini active', 'WATCH');
  reg('btn-speed-fast', 'BUTTON', 'btn-mini', 'FAST');
  reg('btn-speed-turbo', 'BUTTON', 'btn-mini', 'TURBO');
  reg('btn-toggle-cap', 'BUTTON', 'btn-mini', '2048 CAP: OFF');
  reg('btn-toggle-loop', 'BUTTON', 'btn-mini', 'AUTO-LOOP: OFF');
  reg('btn-reset-stats', 'BUTTON', 'btn-mini', 'CLR');
  reg('hud-best-move', 'SPAN', 'telemetry-val', '--');
  reg('hud-depth', 'SPAN', 'telemetry-val', '--');
  reg('hud-throughput', 'SPAN', 'telemetry-val', '--');
  reg('hud-winrate', 'SPAN', 'telemetry-val', '0 / --');
  reg('hud-peak', 'B', '', '0');

  const dirScoresEl = reg('hud-dir-scores', 'DIV', 'solver-dirs');
  ['down', 'right', 'left', 'up'].forEach((d) => {
    const span = new MockElement('SPAN');
    span.dataset.dir = d;
    dirScoresEl.appendChild(span);
  });

  const boardContainer = new MockElement('DIV', '', 'board-container');

  class MockKeyboardEvent extends Event {
    constructor(type, init = {}) {
      super(type, init);
      this.key = init.key || '';
      this.code = init.code || '';
      this.keyCode = init.keyCode || 0;
      this.which = init.which || 0;
      this.shiftKey = !!init.shiftKey;
    }
  }

  class MockCustomEvent extends Event {
    constructor(type, init = {}) {
      super(type, init);
      this.detail = init.detail;
    }
  }

  const winTarget = new EventTarget();
  const docTarget = new EventTarget();

  let rafCounter = 1;
  const activeTimeouts = new Set();
  const activeIntervals = new Set();

  const windowObj = {
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
    dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    localStorage,
    KeyboardEvent: MockKeyboardEvent,
    CustomEvent: MockCustomEvent,
    Event,
    performance,
    requestAnimationFrame: (cb) => {
      const id = rafCounter++;
      const t = setTimeout(() => {
        activeTimeouts.delete(t);
        cb(performance.now());
      }, 4);
      t._rafId = id;
      activeTimeouts.add(t);
      return t;
    },
    cancelAnimationFrame: (t) => {
      clearTimeout(t);
      activeTimeouts.delete(t);
    },
    setTimeout: (fn, ms) => {
      const t = setTimeout(() => {
        activeTimeouts.delete(t);
        fn();
      }, ms);
      activeTimeouts.add(t);
      return t;
    },
    clearTimeout: (t) => {
      clearTimeout(t);
      activeTimeouts.delete(t);
    },
    setInterval: (fn, ms) => {
      const i = setInterval(fn, ms);
      activeIntervals.add(i);
      return i;
    },
    clearInterval: (i) => {
      clearInterval(i);
      activeIntervals.delete(i);
    },
  };

  const documentObj = {
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
    getElementById: (id) => elementsById.get(id) || null,
    querySelector: (sel) => (sel === '.board-container' ? boardContainer : null),
    createElement: (tag) => new MockElement(tag),
  };

  windowObj.document = documentObj;

  const context = vm.createContext({
    window: windowObj,
    document: documentObj,
    localStorage,
    KeyboardEvent: MockKeyboardEvent,
    CustomEvent: MockCustomEvent,
    Event,
    performance,
    setTimeout: windowObj.setTimeout,
    clearTimeout: windowObj.clearTimeout,
    setInterval: windowObj.setInterval,
    clearInterval: windowObj.clearInterval,
    requestAnimationFrame: windowObj.requestAnimationFrame,
    cancelAnimationFrame: windowObj.cancelAnimationFrame,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Float64Array,
    Map,
    Set,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Date,
     parseInt,
    console,
  });

  vm.runInContext(inlineScript, context);
  documentObj.dispatchEvent(new Event('DOMContentLoaded'));

  function cleanup() {
    if (windowObj.stopAutoplay) windowObj.stopAutoplay();
    activeTimeouts.forEach((t) => clearTimeout(t));
    activeIntervals.forEach((i) => clearInterval(i));
    activeTimeouts.clear();
    activeIntervals.clear();
  }

  return { window: windowObj, document: documentObj, elementsById, cleanup };
}

function setExactBoard(game, matrix) {
  game.tiles = [];
  game.board = matrix.map((r) => r.slice());
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      if (matrix[r][c] > 0) {
        game.tiles.push({
          id: game.nextTileId++,
          value: matrix[r][c],
          r,
          c,
          isNew: false,
          isMerged: false,
          toRemove: false,
        });
      }
    }
  }
  game.tilesContainer.innerHTML = '';
  game.updateUI();
}

test('HTML Markup & Global API Contract (#btn-autoplay "AUTO [A]", startAutoplay, stopAutoplay, getGameState)', () => {
  assert.match(
    htmlSource,
    /<div class="controls"[\s\S]*?<button[^>]*id="btn-autoplay"[^>]*>AUTO \[A\]<\/button>/,
    '#btn-autoplay ("AUTO [A]") must exist inside .controls'
  );

  const env = createGameEnvironment();
  try {
    const { window } = env;
    assert.equal(typeof window.Pixel2048Solver, 'function', 'Pixel2048Solver class exposed');
    assert.equal(typeof window.startAutoplay, 'function', 'window.startAutoplay exposed');
    assert.equal(typeof window.stopAutoplay, 'function', 'window.stopAutoplay exposed');
    assert.equal(typeof window.getGameState, 'function', 'window.getGameState exposed');
    assert.equal(typeof window.solver, 'object', 'window.solver namespace exposed');

    const initial = window.getGameState();
    assert.equal(initial.board.length, 4);
    assert.equal(initial.isAutoplayRunning, false);

    const btn = env.elementsById.get('btn-autoplay');
    assert.equal(btn.textContent, 'AUTO [A]');
    assert.equal(btn.classList.contains('active'), false);

    // Click #btn-autoplay -> starts solver, switches label to STOP [A]
    btn.click();
    assert.equal(window.getGameState().isAutoplayRunning, true);
    assert.equal(btn.textContent, 'STOP [A]');
    assert.equal(btn.classList.contains('active'), true);

    // Click #btn-autoplay again -> stops solver, restores AUTO [A]
    btn.click();
    assert.equal(window.getGameState().isAutoplayRunning, false);
    assert.equal(btn.textContent, 'AUTO [A]');
    assert.equal(btn.classList.contains('active'), false);
  } finally {
    env.cleanup();
  }
});

test('Bitboard / 16-bit Row Lookup Table Parity vs Game2048.move() across 1,200 random boards', () => {
  const env = createGameEnvironment();
  try {
    const { window } = env;
    const Solver = window.Pixel2048Solver;
    const solver = window.solverInstance;
    const game = window.game;

    // Disable random tile spawn temporarily to compare pure deterministic slide+merge
    const origAddRandom = game.addRandomTile.bind(game);
    game.addRandomTile = () => {};

    const tileChoices = [0, 0, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384];
    const dirs = ['down', 'right', 'left', 'up'];

    for (let trial = 0; trial < 1200; trial++) {
      const matrix = Array.from({ length: 4 }, () =>
        Array.from({ length: 4 }, () => tileChoices[Math.floor(Math.random() * tileChoices.length)])
      );
      const dir = dirs[trial % 4];

      const [r0, r1, r2, r3] = solver.encodeBoard(matrix);
      const [nr0, nr1, nr2, nr3] = Solver.executeMoveRows(dir, r0, r1, r2, r3);
      const solverChanged = nr0 !== r0 || nr1 !== r1 || nr2 !== r2 || nr3 !== r3;

      game.gameOver = false;
      setExactBoard(game, matrix);
      const gameChanged = game.move(dir, 'manual');

      assert.equal(solverChanged, gameChanged, `Move legality mismatch on trial ${trial} (${dir})`);

      const expectedRows = [nr0, nr1, nr2, nr3];
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          const exp = (expectedRows[r] >> ((3 - c) * 4)) & 0xf;
          const solverVal = exp === 0 ? 0 : 1 << exp;
          assert.equal(
            solverVal,
            game.board[r][c],
            `Post-move cell (${r},${c}) mismatch on trial ${trial} (${dir})`
          );
        }
      }
    }

    game.addRandomTile = origAddRandom;
  } finally {
    env.cleanup();
  }
});

test('Pixel2048Solver reads live DOM .tile values (ignoring removing tiles) & dispatches synthetic KeyboardEvents', async () => {
  const env = createGameEnvironment();
  try {
    const { window } = env;
    const game = window.game;
    const solver = window.solverInstance;

    const testBoard = [
      [0, 0, 2, 4],
      [0, 8, 16, 32],
      [0, 64, 128, 256],
      [2, 512, 1024, 1024],
    ];
    setExactBoard(game, testBoard);

    // Inject a stale sliding tile marked data-to-remove="true" to verify DOM reader ignores it
    const ghostTile = env.document.createElement('div');
    ghostTile.className = 'tile tile-512 tile-row-1 tile-col-1';
    ghostTile.textContent = '512';
    ghostTile.dataset.toRemove = 'true';
    ghostTile.style.zIndex = '5';
    game.tilesContainer.appendChild(ghostTile);

    const domRead = JSON.parse(JSON.stringify(solver.readBoard()));
    assert.deepEqual(domRead, testBoard, 'readBoard() must reconstruct exact 4x4 matrix from DOM .tile elements');

    const dispatchedKeys = [];
    window.addEventListener('keydown', (e) => {
      dispatchedKeys.push({ key: e.key, isSolverEvent: !!e.isSolverEvent });
    });

    // Bottom row has [2, 512, 1024, 1024] -> RIGHT merges 1024+1024=2048 into bottom-right (3,3)!
    const chosen = await window.solver.step();
    assert.equal(chosen, 'right', 'Solver should merge 1024+1024 into bottom-right corner (3,3)');
    assert.equal(dispatchedKeys.length, 1, 'Solver must dispatch a synthetic KeyboardEvent');
    assert.equal(dispatchedKeys[0].key, 'ArrowRight');
    assert.equal(dispatchedKeys[0].isSolverEvent, true);
    assert.equal(game.board[3][3], 2048, '2048 tile must be locked in bottom-right corner (3,3)');
  } finally {
    env.cleanup();
  }
});

test('Event Bus, Manual Takeover, Stale seqId Rejection, Score Taint Isolation & 2048 Overlay Rules', async () => {
  const env = createGameEnvironment();
  try {
    const { window } = env;
    const game = window.game;
    const solver = window.solverInstance;

    // 1. HINT does not taint human score
    setExactBoard(game, [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 2, 2],
      [0, 0, 4, 4],
    ]);
    await window.solver.hint();
    assert.equal(window.getGameState().isAiAssisted, false, 'HINT must not taint isAiAssisted');

    // Manual move updates human bestScore
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight' }));
    assert.equal(window.getGameState().isAiAssisted, false);
    assert.ok(window.getGameState().bestScore > 0, 'Manual play updates human bestScore');
    const humanBestAfterManual = window.getGameState().bestScore;

    // 2. Stale seqId on solver:move is rejected
    const seqBefore = window.getGameState().seqId;
    window.dispatchEvent(
      new window.CustomEvent('solver:move', { detail: { direction: 'down', seqId: seqBefore + 999 } })
    );
    assert.equal(window.getGameState().seqId, seqBefore, 'Stale seqId solver:move must be ignored');

    // 3. Autoplay sets isAiAssisted = true, persists across UNDO, and pauses on manual takeover
    window.startAutoplay(25);
    assert.equal(window.getGameState().isAutoplayRunning, true);
    assert.equal(game.tilesContainer.classList.contains('solver-fast'), true, 'Fast pacing enables .solver-fast');

    await window.solver.step(); // executes 1 solver move & pauses continuous loop
    assert.equal(window.getGameState().isAiAssisted, true, 'Solver move taints run as AI-assisted');
    assert.equal(window.getGameState().bestScore, humanBestAfterManual, 'AI score must not overwrite human bestScore');

    game.undo();
    assert.equal(window.getGameState().isAiAssisted, true, 'UNDO must never clear isAiAssisted taint');

    // Start autoplay again and test instant manual takeover via real keypress
    window.startAutoplay(30);
    assert.equal(window.getGameState().isAutoplayRunning, true);
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown' }));
    assert.equal(window.getGameState().isAutoplayRunning, false, 'Manual keypress must immediately pause autoplay');
    assert.equal(game.tilesContainer.classList.contains('solver-fast'), false, 'Manual takeover restores CSS transitions');

    // 4. Endless autoplay past 2048 does NOT show #game-overlay, while 2048 CAP pauses & shows overlay
    window.resetGame();
    assert.equal(window.getGameState().isAiAssisted, false, 'RESET clears isAiAssisted');

    setExactBoard(game, [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 1024, 1024],
    ]);
    solver.stopAt2048 = false;
    solver.isRunning = true;
    solver.dispatchMove('right');
    assert.equal(game.gameWon, true);
    assert.equal(
      game.overlayEl.classList.contains('active'),
      false,
      'Endless autoplay must not cover the board with #game-overlay at 2048'
    );
    solver.stop();

    window.resetGame();
    setExactBoard(game, [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 1024, 1024],
    ]);
    solver.stopAt2048 = true;
    solver.isRunning = true;
    solver.dispatchMove('right');
    assert.equal(
      game.overlayEl.classList.contains('active'),
      true,
      '2048 CAP must display #game-overlay upon reaching 2048'
    );
    assert.equal(game.overlayContinueBtn.style.display, 'inline-block', '#btn-overlay-continue visible on win');
  } finally {
    env.cleanup();
  }
});

test('Expectimax Benchmark: >= 90% 2048 Win Rate, Bottom-Right Corner Locking, DOWN/RIGHT Priority & < 30ms p95', () => {
  const env = createGameEnvironment();
  try {
    const { window } = env;
    const Solver = window.Pixel2048Solver;
    const solver = new Solver();

    function spawnRandom(rows) {
      const empties = [];
      for (let r = 0; r < 4; r++) {
        for (let shift = 12; shift >= 0; shift -= 4) {
          if (((rows[r] >> shift) & 0xf) === 0) empties.push([r, shift]);
        }
      }
      if (!empties.length) return;
      const [r, shift] = empties[Math.floor(Math.random() * empties.length)];
      rows[r] |= (Math.random() < 0.9 ? 1 : 2) << shift;
    }

    function rowsToMatrix(rows) {
      return rows.map((row) => [
        ((row >> 12) & 0xf) ? 1 << ((row >> 12) & 0xf) : 0,
        ((row >> 8) & 0xf) ? 1 << ((row >> 8) & 0xf) : 0,
        ((row >> 4) & 0xf) ? 1 << ((row >> 4) & 0xf) : 0,
        (row & 0xf) ? 1 << (row & 0xf) : 0,
      ]);
    }

    const GAMES = 20;
    let wins2048 = 0;
    let totalMoves = 0;
    let brLockedMoves = 0;
    const dirCounts = { down: 0, right: 0, left: 0, up: 0 };
    const latencies = [];

    for (let g = 0; g < GAMES; g++) {
      let rows = [0, 0, 0, 0];
      spawnRandom(rows);
      spawnRandom(rows);

      while (true) {
        const evalRes = solver.evaluate(rowsToMatrix(rows));
        latencies.push(evalRes.elapsedMs);
        const dir = evalRes.bestMove;
        if (!dir) break;

        dirCounts[dir]++;
        rows = Solver.executeMoveRows(dir, rows[0], rows[1], rows[2], rows[3]);
        spawnRandom(rows);
        totalMoves++;

        let maxExp = 0;
        for (let r = 0; r < 4; r++) {
          for (let c = 0; c < 4; c++) {
            const exp = (rows[r] >> ((3 - c) * 4)) & 0xf;
            if (exp > maxExp) maxExp = exp;
          }
        }
        if ((rows[3] & 0xf) === maxExp) brLockedMoves++;
        if (1 << maxExp >= 2048) {
          wins2048++;
          break;
        }
      }
    }

    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.floor(latencies.length * 0.95)];
    const winRate = wins2048 / GAMES;
    const brLockRate = brLockedMoves / totalMoves;
    const downRightShare = (dirCounts.down + dirCounts.right) / totalMoves;

    console.log(
      `[Benchmark] 2048 Wins: ${wins2048}/${GAMES} (${(winRate * 100).toFixed(1)}%), ` +
      `Bottom-Right Lock: ${(brLockRate * 100).toFixed(1)}%, ` +
      `DOWN+RIGHT Share: ${(downRightShare * 100).toFixed(1)}%, ` +
      `p95 Latency: ${p95.toFixed(2)}ms`
    );

    assert.ok(winRate >= 0.9, `Expected >= 90% 2048 win rate, got ${(winRate * 100).toFixed(1)}%`);
    assert.ok(brLockRate >= 0.95, `Expected >= 95% bottom-right lock rate, got ${(brLockRate * 100).toFixed(1)}%`);
    assert.ok(downRightShare > 0.65, `Expected DOWN+RIGHT dominance (>65%), got ${(downRightShare * 100).toFixed(1)}%`);
    assert.ok(p95 < 30, `Expected p95 single-move latency < 30ms, got ${p95.toFixed(2)}ms`);
  } finally {
    env.cleanup();
  }
});
