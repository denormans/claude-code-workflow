# Visual Design in Workflow Docs

A change summary or architecture doc for visual work has a **Visual Design** section showing the
proposed design. Work is visual when it adds or changes something a person sees: a page, a
component, a terminal screen, an email, a video frame. Other work leaves the section out.

## What to show

- One wireframe of each new or changed view, drawn as it will look after the change.
- One for each state that looks clearly different, such as empty, error, or a narrow screen.
- A one-line caption under each, saying what is new.

A wireframe is the minimum. A higher-fidelity mockup can replace it.

## How to draw one

1. Write a self-contained HTML page at `<doc-basename>.assets/wireframe-<view>.html`, beside the
   doc. `<doc-basename>` is the doc's file name without `.md`. Use greys, simple boxes, and the real
   labels and headings. Load nothing from the network.
2. Capture it with Chrome or another Chromium browser, using absolute paths and a window size that
   fits the view:

   ```bash
   "<browser>" --headless --disable-gpu --hide-scrollbars --window-size=1200,900 --screenshot="<absolute path>/wireframe-<view>.png" "file://<absolute path>/wireframe-<view>.html"
   ```

   `<browser>` is the browser's executable: `google-chrome` on most Linux systems, or
   `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` on macOS. Confirm the PNG exists
   before going on.
3. Have the `artifact-viewer` agent look at the PNG for clipped, overlapping, or unreadable content.
   Fix the HTML and capture again until it finds none.
4. Embed the PNG in the doc: `![Wireframe: <view>](<doc-basename>.assets/wireframe-<view>.png)`.
   Hosting uploads it (`notification-protocol.md` §Phase 1).

A terminal view can be a fenced text block instead of an image, though a walkthrough video of the
design still needs a PNG of each screen it shows. With no Chromium browser available, draw every
wireframe as a text block.

## When to add a walkthrough video

When the design spans multiple screens or interactions, also make a walkthrough video of it. This
video is separate from an architecture doc's own walkthrough: it shows what a person sees and does,
not how the system is built.

1. Draw a wireframe PNG for every screen, and for what each interaction changes on it, including a
   screen the doc shows as a text block.
2. Make the video with the Walkthrough Video skill (`workflow:walkthrough-video`), as a video with
   custom visuals built from the wireframe PNGs. Save its narration script beside the doc as
   `<doc-basename>.visual-design.json` before `walkthrough narrate` first runs, and keep the
   `<doc-basename>.visual-design.cache/` folder it writes beside the script between runs. Show each
   screen in the order a person reaches it, mark the control they use, then show the result.
3. Save the video beside the doc as `<doc-basename>.visual-design.mp4`, and embed it on its own line
   at the top of the Visual Design section:
   `![Visual design walkthrough](<doc-basename>.visual-design.mp4)`. Hosting turns that line into a
   video on the page, or a line saying why the host cannot carry it (`notification-protocol.md`
   §Phase 1). Keep the file within 20 MiB, the most Notion takes.
4. When a revision changes a screen or an interaction the video shows, make the video again before
   hosting the doc again.

With no Chromium browser available, the video can't be made: say so in the Visual Design section.
Any other failure, of a tool or of the voice, is stopped on and reported.
