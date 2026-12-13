# Put StudyDesk online (free) and install it on the iPad

`npm run build` creates a `dist/` folder. That folder is the whole site.

## Easiest: Netlify Drop (no git, no command line)
1. Go to https://app.netlify.com/drop and sign up (free).
2. Drag the contents of the built site folder onto the page. You get an address like https://something.netlify.app.
3. Optional: Site settings → change the site name to something hard to guess.

## Alternatives
- Cloudflare Pages: "Upload assets" → drop the folder.
- GitHub Pages: push the `dist` contents to a repo and enable Pages.

## On the iPad
1. Open the address in Safari (once, while online, so it can cache itself).
2. Share → Add to Home Screen → Add.
3. Open it from the Home Screen icon. It works offline from then on.

Your PDFs and workspaces stay on the iPad. When you publish a new version, the app updates itself the next time it opens online.
