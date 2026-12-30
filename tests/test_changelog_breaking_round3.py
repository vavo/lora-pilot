"""Third round: duplicates, reordering, fake version headers inside Unreleased."""
import shutil, subprocess, tempfile, unittest
from pathlib import Path
from apps.Portal.services import changelog

OLD = ("Unreleased (Nov 1st 2026)\n\n- Datasets: rename a dataset in place.\n- Old B.\n\n"
       "v2.6 (October 9th 2026)\n\n- Release note from v2.6.\n")

class R3(unittest.TestCase):
    def setUp(self):
        self.repo = Path(tempfile.mkdtemp()); self.addCleanup(shutil.rmtree, self.repo, True)
        for a in (["init","-q","-b","main"],["config","user.email","t@t"],["config","user.name","t"]): self.git(*a)
        (self.repo/"CHANGELOG").write_text(OLD); (self.repo/"changelog.d").mkdir(); self.commit()
        self.git("checkout","-q","-b","pr")
    def git(self,*a): return subprocess.run(["git",*a],cwd=self.repo,check=True,capture_output=True,text=True).stdout
    def commit(self): self.git("add","-A"); self.git("commit","-q","-m","x")
    def pr(self, text):
        (self.repo/"CHANGELOG").write_text(text); self.commit()
        return changelog.check("main","HEAD",self.repo)

    # held cases
    def test_reorder_passes(self):
        self.assertEqual(self.pr(OLD.replace("- Datasets: rename a dataset in place.\n- Old B.\n","- Old B.\n- Datasets: rename a dataset in place.\n")), [])
    def test_move_release_entry_into_unreleased_fails(self):
        self.assertTrue(self.pr(OLD.replace("- Old B.\n","- Old B.\n- Release note from v2.6.\n")))
    def test_typo_fix_passes(self):
        self.assertEqual(self.pr(OLD.replace("rename a dataset","rename the dataset")), [])
    # attacks
    def test_duplicate_entry_fails(self):
        # The merge-up duplicate that b279c51 had to clean up by hand.
        self.assertTrue(self.pr(OLD.replace("- Old B.\n","- Old B.\n- Old B.\n")))
    def test_bare_version_header_inside_unreleased_fails(self):
        self.assertTrue(self.pr(OLD.replace("- Old B.\n","- Old B.\n\nv9\n\n- Mine.\n")))

if __name__ == "__main__": unittest.main()
