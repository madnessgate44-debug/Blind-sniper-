"""Tests for the shared secret redaction helper."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

from blind_sniper_redact import REDACTED, redact, redact_text


class RedactionTests(unittest.TestCase):
    def test_github_tokens_are_redacted(self):
        text = "push with ghp_" + "a" * 30 + " and gho_" + "b" * 30
        self.assertNotIn("ghp_", redact_text(text))
        self.assertIn(REDACTED, redact_text(text))

    def test_gemini_and_openai_keys_are_redacted(self):
        self.assertNotIn("AIza", redact_text("key AIza" + "c" * 35))
        self.assertNotIn("AQ.", redact_text("key AQ." + "d" * 50))
        self.assertNotIn("sk-", redact_text("key sk-" + "e" * 30))

    def test_private_key_block_is_redacted(self):
        pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----"
        self.assertNotIn("MIIabc", redact_text(pem))

    def test_explicit_secret_value_is_removed_even_if_unpatterned(self):
        secret = "s3cr3t-valu3-that-matches-nothing"
        self.assertNotIn(secret, redact_text(f"token={secret}", secrets=[secret]))

    def test_redact_recurses_through_structures(self):
        result = redact({"a": ["ghp_" + "f" * 30], "b": {"c": "sk-" + "g" * 30}})
        self.assertEqual(result["a"], [REDACTED])
        self.assertEqual(result["b"]["c"], REDACTED)

    def test_short_secrets_are_not_used_as_needles(self):
        # A one-character "secret" must not shred unrelated text.
        self.assertEqual(redact_text("hello world", secrets=["e"]), "hello world")

    def test_bearer_tokens_are_redacted(self):
        # Authorization header
        text = "Authorization: Bearer " + "a" * 12 + " and bare bearer " + "b" * 15
        self.assertNotIn("a" * 12, redact_text(text))
        self.assertNotIn("b" * 15, redact_text(text))
        self.assertIn(REDACTED, redact_text(text))
        # Case insensitive
        text_case_insensitive = "authorization: bearer " + "c" * 12
        self.assertNotIn("c" * 12, redact_text(text_case_insensitive))
        self.assertIn(REDACTED, redact_text(text_case_insensitive))
        # Negative case
        self.assertEqual(redact_text("bearer of bad news"), "bearer of bad news")

    def test_slack_tokens_are_redacted(self):
        text = "Slack token xoxb-123456789012-abcdefABCDEF and xoxp-" + "d" * 20
        self.assertNotIn("123456789012-abcdefABCDEF", redact_text(text))
        self.assertNotIn("d" * 20, redact_text(text))
        self.assertIn(REDACTED, redact_text(text))
        # Negative case
        self.assertEqual(redact_text("xox-short"), "xox-short")

    def test_aws_access_key_ids_are_redacted(self):
        text = "AWS key AKIA" + "A" * 16 + " and ASIA" + "B" * 16
        self.assertNotIn("A" * 16, redact_text(text))
        self.assertNotIn("B" * 16, redact_text(text))
        self.assertIn(REDACTED, redact_text(text))
        # Negative case
        self.assertEqual(redact_text("ASIA is a continent"), "ASIA is a continent")

    def test_jwts_are_redacted(self):
        jwt_token = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
        self.assertNotIn("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", redact_text(jwt_token))
        self.assertIn(REDACTED, redact_text(jwt_token))
        # Another example
        jwt_token_2 = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.signature_part_with_dashes-and_underscores_"
        self.assertNotIn("signature_part_with_dashes-and_underscores_", redact_text(jwt_token_2))
        self.assertIn(REDACTED, redact_text(jwt_token_2))
        # Negative cases
        self.assertEqual(redact_text("not.a.jwt"), "not.a.jwt")
        self.assertEqual(redact_text("eyJ.eyJ."), "eyJ.eyJ.") # Too short segments


if __name__ == "__main__":
    unittest.main()
