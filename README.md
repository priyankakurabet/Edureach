# EduReach

Offline-first STEM learning platform for students, teachers and administrators.
Static front-end (HTML/CSS/vanilla JS, no build step) + Firebase Authentication + Cloud Firestore.
Deployed on GitHub Pages; works as an installable PWA.

## Run locally

Requirements: any static file server and a modern browser. Node is only needed for the optional tests.

```bash
# from the project folder
python3 -m http.server 8080        # or: npx serve .
# open http://localhost:8080
```
Use `localhost` (or HTTPS): service workers do not run on plain-HTTP addresses such as `http://192.168.x.x`.

The Firebase web config in `firebase.js` points at the existing EduReach Firebase project.
To use your own project, replace the `firebaseConfig` object there.

## Firebase set-up (required once)

1. **Authentication** → enable *Email/Password*.
2. **Firestore** → create a database.
3. **Publish the security rules** in `firestore.rules`
   (Firebase console → Firestore → Rules → paste → Publish, or `firebase deploy --only firestore:rules`).
   The repository previously contained no rules; the quiz, enrollment and progress collections need them.
4. **Create the administrator account** (admins cannot self-register):
   register a normal student account in the app, then in the Firestore console open
   `users/{that uid}` and change `role` to `admin`.
5. No composite indexes are needed (queries use equality filters only).

No API keys beyond the public Firebase web config are used. No Firebase Storage or Cloud Functions are needed.

## Data model (Firestore)

| Collection | Written by | Notes |
|---|---|---|
| `users/{uid}` | self (create), admin | `role`: student / teacher / admin; teachers start `pending` |
| `courses` | approved teacher | |
| `lessons` | approved teacher | text `content`, optional video/slides/pdf/audio links, `status` published/draft |
| `quizzes` | approved teacher | `questions[{text, options[], correctIndex, explanation}]` |
| `enrollments/{uid}_{courseId}` | student | immutable |
| `progress/{uid}_{lessonId}` | student | immutable, one per completed lesson |
| `quizAttempts/{uid}_{quizId}_{clientId}` | student | immutable |

Deterministic document IDs are what make offline sync safe: re-sending the same record can never create a duplicate.

## How offline works

* `service-worker.js` precaches every page, script, style, icon and the Firebase SDK scripts, so the app opens with no network.
* `edureach-store.js` keeps learning data in **IndexedDB**: course catalogue, downloaded lessons/quizzes/files, the student's enrollments, progress and quiz attempts, and a **pending-sync outbox**.
* "Download for offline" (per course) stores lesson text, published quizzes and any attached file the host allows the browser to copy.
* Lesson completion and quiz attempts work offline: quizzes are scored on the device and saved to IndexedDB first.
* When the connection returns (or every 60 s, or via **Sync now**), the outbox is sent to Firestore. For each item the server is asked whether it already exists; only missing items are written. Network errors back off and retry; server rejections are retried 3 times and then shown as "could not sync" with a **Retry** button. Only one tab syncs at a time (Web Locks).
* The status chip (bottom-left on every page) shows online/offline, items waiting to sync, failures and last sync time, and offers *Install app* when the browser allows it.

### Test offline manually
1. Sign in as a student while online, open **Lessons & Quizzes**, open a course, press **Download for offline**.
2. In Chrome DevTools → Network → set **Offline** (or turn on airplane mode). Reload: the app still opens.
3. Open the course → read the lesson → **Mark as complete**; open a quiz → submit. The chip shows "Offline · N waiting to sync" and the dashboard XP/activity update immediately.
4. Switch back online: the chip changes to "Syncing…" then "all saved". Check Firestore for the new `progress` / `quizAttempts` documents (one each).

### Automated tests
```bash
cd tests && npm install && node run-e2e.mjs      # set CHROME_PATH to use your own Chrome/Chromium
```
These run the real app in a real browser (real service worker, IndexedDB and offline cut-off) against `tests/mock-firebase.js`, a stand-in for Firebase. They do **not** exercise the live Firebase project or `firestore.rules`.

## Deploy (GitHub Pages)

1. Commit the contents of this folder (excluding `tests/node_modules`) to the repository root and push; Pages serves it as before.
2. Publish `firestore.rules` (step 3 above).
3. **Bump `CACHE_NAME`** in `service-worker.js` (e.g. `edureach-shell-v4`) on every release so installed copies fetch the new files.
4. In Firebase console → Authentication → Settings → *Authorized domains*, make sure `monishamr03.github.io` is listed.

## Honest limitations

* **Sign-in, registration, password reset and all teacher/admin actions need internet.** A previously signed-in user can reopen the app offline (Firebase keeps the session; the role is remembered on the device), but a new login cannot work offline.
* Teacher and admin pages show data/offers only online; offline they open but tell you that saving needs a connection (no silent loss).
* **Quiz scores are computed on the student's device** (required for offline quizzes). `firestore.rules` checks the shape of an attempt (quiz exists, teacher/course match, total matches, score within range) but cannot re-grade it, and quiz answer keys are readable by signed-in students. Treat quizzes as formative practice, not proctored exams. Server-side grading would need Cloud Functions and would remove offline scoring.
* **Files**: lessons store links, not uploads. Links on Google Drive/YouTube cannot be copied into the browser by a website, so they stay online-only; direct `https://` files on hosts that allow cross-site downloads (CORS) are saved (max 40 MB each). Lesson *text* and quizzes always work offline once downloaded.
* XP, level, streak and badges are calculated from real activity on the device (10 XP per lesson, up to 50 XP per quiz from the best score, level = XP/100 + 1) – they are not stored as editable profile fields.
* Browsers may evict site data under storage pressure; anything already synced is safe on the server, anything still pending lives only on the device until it syncs.
* Background sync while the app is closed is not implemented (not reliably supported); sync runs when the app is open and online.

## Not implemented (outside current scope)

AI-generated quizzes, dropout-risk prediction, 3D virtual campus, IVR/SMS/USSD access. None was present in the code; none is claimed by the site. They are documented as pending rather than faked.
