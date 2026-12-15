"""Copy the shared Signoff files Plumb uses into this repo, unchanged except for a header.

    python tools/sync_vendor.py           # re-copy
    python tools/sync_vendor.py --check   # exit 1 if any copy differs from ee_design_review

- assets/suite.css            Signoff EE's stylesheet (look and feel)
- assets/vendor/model.js      Signoff engine model (GitHubStore needs it)
- assets/vendor/github.js     Signoff engine GitHub storage: GitHubStore.sync for benches in plumb_data
- assets/vendor/localstore.js Signoff engine IndexedDB store (reading Signoff EE's boards in this browser)
- assets/vendor/auth.js       Sign in with GitHub (the same sign-in as every Signoff tool)
- assets/vendor/fab-*.js      Fabcheck's helpers, Gerber parser, layer sorting, netlist and pick-and-place parsers
                              (pcb_dfm), so the Panel tab draws a bench's board from its stored fab package
"""
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT.parent / "ee_design_review"
FAB = ROOT.parent / "pcb_dfm"
FILES = [
    ("assets/styles.css", "assets/suite.css"),
    ("assets/model.js", "assets/vendor/model.js"),
    ("assets/github.js", "assets/vendor/github.js"),
    ("assets/localstore.js", "assets/vendor/localstore.js"),
    ("assets/auth.js", "assets/vendor/auth.js"),
]
FAB_FILES = [("assets/" + n, "assets/vendor/fab-" + n) for n in ("util.js", "gerber.js", "classify.js", "ipc356.js", "assembly.js")]


def header(src):
    return (f"/* Vendored from ee_design_review/{src} (Signoff EE) by tools/sync_vendor.py.\n"
            "   Do not edit here: change it there and re-run the script. */\n")


def fab_header(src):
    return (f"/* Vendored from pcb_dfm/{src} (Fabcheck) by tools/sync_vendor.py.\n"
            "   Do not edit here: change it there and re-run the script. */\n"
            "window.Fab = window.Fab || {};\n")


def main():
    check = "--check" in sys.argv
    stale = []
    jobs = [(header(s) + (SRC / s).read_text(encoding="utf-8"), d) for s, d in FILES]
    jobs += [(fab_header(s) + (FAB / s).read_text(encoding="utf-8").replace("\r\n", "\n"), d) for s, d in FAB_FILES]
    for want, dst in jobs:
        src = dst
        path = ROOT / dst
        have = path.read_text(encoding="utf-8") if path.exists() else None
        if have == want:
            continue
        if check:
            stale.append(dst)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(want, encoding="utf-8", newline="\n")
            print(f"copied {src} -> {dst}")
    if check:
        if stale:
            print("stale vendored files: " + ", ".join(stale) + " (run python tools/sync_vendor.py)")
            sys.exit(1)
        print("vendored files are current")


if __name__ == "__main__":
    main()
