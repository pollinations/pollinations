import sys
import unittest
from fnmatch import fnmatchcase
from pathlib import Path

import yaml

sys.path.insert(0, str(Path(__file__).parent))
import deploy_posts


class McpRequestDeployTest(unittest.TestCase):
    def test_shared_mcp_request_triggers_the_deploy_application_workflow(self):
        root = Path(deploy_posts.get_repo_root())
        config = yaml.load(
            (root / ".github/workflows/deploy-applications.yml").read_text(),
            Loader=yaml.BaseLoader,
        )
        patterns = config["on"]["push"]["paths"]
        self.assertTrue(
            any(
                fnmatchcase("shared/mcp-request.ts", pattern)
                for pattern in patterns
            )
        )
        self.assertIn(
            "deploy-applications.yml:Deploy apps/mcp",
            deploy_posts.required_targets(["shared/mcp-request.ts"]),
        )


if __name__ == "__main__":
    unittest.main()
