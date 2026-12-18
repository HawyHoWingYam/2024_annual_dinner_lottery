"""Fault injection for local rehearsal publication, using only temporary artifacts."""
from pathlib import Path, PureWindowsPath
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

if __package__:
    from . import rehearsal_films as films, rehearsal_preview as preview, rehearsal_room as room
else:
    import rehearsal_films as films
    import rehearsal_preview as preview
    import rehearsal_room as room


class RehearsalHelpers(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.html = self.root / "room.html"
        self.archive = self.root / "onigiri-preview-test.zip"

    def test_remote_roots_rejected_before_reading(self):
        with self.assertRaisesRegex(ValueError, "磁碟"):
            room.check_local_path(PureWindowsPath("//server/share/artifacts"))
        root = PureWindowsPath("Z:/artifacts")
        with patch.object(room, "_drive_type", return_value=4) as drive:
            for operation in (
                lambda: room.check_local_path(root),
                lambda: preview.build(root, "run-whole1", self.archive.name),
                lambda: films.stage(root, "handoff-run-1", "automatic-1"),
                lambda: preview.source(root, "page.html"),
                lambda: films.load(root, "summary.json", 512),
            ):
                with self.assertRaisesRegex(ValueError, "磁碟"):
                    operation()
            drive.assert_called_with("Z:\\")

    def test_ancestor_links(self):
        for kind in ("is_symlink", "is_junction"):
            with patch.object(type(self.root), kind, lambda p: p == self.root, create=True):
                with self.assertRaisesRegex(ValueError, "連結"):
                    room.check_local_path(self.root / "child")

    def test_html_publish_and_no_clobber(self):
        room._atomic_write_new(self.html, b"first")
        with self.assertRaises(FileExistsError):
            room._atomic_write_new(self.html, b"second")
        self.assertEqual(self.html.read_bytes(), b"first")
        self.assertEqual(list(self.root.iterdir()), [self.html])

    def test_html_failed_sync_cleans_temp(self):
        with patch.object(room.os, "fsync", side_effect=OSError("disk full")):
            with self.assertRaisesRegex(OSError, "disk full"):
                room._atomic_write_new(self.html, b"page")
        self.assertEqual(list(self.root.iterdir()), [])

    def test_html_partial_write_cleans_temp(self):
        create = tempfile.NamedTemporaryFile

        def failing_file(**kwargs):
            tmp = create(**kwargs)
            write = tmp.write

            def partial(data):
                write(data[:1])
                raise OSError("short write")

            tmp.write = partial
            return tmp

        with patch.object(tempfile, "NamedTemporaryFile", side_effect=failing_file):
            with self.assertRaisesRegex(OSError, "short write"):
                room._atomic_write_new(self.html, b"page")
        self.assertEqual(list(self.root.iterdir()), [])

    def test_fallback_preserves_competing_writer(self):
        def race(staged, target):
            target.write_bytes(b"winner")
            raise OSError("links unsupported")

        with patch.object(room.os, "link", side_effect=race):
            with self.assertRaises(FileExistsError):
                room._atomic_write_new(self.html, b"other")
        self.assertEqual(self.html.read_bytes(), b"winner")
        self.assertEqual(list(self.root.iterdir()), [self.html])

    def build(self):
        names = (preview.SPEECH, preview.WHOLE, room.MATCH, room.REPORT)
        html = "".join(f'<a href="{name}">試演</a>' for name in names)
        with (patch.object(room, "render", return_value=(html, 23)),
              patch.object(preview, "source", return_value=b"player"),
              patch.object(preview, "take_files", return_value={})):
            return preview.build(self.root, "run-whole1", self.archive.name)

    def test_zip_fallback_and_existing_archive(self):
        with patch.object(room.os, "link", side_effect=OSError("unsupported")):
            self.build()
        with ZipFile(self.archive) as bundle:
            self.assertIn(room.EXTRA_NAME, bundle.read("SHA256SUMS.txt").decode("utf-8"))
        original = self.archive.read_bytes()
        with self.assertRaises(FileExistsError):
            self.build()
        self.assertEqual(self.archive.read_bytes(), original)
        self.assertEqual(list(self.root.iterdir()), [self.archive])

    def test_zip_verification_and_publication_failures(self):
        with patch.object(ZipFile, "read", return_value=b"bad sums"):
            with self.assertRaisesRegex(ValueError, "驗證失敗"):
                self.build()
        self.assertEqual(list(self.root.iterdir()), [])
        with (patch.object(room.os, "link", side_effect=OSError("unsupported")),
              patch.object(room.os, "replace", side_effect=OSError("publication failed"))):
            with self.assertRaisesRegex(OSError, "publication failed"):
                self.build()
        self.assertEqual(list(self.root.iterdir()), [])

    def test_zip_race(self):
        def race(staged, target):
            target.write_bytes(b"winner")
            raise FileExistsError(target)

        with patch.object(room.os, "link", side_effect=race):
            with self.assertRaises(FileExistsError):
                self.build()
        self.assertEqual(self.archive.read_bytes(), b"winner")
        self.assertEqual(list(self.root.iterdir()), [self.archive])

    def test_malformed_opening_proof(self):
        with patch.object(preview.subprocess, "run") as run:
            run.return_value.returncode = 0
            for raw in (b"{", b"{}", b"null"):
                run.return_value.stdout = raw
                with self.assertRaisesRegex(ValueError, "格式"):
                    preview.checked_opening(self.root, "opening-lab-01")

    def test_films_preserve_existing_destination(self):
        destination = self.root / room.FILM_DIR
        destination.mkdir()
        with self.assertRaises(FileExistsError):
            films.stage(self.root, "handoff-run-1", "automatic-1")
        self.assertEqual(list(self.root.iterdir()), [destination])


if __name__ == "__main__":
    unittest.main()
