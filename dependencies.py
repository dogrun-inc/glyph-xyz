import micropip


async def install_build123d():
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
    await micropip.install("plotly==5.24.1")
