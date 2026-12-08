"""Pyodide 上で CAD とプレビューに必要な依存関係を管理する。"""

import micropip


async def install_build123d():
    """Wasm 対応の CAD パッケージと SQLite をインストールする。

    OCP.wasm と PyPI を取得元に設定し、lib3mf をビルド済みパッケージの
    py-lib3mf として参照できるようにしてから build123d を導入する。
    """
    micropip.set_index_urls([
        "https://yeicor.github.io/OCP.wasm",
        "https://pypi.org/simple",
    ])

    await micropip.install("lib3mf==2.4.1")
    micropip.add_mock_package(
        "py-lib3mf", "2.4.1", modules={"py_lib3mf": "from lib3mf import *"}
    )
    await micropip.install(["build123d==0.11.0", "sqlite3"])


async def install_plotly():
    """3D プレビューに使う Plotly をインストールする。"""
    await micropip.install("plotly==5.24.1")
