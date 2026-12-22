# Image Viewer Tauri

Minimalist Windows 11 image viewer, ported to Tauri.

## Development

```sh
npm install
npm run dev
```

## Build

```sh
npm run build
```

## Check

```sh
npm run check
```

## Viewing log

How long each saved picture was visible on screen is appended to
`%USERPROFILE%\media-views\views-image-viewer-YYYY-MM.jsonl` (rules: `src-tauri/src/view_log.rs`,
fields: `README.md` in that folder). Set `MEDIA_VIEW_LOG_DIR` to log somewhere else in tests.
