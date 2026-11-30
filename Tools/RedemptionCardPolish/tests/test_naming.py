"""Unit tests for card image naming normalization and URL construction."""

from __future__ import annotations

import unittest

from src.naming import (
    build_blob_image_url,
    catalog_img_file_slug,
    resolve_card_image_stem,
    sanitize_img_file,
)


class NamingTests(unittest.TestCase):
    """Tests filename slugification, sanitization, and Vercel Blob URL creation."""

    def test_catalog_img_file_slug_matches_upstream_rules(self) -> None:
        self.assertEqual(
            catalog_img_file_slug("A Child is Born", "Promo"),
            "A_Child_is_Born(Promo)",
        )
        self.assertEqual(
            catalog_img_file_slug("John, the Baptist: Hero / Prophet?", "P"),
            "John_the_Baptist_Hero_Prophet(P)",
        )
        self.assertEqual(catalog_img_file_slug("///", "X"), "card(X)")

    def test_sanitize_img_file_strips_slashes_and_extensions(self) -> None:
        self.assertEqual(sanitize_img_file("/cards/A_Child_is_Born_(Promo).jpg"), "cardsA_Child_is_Born_(Promo)")
        self.assertEqual(sanitize_img_file("001-Adam.JPEG"), "001-Adam")
        self.assertEqual(sanitize_img_file("001-Adam.png"), "001-Adam")
        self.assertEqual(sanitize_img_file(""), "")

    def test_resolve_card_image_stem_prefers_img_file_with_slug_fallback(self) -> None:
        self.assertEqual(
            resolve_card_image_stem({"imgFile": "A_Child_is_Born_(Promo)", "name": "Ignored", "set": "X"}),
            "A_Child_is_Born_(Promo)",
        )
        self.assertEqual(
            resolve_card_image_stem({"imgFile": "", "name": "Test, Card", "set": "GoC"}),
            "Test_Card(GoC)",
        )

    def test_build_blob_image_url_encodes_filename_cleanly(self) -> None:
        base = "https://qrpnuz0u6exnvyt8.public.blob.vercel-storage.com/card-images/"
        self.assertEqual(
            build_blob_image_url(base, "A_Child_is_Born_(Promo)"),
            "https://qrpnuz0u6exnvyt8.public.blob.vercel-storage.com/card-images/A_Child_is_Born_(Promo).jpg",
        )
        self.assertEqual(
            build_blob_image_url(base, "081-Authority-of-Christ-UR+"),
            "https://qrpnuz0u6exnvyt8.public.blob.vercel-storage.com/card-images/081-Authority-of-Christ-UR%2B.jpg",
        )


if __name__ == "__main__":
    unittest.main()
