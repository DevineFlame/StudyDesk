# StudyDesk

A local-first PDF study app built for iPad + Apple Pencil. Everything is stored on your device (IndexedDB); nothing is uploaded.

## Using it
- **Pencil draws** on the PDF automatically. A finger scrolls, pinch-zooms and selects text.
- **Toolbar** (drag the ⠿ handle to move it): Pen, Highlighter, Eraser (temporary), Undo, Clip.
  - *Highlighter*: swipe the Pencil along text to highlight it.
  - *Erase*: scribble over ink, or tap ⌫.
- **Select text** with a finger → floating bar: highlight colours, → Workspace, Image.
- **Clip**: tap ✂ Clip, drag a box, confirm. Clips are trimmed and auto-placed without overlapping.
- **Workspaces**: free-form board of excerpts, clips, text and handwriting. Pinch to zoom, drag to pan, ⤢ for full page, ⋯ → Tidy up / Export as PDF / Backup. Open one without a PDF from the home screen.
- **Export annotated PDF**: reader ⋯ menu.
- **Backup everything / Restore**: home screen (reminds you weekly). Restore after re-importing the same PDFs (matched by file name).

## Run locally
    npm install
    npm run dev -- --host      # open the Network URL on the iPad
    npm run build              # static site in dist/

## Host it (works offline after first load, "Add to Home Screen")
See DEPLOY.md.

## Limits
- Safari may clear site data for web apps that are not opened for ~7 days: back up regularly.
- Web pages cannot receive Apple Pencil double-tap/squeeze.
