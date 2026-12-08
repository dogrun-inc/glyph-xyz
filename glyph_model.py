"""文字の輪郭から CAD 立体を生成し、プレビューと出力ファイルを作る。"""

import json
from io import StringIO

import plotly.graph_objects as go
from build123d import Align, Plane, Sketch, Text, extrude, import_svg, scale
from build123d import export_step, export_stl
from fontTools.pens.areaPen import AreaPen
from fontTools.pens.cu2quPen import Cu2QuPen
from fontTools.pens.reverseContourPen import ReverseContourPen
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.svgLib.path import parse_path
from fontTools.ttLib import TTFont
from glyph_outlines import simplifyGlyphOutline

async def repair_glyphs(chars, font_path, size):
    """重複を除去したグリフ輪郭からスケッチを作る。

    固定 TrueType フォントでは修復した輪郭を一時フォントに保存する。
    その他のフォントでは修復した SVG パスを直接読み込む。

    Args:
        chars (Sequence[str]): スケッチを作る文字。各要素は 1 文字。
        font_path (str): 入力フォントのファイルパス。
        size (float): 一時フォントからテキストを作成する際のサイズ（mm）。

    Returns:
        list[Sketch]: 入力と同じ順序のスケッチ。

    Raises:
        ValueError: 指定した文字がフォントに含まれていない場合。
    """
    with TTFont(font_path) as font:
        cmap = font.getBestCmap() or {}
        glyphs = font.getGlyphSet()
        paths = {}
        original_areas = {}
        for char in dict.fromkeys(chars):
            glyph_name = cmap.get(ord(char))
            if glyph_name is None:
                raise ValueError(f"フォントに文字「{char}」が含まれていません。")
            pen = SVGPathPen(glyphs)
            glyphs[glyph_name].draw(pen)
            outline = pen.getCommands()
            area = AreaPen()
            parse_path(outline, area)
            original_areas[char] = area.value
            paths[char] = await simplifyGlyphOutline(outline)

        if "glyf" in font and "fvar" not in font:
            for char, path in paths.items():
                pen = TTGlyphPen(None)
                area = AreaPen()
                parse_path(path, area)
                target = ReverseContourPen(pen) if area.value * original_areas[char] < 0 else pen
                parse_path(path, Cu2QuPen(target, max_err=1.0))
                glyph_name = cmap[ord(char)]
                glyph = pen.glyph()
                glyph.recalcBounds(font["glyf"])
                font["glyf"][glyph_name] = glyph
                width, _ = font["hmtx"][glyph_name]
                font["hmtx"][glyph_name] = width, glyph.xMin
            repaired_path = "/fonts/repaired.ttf"
            font.save(repaired_path)
            return [text_sketch(char, size, repaired_path) for char in chars]

    return [Sketch(import_svg(
        StringIO(f'<svg xmlns="http://www.w3.org/2000/svg"><path d="{paths[char]}"/></svg>'),
        flip_y=False, align=None,
    )) for char in chars]

def text_sketch(char, size, font_path):
    """指定したフォントで中央揃えの文字スケッチを作る。

    Args:
        char (str): スケッチを作る 1 文字。
        size (float): フォントサイズ（mm）。
        font_path (str): 使用するフォントのファイルパス。

    Returns:
        Text: build123d の文字スケッチ。
    """
    return Text(char, font_size=size, font_path=font_path, align=(Align.CENTER, Align.CENTER))

