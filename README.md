# OllyTv

A simple page where family can search for TV shows and films and add them to Sonarr and Radarr.
It is a static site, so GitHub Pages can host it. The browser talks to your server directly.

## Setting it up

1. In this repository, go to **Settings > Pages**, choose **Deploy from a branch**, then `main` and `/ (root)`.
2. Open the page and enter your server address and the Sonarr and Radarr API keys
   (in each app: **Settings > General > Security**).
3. Pick the quality and folders. Optionally set up phone notifications through [ntfy](https://ntfy.sh).
4. Make a link for each person and send it to them privately. Tick "Can delete" only for yourself.

## Keep in mind

- **A link contains your API keys.** Anyone who has it can control Sonarr and Radarr, including deleting
  things. If one gets out, reset both API keys and make new links.
- The delete setting hides buttons; it is not a lock, because every link holds the same keys.
- Never commit API keys or a link to this repository. Nothing here needs them.
- Sonarr and Radarr must be at `/sonarr` and `/radarr` on the same https address.

## Tests

`node test.js` runs the page in a browser against a pretend Sonarr and Radarr (needs Playwright).
