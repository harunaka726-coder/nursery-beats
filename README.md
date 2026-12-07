# Nursery Beats

Mix nursery-rhyme loops with hip-hop beats in the browser.

## Local development

```bash
npm install
npm start
```

Open http://localhost:3000

## Cloudflare Pages deploy

1. Push this repo to GitHub (already set up).
2. In Cloudflare Dashboard → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**.
3. Select this repository.
4. Build settings:
   - **Framework preset:** None
   - **Build command:** `npm run build`
   - **Build output directory:** `dist`
5. Save and Deploy.

### Custom subdomain (harunakajima.com)

1. Open the Pages project → **Custom domains** → **Set up a custom domain**.
2. Enter e.g. `nurserybeats.harunakajima.com`.
3. If the domain is already on Cloudflare, activate the DNS record Cloudflare suggests (proxied CNAME).

Suggested hostname: `nurserybeats.harunakajima.com`

## Notes

- Production build serves static audio under `/audio/roop`, `/audio/beats`, `/audio/full`, plus `/files.json`.
- Stopped-state song preview uses full tracks from `midi_wav` when a title→id match exists (`data/song-title-ids.json`).
- Files over 24MB are transcoded to MP3 during `npm run build` (Pages 25MB limit).