def glyph_prism(char, size, txt, plane):
    """文字の輪郭を正規化し、指定平面の両側に押し出す。

    Args:
        char (str): エラーメッセージに表示する文字。
        size (float): 正規化後の輪郭の幅と高さ（mm）。
        txt (Sketch): 押し出す文字のスケッチ。
        plane (Plane): 正規化したスケッチを配置する平面。

    Returns:
        Part: 指定平面から両側にそれぞれ基準サイズの 0.6 倍押し出した形状。

    Raises:
        ValueError: 輪郭や押し出し結果が無効、または輪郭に幅か高さがない場合。
    """
    if not txt.faces() or not txt.is_valid:
        raise ValueError(f"文字「{char}」の有効な輪郭を生成できませんでした。")
    bbox = txt.bounding_box()
    if bbox.size.X <= 0 or bbox.size.Y <= 0:
        raise ValueError(f"文字「{char}」の輪郭に幅または高さがありません。")
    centered = txt.translate(-bbox.center())
    normalized = scale(
        centered, by=(size / bbox.size.X, size / bbox.size.Y, 1.0), about=(0, 0, 0)
    )
    if not normalized.is_valid:
        raise ValueError(f"文字「{char}」の輪郭を正規化できませんでした。")
    prism = extrude(plane * normalized, amount=size * 0.6, both=True)
    if not prism.solids() or not prism.is_valid:
        raise ValueError(f"文字「{char}」を押し出して有効な立体を生成できませんでした。")
    return prism

async def generate_figure(size, x_char, y_char, z_char, font_path, stl_path, step_path):
    """三方向の文字形状の共通部分を求め、STL と STEP に書き出す。

    Args:
        size (float): 各文字の輪郭を正規化する基準サイズ（mm）。
        x_char (str): X 軸方向から見える文字。
        y_char (str): Y 軸方向から見える文字。
        z_char (str): Z 軸方向から見える文字。
        font_path (str): 使用するフォントのファイルパス。
        stl_path (str): STL の出力先。
        step_path (str): STEP の出力先。

    Returns:
        str: プレビュー図の JSON 文字列を `figureJson`、ソリッド数を
        `solidsCount` に格納した JSON。共通部分が空の場合は
        `error` にメッセージを格納した JSON。

    Raises:
        ValueError: 文字がフォントにないか、有効な押し出し形状を作れない場合。
        RuntimeError: STL または STEP の書き出しに失敗した場合。
    """
    chars = (x_char, y_char, z_char)
    with TTFont(font_path) as font:
        cmap = font.getBestCmap() or {}
        for char in dict.fromkeys(chars):
            if cmap.get(ord(char)) is None:
                raise ValueError(f"フォントに文字「{char}」が含まれていません。")
    sketches = [text_sketch(char, size, font_path) for char in chars]
    if any(not sketch.is_valid for sketch in sketches if sketch.faces()):
        # Other glyphs in the same font can have overlapping faces that each pass is_valid.
        sketches = await repair_glyphs(chars, font_path, size)
    prism_x, prism_y, prism_z = [
        glyph_prism(char, size, sketch, plane)
        for char, sketch, plane in zip(chars, sketches, (Plane.YZ, Plane.XZ, Plane.XY))
    ]
    xy = prism_x & prism_y
    result = xy & prism_z if xy and xy.solids() else None
    solids_count = len(result.solids()) if result else 0
    if solids_count == 0:
        return json.dumps({"error": "共通部分が存在しないため立体を生成できませんでした"})

    verts, triangles = result.tessellate(tolerance=0.1)
    x, y, z = zip(*(tuple(vertex) for vertex in verts))
    i, j, k = zip(*triangles)
    fig = go.Figure(go.Mesh3d(
        x=x, y=y, z=z, i=i, j=j, k=k,
        color="#4684cf", flatshading=True, hoverinfo="skip",
        lighting=dict(ambient=0.6, diffuse=0.8, specular=0.15, roughness=0.8, fresnel=0.05),
    ))
    fig.update_layout(
        scene=dict(
            aspectmode="data",
            camera=dict(projection=dict(type="orthographic")),
            xaxis_title="X (mm)",
            yaxis_title="Y (mm)",
            zaxis_title="Z (mm)",
        ),
        uirevision="constant",
        margin=dict(l=0, r=0, t=0, b=0),
        paper_bgcolor="#eef2f7",
        template=None,
    )
    for format_name, export, path in (
        ("STL", export_stl, stl_path),
        ("STEP", export_step, step_path),
    ):
        try:
            if not export(result, path):
                raise RuntimeError("ファイルを書き込めませんでした。")
        except Exception as error:
            raise RuntimeError(f"{format_name} の書き出しに失敗しました: {error}") from error
    return json.dumps({"figureJson": fig.to_json(), "solidsCount": solids_count})
