# Approve-or-hold lens app

The G2 side of Approve-or-hold. A web app in the Even app WebView that polls the backend every 3 seconds and shows the sign-off queue in one text container, updated in place.

Started from the builder's minimal Even Hub template (earlier prior work, before Nov 23) and upgraded to SDK 0.0.16.

- `npm run dev` (port 5180), then `npm run simulate` (automation port 9898).
- Backend URL: `VITE_AOH_BACKEND_URL`, default `http://localhost:8787`.
