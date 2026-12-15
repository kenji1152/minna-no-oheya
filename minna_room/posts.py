"""固定の架空投稿を1件だけ返す読み取り処理（書き込みなし）。"""

_FIXTURE_ID = "four-room-fixture-01"

_FIXTURE_POST = {
    "id": _FIXTURE_ID,
    "body": "接続テスト用の架空の投稿です。緑のカメレオンが赤い傘を見つけました。",
    "createdAt": "2026-12-15T00:00:00Z",
    "testOnly": True,
}


def get_post(post_id):
    """IDが完全一致したときだけ投稿(4項目のdict)を返す。

    一致しない場合は例外にせず None を返す（見つからない扱い）。
    strip や小文字化などの正規化はしない。
    """
    if post_id == _FIXTURE_ID:
        return dict(_FIXTURE_POST)
    return None
