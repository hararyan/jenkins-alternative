# Zip Deployer

Upload a project zip, and it runs: `npm install` → `npm run build:stage` → `firebase deploy --only hosting -m "vX.Y.Z"`.

## Run
    npm install
    npm start        # http://127.0.0.1:3000

Needs Node 18+. Firebase CLI is used if installed, otherwise fetched via `npx firebase-tools`.

## Notes
- Replaces the interactive `firebase init hosting` by writing `firebase.json` (public dir, SPA rewrite) and `.firebaserc` if the zip lacks them.
- Auth: click "Firebase login" (browser opens on this machine), or paste a `firebase login:ci` token, or upload a service-account JSON.
- Last deployed version per project is remembered; "+1" bumps the patch number.
- Runs only on 127.0.0.1 and executes the zip's npm scripts. Only upload projects you trust.
