import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

// Keep settings tests isolated from the user's real Pi configuration.
const temp = mkdtempSync(join(process.cwd(), 'node_modules', '.pruner-status-'));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
await build({
  entryPoints: ['src/commands.ts', 'src/config.ts', 'src/types.ts'],
  // Cycling UI values should not launch background writes during test cleanup.
  // The standalone config entry point still uses the real filesystem.
  plugins: [{
    name: 'isolate-settings-ui',
    setup(builder) {
      builder.onResolve({ filter: /^\.\/config\.js$/ }, args =>
        args.importer.endsWith('commands.ts') ? { path: args.path, namespace: 'settings-ui' } : undefined);
      builder.onLoad({ filter: /.*/, namespace: 'settings-ui' }, () => ({
        contents: 'export async function saveConfig() {}',
      }));
    },
  }],
  outdir: temp, bundle: true, platform: 'node', format: 'esm',
  external: ['@earendil-works/pi-ai', '@earendil-works/pi-coding-agent', '@earendil-works/pi-tui'],
  outExtension: { '.js': '.mjs' },
});
const { pruneStatusText, setPruneStatusWidget, pendingTurnsText } = await import(pathToFileURL(join(temp, 'commands.mjs')));
const { DEFAULT_CONFIG, STATUS_WIDGET_ID } = await import(pathToFileURL(join(temp, 'types.mjs')));
const { SETTINGS_PATH, loadConfig, saveConfig } = await import(pathToFileURL(join(temp, 'config.mjs')));
const stats = { totalInputTokens: 1200, totalOutputTokens: 340, totalCost: .003, callCount: 1 };
const config = { ...DEFAULT_CONFIG, enabled: true, pruneOn: 'every-turn' };

test('status-only footer uses scissors and omits tokens/cost, even with usage', () => {
  const plain = { ...config, showPruneStatusCost: false };
  assert.equal(pruneStatusText(plain, stats), '✂ ON (Every turn)');
  assert.equal(pruneStatusText({ ...plain, enabled: false }, stats), '✂ OFF (Every turn)');
});

test('status + cost shows tokens/cost only after a summarizer call', () => {
  assert.equal(pruneStatusText(config, stats), '✂ ON (Every turn) │ ↑1.2k ↓340 $0.003');
  assert.equal(pruneStatusText(config), '✂ ON (Every turn)');
  assert.equal(pruneStatusText(config, { ...stats, callCount: 0 }), '✂ ON (Every turn)');
});

test('all footer modes apply to pending and summarizing states as well as idle', () => {
  const calls = [];
  const ctx = { ui: { setStatus: (...args) => calls.push(args) } };
  for (const state of [undefined, pendingTurnsText(config, 3), 'summarizing…']) {
    for (const showPruneStatusCost of [true, false]) {
      const cfg = { ...config, showPruneStatusCost };
      setPruneStatusWidget(ctx, cfg, state ?? stats, stats);
      assert.deepEqual(calls.at(-1), [STATUS_WIDGET_ID, pruneStatusText(cfg, stats, state)]);
      setPruneStatusWidget(ctx, { ...cfg, showPruneStatusLine: false }, state ?? stats, stats);
      assert.deepEqual(calls.at(-1), [STATUS_WIDGET_ID, undefined]);
    }
  }
});

test('settings retain old visibility and default missing/invalid cost flags to true', async () => {
  assert.ok(SETTINGS_PATH.startsWith(temp));
  mkdirSync(dirname(SETTINGS_PATH), { recursive: true });
  for (const showPruneStatusLine of [true, false]) {
    for (const cost of [undefined, 'false', null, 0]) {
      writeFileSync(SETTINGS_PATH, JSON.stringify({ showPruneStatusLine, showPruneStatusCost: cost }));
      const cfg = await loadConfig();
      assert.equal(cfg.showPruneStatusLine, showPruneStatusLine);
      assert.equal(cfg.showPruneStatusCost, true);
    }
  }
});

test('all three settings modes survive save/reload', async () => {
  for (const [showPruneStatusLine, showPruneStatusCost] of [[false, false], [true, false], [true, true]]) {
    await saveConfig({ ...config, showPruneStatusLine, showPruneStatusCost });
    const cfg = await loadConfig();
    assert.equal(cfg.showPruneStatusLine, showPruneStatusLine);
    assert.equal(cfg.showPruneStatusCost, showPruneStatusCost);
  }
});

