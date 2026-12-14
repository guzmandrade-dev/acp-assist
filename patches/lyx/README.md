# Upstream LyX patches

These three patches fix LyX bugs that ACP Assist runs into in practice.
They are also being sent to the LyX developers list (`lyx-devel`) — this
directory is the in-repo record of exactly what was proposed, so the
workarounds in the root README's "Known issues and workarounds" section
can point here.

| Patch | Fixes | Symptom in ACP Assist |
|---|---|---|
| `0001-…file-insert…patch` | `file-insert` LFUN dispatched over the LyXServer pipe crashed LyX (`LATTEST(false)` in `Undo.cpp:307`, no undo group open) | pipe-driven rich insert impossible |
| `0002-…Wayland…patch` | `GuiClipboard` format cache could be stale on native Wayland, so `paste` missed an `application/x-lyx` selection offered by another client | paste replies OK but inserts nothing on Wayland |
| `0003-…Windows…patch` | zero-length overlapped `WriteFile` on fresh `.out` pipe connections returns FALSE + ERROR_IO_PENDING after the 2026-10-17 Windows updates, instantly resetting every reply channel (`src/Server.cpp`) | "No reply from LyX" on Windows (deaf pipe) |

Apply against a LyX source checkout with `git am patches/lyx/*.patch`
(or `patch -p1`). Each patch's commit message contains the live repro.

**License:** like LyX itself, these patches are under the GNU GPL v2 or
later (see the `COPYING` file in the LyX repo). Publishing them here and
on the mailing list is fine; keep that license notice attached if you
redistribute them.
