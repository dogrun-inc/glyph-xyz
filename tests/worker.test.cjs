const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const source = readFileSync(join(__dirname, '../worker.js'), 'utf8');

async function startWorker(generate, { loadError, initPathKit, installError } = {}) {
  const messages = [];
  const calls = [];
  const initialization = [];
  const files = new Map();
  let destroyed = 0;
  let handleMessage;
  let outlines;
  let initialized;
  const ready = new Promise((resolve) => { initialized = resolve; });
  const runtime = {
    loadPackage: async () => {},
    registerJsModule: (name, module) => {
      if (name === 'glyph_outlines') outlines = module;
    },
    runPythonAsync: async (source) => { initialization.push(source); },
    FS: {
      mkdir: () => {},
      writeFile: (path, data) => files.set(path, data),
      readFile: (path) => {
        assert.ok(files.has(path), path);
        return files.get(path);
      },
      analyzePath: (path) => ({ exists: files.has(path) }),
      unlink: (path) => files.delete(path),
    },
    globals: {
      get: (name) => {
        if (name === 'install_build123d' || name === 'install_plotly') {
          return Object.assign(async () => {
            initialization.push(name);
            if (name === 'install_build123d' && installError) throw installError;
          }, { destroy: () => { initialization.push(`destroy ${name}`); } });
        }
        assert.equal(name, 'generate_figure');
        return Object.assign(async (...args) => {
          calls.push(args);
          return generate(files, ...args);
        }, { destroy: () => { destroyed++; } });
      },
    },
  };
  runInNewContext(source, {
    self: {
      addEventListener: (type, handler) => {
        assert.equal(type, 'message');
        handleMessage = handler;
      },
      postMessage: (data, transfer = []) => {
        messages.push({ data, transfer: Array.from(transfer) });
        if (data.type === 'status' && data.status !== 'loading') initialized(data);
      },
    },
    importScripts: () => {},
    PathKitInit: initPathKit,
    loadPyodide: async () => {
      if (loadError) throw loadError;
      return runtime;
    },
    fetch: async (path) => ({
      ok: true,
      text: async () => readFileSync(join(__dirname, '..', path), 'utf8'),
    }),
  }, { filename: 'worker.js' });
  return {
    status: await ready, messages, calls, files, outlines, initialization,
    get destroyed() { return destroyed; },
    send: (overrides = {}) => handleMessage({
      data: {
        type: 'generate',
        payload: {
          size: 30, glyphs: [' Gx', ' E', ' 𠮷B'],
          fontBuffer: Uint8Array.of(10, 20).buffer, fontKind: 'default',
          ...overrides,
        },
      },
    }),
  };
}

function createExports(files, size, x, y, z, font, stl, step) {
  files.set(stl, Uint8Array.of(1, 2));
  files.set(step, Uint8Array.of(3, 4));
  return JSON.stringify({ figureJson: '{}', solidsCount: 2 });
}

test('Worker normalizes glyphs, routes fonts, transfers exports and cleans up', { timeout: 3000 }, async () => {
  const worker = await startWorker(createExports);
  assert.equal(worker.status.status, 'ready');
  for (const [fontKind, path, size] of [
    ['default', '/fonts/default.ttf', 30],
    ['ttf', '/fonts/custom.ttf', 5],
    ['otf', '/fonts/custom.otf', 200],
  ]) {
    await worker.send({ fontKind, size });
    const args = worker.calls.at(-1);
    assert.deepEqual(args.slice(0, 5), [size, 'G', 'E', '𠮷', path]);
    assert.deepEqual(Array.from(worker.files.get(path)), [10, 20]);
    const { data, transfer } = worker.messages.at(-1);
    assert.equal(data.type, 'result');
    assert.equal(data.size, size);
    assert.equal(data.solidsCount, 2);
    assert.equal(data.figureJson, '{}');
    assert.deepEqual(Array.from(data.chars), ['G', 'E', '𠮷']);
    assert.deepEqual(data.stlData, Uint8Array.of(1, 2));
    assert.deepEqual(data.stepData, Uint8Array.of(3, 4));
    assert.equal(transfer.length, 2);
    assert.equal(transfer[0], data.stlData.buffer);
    assert.equal(transfer[1], data.stepData.buffer);
    for (const output of args.slice(5)) assert.equal(worker.files.has(output), false);
  }
  assert.equal(worker.destroyed, 3);
});

