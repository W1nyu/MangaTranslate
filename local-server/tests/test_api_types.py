import importlib.util
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "export_api_types.py"


class ApiTypesTests(unittest.TestCase):
    def test_generated_typescript_matches_the_pydantic_models(self):
        spec = importlib.util.spec_from_file_location("export_api_types", SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.assertEqual(
            module.OUTPUT.read_text(encoding="utf-8"),
            module.render(),
            "Run scripts/export_api_types.py after changing app/models.py.",
        )


if __name__ == "__main__":
    unittest.main()
