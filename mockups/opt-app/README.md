# OPT app mockups

Static mockups of the OPT coach and client app, copied from the "OPT app
mockups" design canvas on claude.ai (https://claude.ai/artifact/VenarMAYwQjHziMjWPUqsT).

| file | screen |
| --- | --- |
| `Builder.dc.html` | Coach · week builder (Yang, Monday upper-body strength, with suggestions panel) |
| `Main.dc.html` | Client · Train screen (one exercise at a time, muscle diagram, set logging) |
| `Rest.dc.html` | Client · rest timer between superset rounds |
| `canvas.json` | the canvas layout: where each screen sits and its title |

Each screen is plain HTML with inline styles. The `<script src="./support.js">`
line is the design canvas's own runtime, which isn't included here; the screens
still open in a browser without it.

The working client page built from these mockups is `pages/yang-monday.html`.
