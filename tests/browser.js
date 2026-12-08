const results = document.querySelector('#results');
const heading = document.querySelector('#result-heading');
const detail = document.querySelector('#result-detail');
const rerun = document.querySelector('#rerun');
const frame = document.querySelector('iframe');

const stages = [
  '初期化と初期プレビュー',
  '投影と視点の切り替え',
  'サイズの入力検証',
  '既定の G・E・B の CAD 生成',
  'STL・STEP の出力',
  '未収録文字のエラー処理',
];
let stageIndex = -1;

function showResult(state, title, message) {
  results.dataset.state = state;
  heading.textContent = title;
  detail.textContent = message;
  rerun.hidden = state === 'running';
}

function startStage() {
  stageIndex++;
  showResult('running', `テスト実行中（${stageIndex + 1} / ${stages.length}）`, stages[stageIndex]);
}

rerun.addEventListener('click', () => location.reload());

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitFor(predicate, description, timeout = 180_000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`タイムアウト: ${description}`);
}

async function run() {
  startStage();
  await waitFor(() => frame.contentDocument?.querySelector('#generate-btn'), 'アプリの読み込み');
  const app = frame.contentDocument;
  const view = frame.contentWindow;
  const get = (selector) => app.querySelector(selector);
  const status = () => get('#status').textContent;
  const generate = get('#generate-btn');
  const font = get('#font');
  const stl = get('#download-stl');
  const step = get('#download-step');
  const viewer = get('#viewer');
  const projection = get('#projection');

  await waitFor(() => !generate.disabled, '初期化');
  check(/準備完了/.test(status()), status());
  check(stl.disabled && step.disabled, '初期状態でエクスポートが有効です');
  check(viewer.data[0].type === 'mesh3d' && Math.max(...viewer.data[0].x) === 30, '初期プレビューが異なります');
  check(viewer.layout.scene.camera.projection.type === 'orthographic', '初期投影が異なります');

  startStage();
  projection.click();
  await waitFor(() => !projection.disabled, '投影の切り替え', 5000);
  check(viewer.layout.scene.camera.projection.type === 'perspective', '透視投影に切り替わりません');
  get('[data-view="x"]').click();
  const isXView = () => {
    const { x, y, z } = viewer.layout.scene.camera.eye;
    return x === 2 && y === 0 && z === 0;
  };
  await waitFor(isXView, '+X 視点への切り替え', 5000);

  startStage();
  const size = get('#size');
  size.value = '4';
  generate.click();
  check(!generate.disabled && /準備完了/.test(status()), '範囲外のサイズで処理が始まりました');
  size.value = '30';

  startStage();
  generate.click();
  check(generate.disabled && font.disabled, '生成中に操作がロックされません');
  await waitFor(() => !generate.disabled, '既定の文字の生成');
  check(status() === '立体を表示しました。', status());
  check(!stl.disabled && !step.disabled && !font.disabled, '生成後に操作が有効になりません');
  check(isXView() && viewer.layout.scene.camera.projection.type === 'perspective', '生成後に視点または投影が変わりました');
  const mesh = viewer.data[0];
  check(mesh.type === 'mesh3d' && mesh.x.length > 8 && mesh.i.length > 12, '生成されたメッシュが表示されていません');
  check(get('#preview-description').textContent.includes('「G」'), 'プレビューの説明が更新されません');

  startStage();
  const downloads = [];
  const anchor = view.HTMLAnchorElement.prototype;
  const originalClick = anchor.click;
  anchor.click = function () {
    downloads.push({ name: this.download, response: fetch(this.href) });
  };
  try {
    get('#glyph-x').value = 'A';
    stl.click();
    step.click();
    check(downloads.length === 2, '2 種類のエクスポートが取得できません');
    check(downloads[0].name === 'glyph-xyz_GEB.stl', 'STL のファイル名が異なります');
    check(downloads[1].name === 'glyph-xyz_GEB.step', 'STEP のファイル名が異なります');
    const [stlFile, stepFile] = await Promise.all(downloads.map(({ response }) => response));
    const stlBytes = await stlFile.arrayBuffer();
    check(stlBytes.byteLength >= 84, 'STL のヘッダーがありません');
    const triangles = new DataView(stlBytes).getUint32(80, true);
    check(triangles > 0 && stlBytes.byteLength === 84 + triangles * 50, 'バイナリ STL の三角形データが不正です');
    const stepText = (await stepFile.text()).trim();
    check(stepText.startsWith('ISO-10303-21;') && stepText.includes('MANIFOLD_SOLID_BREP')
      && stepText.endsWith('END-ISO-10303-21;'), 'STEP のソリッドデータが不正です');
  } finally {
    anchor.click = originalClick;
  }

  startStage();
  get('#glyph-x').value = String.fromCodePoint(0x10ffff);
  generate.click();
  check(stl.disabled && step.disabled, '再生成中に前回のエクスポートが有効です');
  await waitFor(() => !generate.disabled, '未収録文字のエラー');
  check(/含まれていません/.test(status()), status());
  check(stl.disabled && step.disabled && !font.disabled, 'エラー後の操作状態が不正です');
}

run().then(() => {
  showResult('passed', 'すべてのテストが成功しました', `${stages.length} / ${stages.length} 項目が完了しました。`);
}).catch((error) => {
  const status = frame.contentDocument?.querySelector('#status')?.textContent;
  const lines = [
    `失敗した項目（${stageIndex + 1} / ${stages.length}）: ${stages[stageIndex]}`,
    `原因: ${error.message}`,
  ];
  if (status && status !== error.message) lines.push(`アプリの状態: ${status}`);
  showResult('failed', 'テストが失敗しました', lines.join('\n'));
});
