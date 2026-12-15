import unittest

from minna_room import get_post


class GetPostTest(unittest.TestCase):
    def test_correct_id_returns_four_fields(self):
        self.assertEqual(
            get_post("four-room-fixture-01"),
            {
                "id": "four-room-fixture-01",
                "body": "接続テスト用の架空の投稿です。緑のカメレオンが赤い傘を見つけました。",
                "createdAt": "2026-12-15T00:00:00Z",
                "testOnly": True,
            },
        )

    def test_other_id_is_not_found(self):
        self.assertIsNone(get_post("some-other-id"))

    def test_empty_id_is_not_found(self):
        self.assertIsNone(get_post(""))

    def test_correct_id_with_trailing_space_is_not_found(self):
        self.assertIsNone(get_post("four-room-fixture-01 "))


if __name__ == "__main__":
    unittest.main()
