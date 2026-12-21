# PDF.js (vendored)

Staff admin uses Mozilla PDF.js 4.10.38 (legacy browser build) to rasterize
purchased Shippo 4×6 PDFs into a 300 DPI PNG for iPhone AirPrint.

- `pdf.min.js` and `pdf.worker.min.js` are the upstream `legacy/build/*.mjs`
  files, renamed to `.js` so static hosts serve them as JavaScript.
- License: Apache-2.0. See `LICENSE.pdfjs`.