test('Unicode and Nerd Font icons cover all counts and footer modes', () => {
  const calls = [];
  const ctx = { ui: { setStatus: (...args) => calls.push(args) } };
  for (const useNerdFontIcons of [false, true]) {
    const scissors = useNerdFontIcons ? '\uf0c4' : '✂';
    const turns = useNerdFontIcons ? '\uf021' : '↻';
    for (const showPruneStatusCost of [false, true]) {
      const cfg = { ...config, useNerdFontIcons, showPruneStatusCost };
      const suffix = showPruneStatusCost ? ' │ ↑1.2k ↓340 $0.003' : '';
      assert.equal(pruneStatusText(cfg, stats), `${scissors} ON (Every turn)${suffix}`);
      for (const count of [0, 1, 3]) {
        const pending = pendingTurnsText(cfg, count);
        assert.equal(pending, `${count} ${turns} pending`);
        setPruneStatusWidget(ctx, cfg, pending, stats);
        assert.deepEqual(calls.at(-1), [STATUS_WIDGET_ID, `${scissors} ${count} ${turns} pending${suffix}`]);
        setPruneStatusWidget(ctx, { ...cfg, showPruneStatusLine: false }, pending, stats);
        assert.deepEqual(calls.at(-1), [STATUS_WIDGET_ID, undefined]);
      }
      setPruneStatusWidget(ctx, cfg, 'summarizing…', stats);
      assert.deepEqual(calls.at(-1), [STATUS_WIDGET_ID, `${scissors} summarizing…${suffix}`]);
    }
  }
});

test('Nerd Font settings default off, reject invalid values, and persist both choices', async () => {
  assert.equal(DEFAULT_CONFIG.useNerdFontIcons, false);
  for (const value of [undefined, null, 'true', 1, false, true]) {
    writeFileSync(SETTINGS_PATH, JSON.stringify({ useNerdFontIcons: value }));
    assert.equal((await loadConfig()).useNerdFontIcons, value === true);
  }
  for (const useNerdFontIcons of [false, true]) {
    await saveConfig({ ...config, useNerdFontIcons });
    assert.equal((await loadConfig()).useNerdFontIcons, useNerdFontIcons);
  }
});

test('stable settings round-trip and invalid intervals default to ten', async () => {
  for (const reminderInterval of [0, -1, 1.5, '5', null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
    await saveConfig({ ...config, reminderInterval, reminderMode: 'unknown', remindUnprunedCount: false });
    const cfg = await loadConfig();
    assert.equal(cfg.reminderInterval, 10);
    assert.equal(cfg.reminderMode, 'ephemeral');
    assert.equal(cfg.remindUnprunedCount, false);
  }
  await saveConfig({ ...config, reminderMode: 'stable', reminderInterval: 17 });
  const cfg = await loadConfig();
  assert.equal(cfg.reminderMode, 'stable');
  assert.equal(cfg.reminderInterval, 17);
});

test('settings keep the frame and keyboard hint fixed while navigating, cycling and searching', async () => {
  const { initTheme } = await import('@earendil-works/pi-coding-agent');
  const { registerCommands } = await import(pathToFileURL(join(temp, 'commands.mjs')));
  initTheme('dark');
  let handler, overlay;
  const pi = {
    registerCommand: (_, command) => { handler = command.handler; },
    registerMessageRenderer() {},
  };
  registerCommands(pi, { value: { ...DEFAULT_CONFIG } }, null, null, () => {}, () => stats);
  const models = Array.from({ length: 20 }, (_, i) => ({ provider: 'local', id: 'm' + i, name: 'Model ' + i }));
  await handler('settings', {
    modelRegistry: { getAvailable: () => models },
    ui: { custom: factory => { overlay = factory({}, {}, {}, () => {}); }, setStatus() {} },
  });
  const down = () => overlay.handleInput('\x1b[B');
  const render = width => overlay.render(width).map(line => line.replace(/\x1b\[[0-9;]*m/g, ''));
  for (const width of [60, 42, 60]) {
    const initial = render(width);
    if (width === 60) assert.equal(initial.length, 23);
    const check = () => {
      const lines = render(width);
      assert.equal(lines.length, initial.length);
      assert.equal(lines[1], initial[1]);
      assert.equal(lines.at(-1), initial.at(-1));
      assert.match(lines.at(-2), /enter\/space/i);
      return lines.join(' ');
    };
    for (let i = 0; i < 11; i++) {
      const text = check();
      // The first and last options must stay on the same rows throughout navigation.
      const lines = render(width);
      assert.match(lines[2], /Enabled/);
      assert.match(lines[12], /Batching mode/);
      assert.doesNotMatch(text, /\(\d+\/11\)/);
      if (i === 2) assert.match(text, /standard Unicode icons/);
      if (i === 4) {
        for (let mode = 0; mode < 5; mode++) {
          assert.match(check().replace(/\s+/g, ' '), /cycle through modes\./);
          overlay.handleInput(' ');
        }
      }
      if (i === 5) {
        overlay.handleInput('\r');
        check();
        overlay.handleInput('z');
        assert.match(check(), /No matching settings/);
        overlay.handleInput('\x1b');
        check();
      }
      down();
    }
  }
});