test('Worker rejects invalid sizes and blank glyphs before calling CAD', { timeout: 3000 }, async () => {
  const worker = await startWorker(createExports);
  for (const size of [4.9, 200.1, NaN, Infinity, '30']) {
    await worker.send({ size });
    assert.equal(worker.messages.at(-1).data.type, 'error');
    assert.match(worker.messages.at(-1).data.message, /基準サイズ.*200 mm/);
  }
  await worker.send({ glyphs: ['G', '  ', 'B'] });
  assert.equal(worker.messages.at(-1).data.type, 'error');
  assert.match(worker.messages.at(-1).data.message, /Y軸/);
  assert.equal(worker.calls.length, 0);
  assert.equal(worker.files.size, 0);
});

test('Worker reports CAD errors, removes partial exports and allows retry', { timeout: 3000 }, async () => {
  let attempt = 0;
  const worker = await startWorker((files, ...args) => {
    attempt++;
    if (attempt === 1) {
      files.set(args[5], Uint8Array.of(1));
      throw new Error('STEP export failed');
    }
    if (attempt === 2) return JSON.stringify({ error: 'no intersection' });
    return createExports(files, ...args);
  });
  await worker.send();
  assert.equal(worker.messages.at(-1).data.type, 'error');
  assert.match(worker.messages.at(-1).data.message, /STEP export failed/);
  assert.equal(worker.files.has(worker.calls[0][5]), false);
  await worker.send();
  assert.equal(worker.messages.at(-1).data.type, 'error');
  assert.equal(worker.messages.at(-1).data.message, 'no intersection');
  await worker.send();
  assert.equal(worker.messages.at(-1).data.type, 'result');
  assert.equal(worker.destroyed, 3);
});

test('Worker ignores a new generation request while CAD is running', { timeout: 3000 }, async () => {
  let complete;
  const gate = new Promise((resolve) => { complete = resolve; });
  const worker = await startWorker(async (...args) => {
    await gate;
    return createExports(...args);
  });
  const pending = worker.send();
  await worker.send({ size: 50 });
  complete();
  await pending;
  assert.equal(worker.calls.length, 1);
  assert.equal(worker.messages.filter(({ data }) => data.type === 'result').length, 1);
});

test('Worker reports initialization failure', { timeout: 3000 }, async () => {
  const worker = await startWorker(createExports, { loadError: new Error('runtime unavailable') });
  assert.equal(worker.status.status, 'error');
  assert.match(worker.status.message, /runtime unavailable/);
});

test('Worker loads Python sources and awaits dependency installers in order', { timeout: 3000 }, async () => {
  const worker = await startWorker(createExports);
  assert.equal(worker.status.status, 'ready');
  assert.deepEqual(worker.initialization, [
    readFileSync(join(__dirname, '../dependencies.py'), 'utf8'),
    'install_build123d', 'destroy install_build123d',
    'install_plotly', 'destroy install_plotly',
    readFileSync(join(__dirname, '../glyph_model.py'), 'utf8'),
  ]);

  const failed = await startWorker(createExports, { installError: new Error('wheel unavailable') });
  assert.equal(failed.status.status, 'error');
  assert.match(failed.status.message, /wheel unavailable/);
  assert.deepEqual(failed.initialization.slice(1), ['install_build123d', 'destroy install_build123d']);
});

test('Outline repair retries PathKit initialization and releases paths after success or failure', { timeout: 3000 }, async () => {
  let starts = 0;
  const deleted = [];
  const worker = await startWorker(createExports, {
    initPathKit: async () => {
      if (++starts === 1) throw new Error('PathKit unavailable');
      return {
        FromSVGString: (svg) => ({
          simplify: () => svg === 'valid outline',
          toSVGString: () => 'simplified outline',
          delete: () => deleted.push(svg),
        }),
      };
    },
  });
  const { simplifyGlyphOutline } = worker.outlines;
  await assert.rejects(simplifyGlyphOutline('valid outline'), /PathKit unavailable/);
  assert.equal(await simplifyGlyphOutline('valid outline'), 'simplified outline');
  await assert.rejects(simplifyGlyphOutline('invalid outline'), /重複/);
  assert.deepEqual(deleted, ['valid outline', 'invalid outline']);
  assert.equal(starts, 2);
});
