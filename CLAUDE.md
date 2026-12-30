# Rules for this project

- **Links already sent out must keep working, unchanged.** The owner's family use personal links
  (`<site address>#<setup>`), and those must never need replacing. So keep the site address, the
  way `decode()` in `app.js` reads a link, and the meaning of its existing fields. New settings
  must be optional, with a default that suits an old link. `test.js` holds a frozen link that must pass.
- If a request can't be done without changing those links, say so and ask first.
- Never commit API keys, a real link or the server's address. This repository is public.
- Pushing to the branch that GitHub Pages serves changes the live site. Run `node test.js` first.
