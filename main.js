const statusBox = document.querySelector('#status');
const viewer = document.querySelector('#viewer');
const previewDescription = document.querySelector('#preview-description');
const generateButton = document.querySelector('#generate-btn');
const stlButton = document.querySelector('#download-stl');
const stepButton = document.querySelector('#download-step');
const fontInput = document.querySelector('#font');
const glyphInputs = ['x', 'y', 'z'].map((axis) => document.querySelector(`#glyph-${axis}`));
const partsWarning = document.querySelector('#parts-warning');
const sizeInput = document.querySelector('#size');
const projectionButton = document.querySelector('#projection');
const viewButtons = document.querySelectorAll('[data-view]');

/**
 * Plotly に渡す 3D 図のデータとレイアウト。
 * @typedef {object} PreviewFigure
 * @property {object[]} data 描画するトレース。
 * @property {object} layout 図全体のレイアウト。
 * @property {object} layout.scene 3D シーンの設定。
 * @property {object} [layout.scene.camera] 初期カメラの設定。
 */

const zUp = { x: 0, y: 0, z: 1 };
/** @type {Record<string, {eye: typeof zUp, up: typeof zUp}>} 軸方向と斜め方向のカメラ設定。 */
const views = {
  x: { eye: { x: 2, y: 0, z: 0 }, up: zUp },
  y: { eye: { x: 0, y: -2, z: 0 }, up: zUp },
  z: { eye: { x: 0, y: 0, z: 2 }, up: { x: 0, y: 1, z: 0 } },
  iso: { eye: { x: 1.25, y: 1.25, z: 1.25 }, up: zUp },
};

/** @type {'orthographic' | 'perspective'} ユーザーが選択した投影方式。 */
let projection = 'orthographic';
let stlData;
let stepData;
let exportName;

/**
 * 生成結果をダウンロード用に保持し、出力がある形式のボタンを有効にする。
 * @param {GenerationResult} [result] 省略すると保持している出力とファイル名を消去する。
 */
function setExportData(result) {
  stlData = result?.stlData;
  stepData = result?.stepData;
  exportName = result?.chars.join('').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  stlButton.disabled = !stlData?.byteLength;
  stepButton.disabled = !stepData?.byteLength;
}

/**
 * 保持している生成時のファイル名でダウンロードを開始し、一時 URL を後で解放する。
 * @param {Uint8Array | undefined} data 書き出すバイト列。空の場合は何もしない。
 * @param {'stl' | 'step'} extension ファイルの拡張子。
 * @param {string} type Blob に設定する MIME タイプ。
 */
