# Changelog fragments

Each PR adds one file here. Do not edit `CHANGELOG` in a PR.

- Name the file after your branch, with `-` for `/`: `fix/gallery-like` becomes `changelog.d/fix-gallery-like.md`.
- Write each entry as a line that starts with `- `. Indent continuation lines.
- Describe changes that users can see.
- The release step folds the files into `CHANGELOG` and deletes them:
  `python3 apps/Portal/services/changelog.py release "v2.7 (December 30th 2026)"`
- Preview the result with `python3 apps/Portal/services/changelog.py preview`.
