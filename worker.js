/**
 * @typedef {object} FontSource
 * @property {ArrayBuffer} fontBuffer Worker へ転送するフォントデータ。
 * @property {'default' | 'ttf' | 'otf'} fontKind 既定フォントまたは選択ファイルの形式。
 */

/**
 * @typedef {object} GenerationRequest
 * @property {'generate'} type メッセージ種別。
 * @property {FontSource & {size: number, glyphs: string[]}} payload 基準サイズ（mm）、X・Y・Z 順の入力文字列、フォント。
 */

/**
 * @typedef {object} GenerationResult
 * @property {'result'} type メッセージ種別。
 * @property {string} figureJson Plotly プレビューの JSON。
 * @property {number} solidsCount 生成したソリッドの数。
 * @property {string[]} chars 生成に使用した文字。X・Y・Z 軸の順。
 * @property {number} size 基準サイズ（mm）。
 * @property {Uint8Array} stlData STL のバイト列。
 * @property {Uint8Array} stepData STEP のバイト列。
 */

/**
 * @typedef {object} WorkerStatus
 * @property {'status'} type メッセージ種別。
 * @property {'loading' | 'ready' | 'error'} status 初期化の状態。
 * @property {string} message 画面に表示するメッセージ。
 */

/**
 * @typedef {object} GenerationError
 * @property {'error'} type メッセージ種別。
 * @property {string} message 画面に表示する生成エラー。
 */

/** @typedef {Awaited<ReturnType<typeof loadPyodide>>} PyodideRuntime */

/** @type {PyodideRuntime | undefined} 初期化が完了した Python ランタイム。 */
let pyodide;
let pathKitReady;
let generating = false;
const pathKitUrl = 'https://cdn.jsdelivr.net/npm/pathkit-wasm@1.0.0/bin/';
const stlPath = '/tmp/model.stl';
const stepPath = '/tmp/model.step';

/**
 * PathKit を必要に応じて初期化し、グリフ輪郭の重複を解消する。
 * @param {string} svgPath SVG の path 要素の d 属性値。
 * @returns {Promise<string>} 修復した輪郭の SVG パスデータ。
 * @throws {Error} PathKit の初期化、パスの読み込み、または輪郭の修復に失敗した場合。
 */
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

/**
 * Python ソースを取得し、ランタイムで実行する。
 * @param {PyodideRuntime} runtime ソースを実行するランタイム。
 * @param {string} path Worker から取得する Python ファイルの URL。
 * @returns {Promise<void>}
 * @throws {Error} ソースの取得または実行に失敗した場合。
 */
async function loadPythonSource(runtime, path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${path} を読み込めませんでした (HTTP ${response.status})。`);
  await runtime.runPythonAsync(await response.text());
}

/**
 * Python のインストーラーを呼び出し、完了後に関数プロキシを解放する。
 * @param {PyodideRuntime} runtime インストーラーを読み込み済みのランタイム。
 * @param {string} functionName Python のグローバル名前空間にある非同期関数名。
 * @returns {Promise<void>}
 * @throws {Error} インストーラーの取得または実行に失敗した場合。
 */
async function installDependency(runtime, functionName) {
  const install = runtime.globals.get(functionName);
  try {
    await install();
  } finally {
    install.destroy();
  }
}

/**
 * Python ランタイムと CAD の依存関係を初期化し、進捗と成否をメインスレッドへ通知する。
 * @returns {Promise<void>}
 */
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

self.addEventListener('message', /**
 * 生成要求を処理し、プレビューと出力データまたはエラーを返す。
 * 生成中に届いた要求は無視し、処理後に一時出力を削除する。
 * @param {MessageEvent<GenerationRequest>} event メインスレッドからの生成要求。
 * @returns {Promise<void>}
 */ async ({ data }) => {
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
