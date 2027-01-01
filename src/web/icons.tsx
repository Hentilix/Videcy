const paths = {
  branch: "M6 8v8m0 0c0-5 12-1 12-8 M8 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M8 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M20 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  sidebar: "M3 4h18v16H3z M9 4v16",
  back: "M15 5l-7 7 7 7",
  forward: "M9 5l7 7-7 7",
  down: "M6 9l6 6 6-6",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M15 15l6 6",
  edit: "M12 4H4v16h16v-8 M10 14l1-4 8-8 3 3-8 8z",
  device: "M4 17V5h16v12 M2 18h20l-1 1H3z",
  files: "M3 6a2 2 0 0 1 2-2h5l2 3h8a1 1 0 0 1 1 1v11H3z M3 10h18",
  plus: "M5 12h14M12 5v14",
  favorite: "M12 2l3 6.5 7 1-5 5 1.2 7-6.2-3.4-6.2 3.4 1.2-7-5-5 7-1z",
  pin: "M14 2l8 8M15 3l-7 6-4 1 10 10 1-4 6-7M9 15l-7 7",
  "message-count": "M6 4h12q3 0 3 3v8q0 3-3 3H9l-5 4v-5q-1-1-1-3V7q0-3 3-3z M8 11h.2m3.8 0h.2m3.8 0h.2",
  outline: "M4 5h1m4 0h12M4 12h1m4 0h12M4 19h1m4 0h12",
  "run-action": "M6 3l14 9-14 9z",
  changes: "M8 4H3v16h5m8 0h5V4h-5M12 3v18M5 10h4m6 4h4m-2-2v4",
  commit: "M2 12h6m8 0h6m-6 0a4 4 0 1 1-8 0 4 4 0 1 1 8 0",
  terminal: "M3 4h18v16H3z M7 9l3 3-3 3m5 0h5",
  browser: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2c-6 5-6 15 0 20 6-5 6-15 0-20",
  artifacts: "M12 2l9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10",
  sidechat: "M3 4h18v16H3z M14 4v16M17 9h1m-1 4h1",
  more: "M4 12h1m6.5 0h1m6.5 0h1",
  min: "M5 12h14",
  max: "M5 5h14v14H5z",
  close: "M5 5l14 14M5 19L19 5",
  archive: "M3 4h18v4H3zM5 8v12h14V8m-9 4h4",
  delete: "M4 6h16M10 3h4m-8 3 1 15h10l1-15M10 10v7m4 0v-7",
  board: "M3 4h18v16H3z M8 8v5m4-5v9m4-9v3",
  plugin: "M7 3v5m10-5v5M5 8h14v3a7 7 0 0 1-14 0zM12 18v4",
  settings:
    "M10 2h4l1 3 3 1 2 0 2 4-2 2 2 3-2 3-3-1-2 2-1 3h-4l-1-3-3-2-2 1-2-3 2-3-2-2 2-4 2 0 3-1zM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0",
  moon: "M20 15A9 9 0 0 1 9 3a9 9 0 1 0 11 12z",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1",
  attach: "M20 11L11 20a6 6 0 0 1-8-8L13 2a4 4 0 0 1 6 6L9 18a2 2 0 0 1-3-3l10-10",
  effort: "M9 17c0-4-4-4-4-8a7 7 0 1 1 14 0c0 4-4 4-4 8zM10 21h4",
  magic: "M10 4q0 7 7 8-7 1-7 9-1-8-8-9 7-1 8-8M18 2v6m-3-3h6m-2 11v4m-2-2h4",
  send: "M21 3 11 13M21 3l-6.5 18-3.5-8-8-3.5L21 3z",
  expand: "M14 4h6v6m0-6-6 6M4 14v6h6m-6 0 6-6",
  shrink: "M20 4l-6 6m0-6v6h6M4 20l6-6m-6 0h6v6",
  verify: "M20 6L9 17l-5-5",
  reload: "M21 12a9 9 0 1 1-2.64-6.36M21 4v5h-5",
  save: "M5 4h11l3 3v13H5z M8 4v5h7V4 M8 20v-6h8v6",
};
export type IconName = keyof typeof paths;
export function Icon({ name }: { name: IconName }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}
