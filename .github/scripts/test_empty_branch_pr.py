"""Regressions for empty managed-branch PR prevention; all I/O is mocked."""
import importlib.util
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

os.environ.setdefault("GH_TOKEN", "test-token")
os.environ.setdefault("GITHUB_REPOSITORY", "owner/repo")

spec = importlib.util.spec_from_file_location(
    "noop_branch_controller", Path(__file__).with_name("branch_pr_automation.py")
)
m = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = m
spec.loader.exec_module(m)

BASE = "a" * 40
HEAD = "b" * 40
BASE_TREE = "c" * 40
HEAD_TREE = "d" * 40
SAME_TREE = (BASE_TREE, BASE_TREE)
CHANGE = {"files": [{"filename": "src/example.py", "status": "modified"}]}


class NoopPrTests(unittest.TestCase):
    def run_controller(self, trees=(BASE_TREE, HEAD_TREE), diff=CHANGE, current_head=HEAD, current_base=BASE):
        with (
            patch.object(m, "branch_signal_candidate", return_value=("fix/example", HEAD)),
            patch.object(m, "list_open_prs", return_value=[]),
            patch.object(m, "ref_commit", side_effect=[(BASE, trees[0]), (HEAD, trees[1]),
                                                       (current_head, trees[1]), (current_base, trees[0])]),
            patch.object(m, "get", return_value=diff) as get,
            patch.object(m, "pr_metadata", return_value=("title", "body")),
            patch.object(m, "post", return_value={"number": 7}) as post,
            patch.object(m, "add_label"),
        ):
            m.create_or_reuse_pr()
        return get, post

    def test_diverged_branch_with_identical_tree_never_opens_a_pr(self):
        get, post = self.run_controller(trees=SAME_TREE, diff={"ahead_by": 18, "behind_by": 2, "files": []})
        get.assert_not_called()
        post.assert_not_called()

    def test_behind_only_or_missing_comparison_is_not_positive_evidence(self):
        for diff in ({"files": []}, {"ahead_by": 18}, None):
            with self.subTest(diff=diff):
                _, post = self.run_controller(diff=diff)
                post.assert_not_called()

    def test_nonempty_immutable_diff_opens_one_pr(self):
        get, post = self.run_controller()
        self.assertTrue(get.call_args.args[0].endswith(f"/compare/{BASE}...{HEAD}"))
        post.assert_called_once()

    def test_head_or_base_moving_after_comparison_blocks_creation(self):
        for kwargs in ({"current_head": "1" * 40}, {"current_base": "2" * 40}):
            with self.subTest(**kwargs):
                _, post = self.run_controller(**kwargs)
                post.assert_not_called()

    def test_incomplete_commit_identity_fails_closed(self):
        with patch.object(m, "get", return_value={"sha": BASE, "commit": {}}):
            self.assertIsNone(m.ref_commit("main"))


if __name__ == "__main__":
    unittest.main()