function downloadExport(data, extension, type) {
  if (!data?.byteLength) return;

  const url = URL.createObjectURL(new Blob([data], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `glyph-xyz_${exportName}.${extension}`;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

stlButton.addEventListener('click', () => downloadExport(stlData, 'stl', 'application/sla'));
stepButton.addEventListener('click', () => downloadExport(stepData, 'step', 'application/step'));
setExportData();

/**
 * 現在の視点と投影方式を引き継いでプレビューを描画する。
 * @param {PreviewFigure} figure 描画する図。
 * @returns {Promise<HTMLElement>} 更新された Plotly の描画要素。
 */
function renderFigure({ data, layout }) {
  const scene = layout.scene;
  const camera = viewer.layout?.scene?.camera ?? scene.camera;
  return Plotly.react(viewer, data, {
    ...layout,
    scene: { ...scene, camera: { ...camera, projection: { type: projection } } },
  }, { responsive: true });
}

/**
 * 生成前に表示する、一辺 30 mm の立方体の図を作る。
 * @returns {PreviewFigure} 初期プレビューの図。
 */
function createPreviewFigure() {
  return {
    data: [{
      type: 'mesh3d',
      x: [0, 30, 30, 0, 0, 30, 30, 0],
      y: [0, 0, 30, 30, 0, 0, 30, 30],
      z: [0, 0, 0, 0, 30, 30, 30, 30],
      i: [0, 0, 4, 4, 0, 0, 1, 1, 2, 2, 3, 3],
      j: [2, 3, 5, 6, 1, 5, 2, 6, 3, 7, 0, 4],
      k: [1, 2, 6, 7, 5, 4, 6, 5, 7, 6, 4, 7],
      color: '#4684cf',
      flatshading: true,
      hoverinfo: 'skip',
    }],
    layout: {
      autosize: true,
      uirevision: 'constant',
      paper_bgcolor: '#eef2f7',
      margin: { l: 0, r: 0, t: 56, b: 0 },
      scene: {
        aspectmode: 'data',
        camera: { ...views.iso, projection: { type: projection } },
        xaxis: { title: 'X (mm)' },
        yaxis: { title: 'Y (mm)' },
        zaxis: { title: 'Z (mm)' },
      },
    },
  };
}

/**
 * 初期プレビューを描画し、表示できた場合にカメラ操作を有効にする。
 * @returns {Promise<boolean>} 初期描画の成否。
 */
async function initializeViewer() {
  try {
    await renderFigure(createPreviewFigure());
  } catch (error) {
    statusBox.textContent = 'プレビューの表示に失敗しました。';
    console.error(error);
    return false;
  }

  projectionButton.disabled = false;
  projectionButton.addEventListener('click', /** 平行投影と透視投影を切り替える。 */ async () => {
    const next = projection === 'orthographic' ? 'perspective' : 'orthographic';
    projectionButton.disabled = true;
    try {
      await Plotly.relayout('viewer', { 'scene.camera.projection.type': next });
      projection = next;
      projectionButton.textContent = next === 'orthographic' ? '平行投影' : '透視投影';
    } finally {
      projectionButton.disabled = false;
    }
  });

  for (const button of viewButtons) {
    button.disabled = false;
    button.addEventListener('click', /** 指定の視点に移動し、カメラの中心を原点に戻す。 */ () => {
      const { eye, up } = views[button.dataset.view];
      return Plotly.relayout('viewer', {
        'scene.camera.eye': eye,
        'scene.camera.up': up,
        'scene.camera.center': { x: 0, y: 0, z: 0 },
      });
    });
  }
  return true;
}

/**
 * 生成ボタンとフォント入力をまとめてロックまたは解除する。
 * @param {boolean} locked 操作を無効にする場合は true。
 */
function setGenerationLocked(locked) {
  generateButton.disabled = locked;
  fontInput.disabled = locked;
}

/**
 * 選択した TTF・OTF ファイル、または既定のフォントを読み込む。
 * @param {File} [file] 選択したフォント。省略時は同梱の既定フォントを使う。
 * @returns {Promise<FontSource>} Worker へ転送するフォントデータと種別。
 * @throws {Error} 選択ファイルの形式が未対応か、フォントを読み込めない場合。
 */
async function readFont(file) {
  if (file) {
    const extension = file.name.split('.').pop().toLowerCase();
    if (!/\.(ttf|otf)$/i.test(file.name)) {
      throw new Error('拡張子が .ttf または .otf のフォントを選択してください。');
    }
    return { fontBuffer: await file.arrayBuffer(), fontKind: extension };
  }

  try {
    const response = await fetch('./fonts/default.ttf');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return { fontBuffer: await response.arrayBuffer(), fontKind: 'default' };
  } catch (error) {
    throw new Error(
      'デフォルトフォント（fonts/default.ttf）が見つかりません。フォントファイルを選択するか、fonts/default.ttf を配置してください',
      { cause: error },
    );
  }
}

const viewerReady = initializeViewer();
let worker = null;

/**
 * CAD Worker を起動し、状態通知・生成結果・エラーを画面に反映する。
 */
function initializeWorker() {
  setGenerationLocked(true);
  statusBox.textContent = 'Pyodide を読み込み中...';

  /**
   * Worker を終了し、エラーを表示して起動を再試行できる状態に戻す。
   * @param {string} message 画面に表示するエラー内容。
   */
  function failWorker(message) {
    setExportData();
    worker?.terminate();
    worker = null;
    statusBox.textContent = message;
    setGenerationLocked(false);
  }

  try {
    worker = new Worker('./worker.js');
  } catch (error) {
    failWorker(`Worker の起動に失敗しました。 ${error.message}`);
    return;
  }

  const activeWorker = worker;
  activeWorker.addEventListener('error', /** 動作中の Worker の実行エラーを処理する。 */ (event) => {
    if (worker === activeWorker) failWorker(`Worker の実行に失敗しました。 ${event.message}`);
  });

  activeWorker.addEventListener('message', /**
   * 動作中の Worker からの通知を受け取り、表示と操作状態を更新する。
   * @param {MessageEvent<WorkerStatus | GenerationResult | GenerationError>} event Worker からの通知。
   * @returns {Promise<void>}
   */ async ({ data }) => {
    if (worker !== activeWorker) return;
    if (data.type === 'status') {
      if (data.status === 'error') {
        failWorker(data.message);
        return;
      }
      if (data.status === 'ready') {
        const ready = await viewerReady;
        if (worker !== activeWorker) return;
        statusBox.textContent = ready ? data.message : 'プレビューの表示に失敗しました。';
        setGenerationLocked(false);
      } else {
        statusBox.textContent = data.message;
      }
      return;
    }

    try {
      if (data.type === 'error') {
        setExportData();
        statusBox.textContent = data.message;
      } else if (data.type === 'result') {
        await renderFigure(JSON.parse(data.figureJson));
        if (worker !== activeWorker) return;
        const [x, y, z] = data.chars;
        previewDescription.textContent = `基準サイズ ${data.size} mm。X軸は「${x}」、Y軸は「${y}」、Z軸は「${z}」です。`;
        const hasMultipleParts = data.solidsCount > 1;
        partsWarning.textContent = hasMultipleParts
          ? `立体が ${data.solidsCount} 個のパーツに分断されています。太字のフォントや別の文字の組み合わせを試してください`
          : '';
        partsWarning.hidden = !hasMultipleParts;
        setExportData(data);
        statusBox.textContent = '立体を表示しました。';
      }
    } catch (error) {
      setExportData();
      statusBox.textContent = '立体の表示に失敗しました。';
      console.error(error);
    } finally {
      if (worker === activeWorker) setGenerationLocked(false);
    }
  });
}

generateButton.addEventListener('click', /**
 * 入力を検証し、フォントデータを転送して生成を依頼する。Worker がなければ起動を再試行する。
 * @returns {Promise<void>}
 */ async () => {
  if (generateButton.disabled || !sizeInput.reportValidity()) return;
  if (!worker) {
    initializeWorker();
    return;
  }

  const activeWorker = worker;
  const size = sizeInput.valueAsNumber;
  const glyphs = glyphInputs.map((input) => input.value);
  setExportData();
  setGenerationLocked(true);
  statusBox.textContent = 'フォントを読み込み中...';

  try {
    const { fontBuffer, fontKind } = await readFont(fontInput.files[0]);
    if (worker !== activeWorker) return;
    statusBox.textContent = 'CAD ジオメトリを計算中...';
    activeWorker.postMessage({ type: 'generate', payload: { size, glyphs, fontBuffer, fontKind } }, [fontBuffer]);
  } catch (error) {
    if (worker !== activeWorker) return;
    statusBox.textContent = error.message;
    setGenerationLocked(false);
  }
});

initializeWorker();
