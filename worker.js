let pyodide;
let pathKitReady;
let generating = false;
const pathKitUrl = 'https://cdn.jsdelivr.net/npm/pathkit-wasm@1.0.0/bin/';
const stlPath = '/tmp/model.stl';
const stepPath = '/tmp/model.step';

async function simplifyGlyphOutline(svgPath) {
  pathKitReady ??= Promise.resolve().then(() => {
    importScripts(pathKitUrl + 'pathkit.js');
    return PathKitInit({ locateFile: (name) => pathKitUrl + name });
  }).catch((error) => {
    pathKitReady = null;
    throw error;
  });
  const pathKit = await pathKitReady;
  const path = pathKit.FromSVGString(svgPath);
  if (!path) throw new Error('フォントの輪郭を読み込めませんでした。');
  try {
    if (!path.simplify()) throw new Error('フォントの輪郭の重複を除去できませんでした。');
    return path.toSVGString();
  } finally {
    path.delete();
  }
}

async function loadPythonSource(runtime, path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${path} を読み込めませんでした (HTTP ${response.status})。`);
  await runtime.runPythonAsync(await response.text());
}

async function installDependency(runtime, functionName) {
  const install = runtime.globals.get(functionName);
  try {
    await install();
  } finally {
    install.destroy();
  }
}

async function initializePyodide() {
  try {
    self.postMessage({ type: 'status', status: 'loading', message: 'Pyodide を読み込み中...' });
    // OCP.wasm provides CPython 3.13 wheels for the 2025_0 ABI.
    importScripts("https://cdn.jsdelivr.net/pyodide/v0.29.5/full/pyodide.js");
    const runtime = await loadPyodide();
    await runtime.loadPackage(['micropip', 'fonttools']);
    runtime.registerJsModule('glyph_outlines', { simplifyGlyphOutline });

    self.postMessage({ type: 'status', status: 'loading', message: 'build123d をインストール中...' });
    await loadPythonSource(runtime, './dependencies.py');
    await installDependency(runtime, 'install_build123d');

    self.postMessage({ type: 'status', status: 'loading', message: 'plotly をインストール中...' });
    await installDependency(runtime, 'install_plotly');
    await loadPythonSource(runtime, './glyph_model.py');
    runtime.FS.mkdir('/fonts');
    pyodide = runtime;
    self.postMessage({ type: 'status', status: 'ready', message: '準備完了。立体を生成できます。' });
  } catch (error) {
    self.postMessage({
      type: 'status', status: 'error', message: `初期化に失敗しました。 ${error.message}`,
    });
  }
}

self.addEventListener('message', async ({ data }) => {
  if (data.type !== 'generate' || generating) return;

  generating = true;
  try {
    if (!pyodide) throw new Error('CAD エンジンは準備中です。');
    const { size, glyphs, fontBuffer, fontKind } = data.payload;
    if (!Number.isFinite(size) || size < 5 || size > 200) {
      throw new Error('基準サイズは 5〜200 mm で入力してください。');
    }

    const chars = ['X', 'Y', 'Z'].map((axis, index) => {
      const [char] = (glyphs[index] ?? '').trimStart();
      if (!char) throw new Error(`${axis}軸の文字を入力してください。`);
      return char;
    });
    const fontPath = fontKind === 'default'
      ? '/fonts/default.ttf'
      : fontKind === 'otf' ? '/fonts/custom.otf' : '/fonts/custom.ttf';
    pyodide.FS.writeFile(fontPath, new Uint8Array(fontBuffer));

    const generateFigure = pyodide.globals.get('generate_figure');
    try {
      const result = await generateFigure(size, ...chars, fontPath, stlPath, stepPath);
      const { error, figureJson, solidsCount } = JSON.parse(result);
      if (error) {
        self.postMessage({ type: 'error', message: error });
      } else {
        const stlData = pyodide.FS.readFile(stlPath);
        const stepData = pyodide.FS.readFile(stepPath);
        self.postMessage(
          { type: 'result', figureJson, solidsCount, chars, size, stlData, stepData },
          [stlData.buffer, stepData.buffer],
        );
      }
    } finally {
      generateFigure.destroy();
      for (const path of [stlPath, stepPath]) {
        if (pyodide.FS.analyzePath(path).exists) pyodide.FS.unlink(path);
      }
    }
  } catch (error) {
    self.postMessage({ type: 'error', message: `立体の生成に失敗しました。 ${error.message}` });
  } finally {
    generating = false;
  }
});

initializePyodide();
