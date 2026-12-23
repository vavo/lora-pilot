"""Second round of attacks on the changelog check: in-place edits, header-like lines, non-ASCII names."""
import shutil, subprocess, tempfile, unittest
from pathlib import Path
from apps.Portal.services import changelog

OLD = ("Unreleased (Nov 1st 2026)\n\n- Old A.\n- Old B.\n- Old C.\n\n"
       "v2.6 (October 9th 2026)\n\n- Release note.\n")

class R2(unittest.TestCase):
    def setUp(self):
        self.repo = Path(tempfile.mkdtemp()); self.addCleanup(shutil.rmtree, self.repo, True)
        for a in (["init","-q","-b","main"],["config","user.email","t@t"],["config","user.name","t"]): self.git(*a)
        (self.repo/"CHANGELOG").write_text(OLD); (self.repo/"changelog.d").mkdir()
        (self.repo/"changelog.d"/"README.md").write_text("# r\n"); self.commit()
        self.git("checkout","-q","-b","pr")
    def git(self,*a): return subprocess.run(["git",*a],cwd=self.repo,check=True,capture_output=True,text=True).stdout
    def commit(self): self.git("add","-A"); self.git("commit","-q","-m","x")
    def pr(self, text):
        (self.repo/"CHANGELOG").write_text(text); self.commit()
        return changelog.check("main","HEAD",self.repo)

    def test_rewrite_one_add_one_fails(self):
        self.assertTrue(self.pr(OLD.replace("- Old A.\n","- Old A, fixed.\n- Mine.\n")))
    def test_remove_three_add_two_new_fails(self):
        self.assertTrue(self.pr(OLD.replace("- Old A.\n- Old B.\n- Old C.\n","- Mine 1.\n- Mine 2.\n")))
    def test_entry_in_place_of_blank_line_fails(self):
        self.assertTrue(self.pr(OLD.replace("- Old C.\n\nv2.6","- Old C.\n- Mine.\nv2.6")))
    def test_entry_in_place_of_blank_after_header_fails(self):
        self.assertTrue(self.pr(OLD.replace("2026)\n\n- Old A.","2026)\n- Mine.\n- Old A.")))
    def test_non_ascii_fragment_name_passes(self):
        (self.repo/"changelog.d"/"café-fix.md").write_text("- Mine.\n"); self.commit()
        self.assertEqual(changelog.check("main","HEAD",self.repo), [])
    def test_header_like_line_does_not_open_a_section(self):
        self.assertTrue(self.pr(OLD.replace("- Old C.\n","- Old C.\nVersion 2 of the Gallery\n- Mine.\n")))

if __name__ == "__main__": unittest.main()
