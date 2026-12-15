"""固定JSONの架空投稿を1件だけ返す読み取り処理（書き込みなし）。"""

import json
from pathlib import Path

_FIXTURE_PATH = Path(__file__).parent / "data" / "fixture_post.json"


def _load_fixture():
    with _FIXTURE_PATH.open(encoding="utf-8") as f:
        return json.load(f)


def get_post(post_id):
    """IDが完全一致したときだけ投稿(4項目のdict)を返す。

    一致しない場合は例外にせず None を返す（見つからない扱い）。
    strip や小文字化などの正規化はしない。
    """
    post = _load_fixture()
    if post_id == post["id"]:
        return post
    return None
