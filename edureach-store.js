/* =========================================
   EDUREACH
   Local data layer: IndexedDB storage, offline downloads,
   pending-sync queue and learning statistics.

   Loaded by every page after firebase.js.
   Exposes: window.EduStore
========================================= */
(function (global) {
    "use strict";

    var DB_NAME = "edureach-offline";
    var DB_VERSION = 1;

    // store name -> key path
    var KEYS = {
        meta: "key",
        profiles: "uid",
        courses: "id",
        lessons: "id",
        quizzes: "id",
        enrollments: "id",
        progress: "id",
        attempts: "id",
        outbox: "opId",
        files: "id"
    };

    var MAX_FILE_BYTES = 40 * 1024 * 1024;   // largest single resource saved locally
    var NETWORK_TIMEOUT = 15000;             // ms before a server call is treated as failed
    var MAX_PERMISSION_RETRIES = 3;

    var state = {
        uid: null,
        syncing: false,
        lastError: "",
        timer: null
    };

    /* =========================================
       INDEXEDDB HELPERS
    ========================================= */

    var dbPromise = null;

    function openDb() {
        if (dbPromise) return dbPromise;

        dbPromise = new Promise(function (resolve, reject) {
            if (!global.indexedDB) {
                reject(new Error("IndexedDB is not available in this browser."));
                return;
            }

            var request = global.indexedDB.open(DB_NAME, DB_VERSION);

            request.onupgradeneeded = function () {
                var db = request.result;
                Object.keys(KEYS).forEach(function (name) {
                    if (!db.objectStoreNames.contains(name)) {
                        db.createObjectStore(name, { keyPath: KEYS[name] });
                    }
                });
            };

            request.onsuccess = function () { resolve(request.result); };
            request.onerror = function () { reject(request.error); };
            request.onblocked = function () { reject(new Error("IndexedDB upgrade blocked by another tab.")); };
        });

        return dbPromise;
    }

    function requestToPromise(request) {
        return new Promise(function (resolve, reject) {
            request.onsuccess = function () { resolve(request.result); };
            request.onerror = function () { reject(request.error); };
        });
    }

    function dbGet(store, key) {
        return openDb().then(function (db) {
            return requestToPromise(db.transaction(store, "readonly").objectStore(store).get(key));
        });
    }

    function dbAll(store) {
        return openDb().then(function (db) {
            return requestToPromise(db.transaction(store, "readonly").objectStore(store).getAll());
        });
    }

    function dbWrite(store, putValues, deleteKeys) {
        putValues = putValues || [];
        deleteKeys = deleteKeys || [];

        if (!putValues.length && !deleteKeys.length) return Promise.resolve();

        return openDb().then(function (db) {
            return new Promise(function (resolve, reject) {
                var tx = db.transaction(store, "readwrite");
                var os = tx.objectStore(store);

                putValues.forEach(function (value) { os.put(value); });
                deleteKeys.forEach(function (key) { os.delete(key); });

                tx.oncomplete = function () { resolve(); };
                tx.onerror = function () { reject(tx.error); };
                tx.onabort = function () { reject(tx.error || new Error("IndexedDB transaction aborted.")); };
            });
        });
    }

    function dbPut(store, value) { return dbWrite(store, [value], []); }
    function dbDelete(store, key) { return dbWrite(store, [], [key]); }

    function metaGet(key, fallback) {
        return dbGet("meta", key).then(function (row) {
            return row && row.value !== undefined ? row.value : fallback;
        });
    }

    function metaSet(key, value) {
        return dbPut("meta", { key: key, value: value });
    }

    /* =========================================
       SMALL UTILITIES
    ========================================= */

    function toMs(value) {
        if (!value) return 0;
        if (typeof value === "number") return value;
        if (typeof value.toMillis === "function") return value.toMillis();
        if (typeof value.seconds === "number") return value.seconds * 1000;
        if (value instanceof Date) return value.getTime();
        return 0;
    }

    function withTimeout(promise, ms, label) {
        return new Promise(function (resolve, reject) {
            var done = false;
            var timer = setTimeout(function () {
                if (done) return;
                done = true;
                var error = new Error((label || "Request") + " timed out.");
                error.code = "timeout";
                reject(error);
            }, ms || NETWORK_TIMEOUT);

            promise.then(function (value) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve(value);
            }, function (error) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                reject(error);
            });
        });
    }

    function uuid() {
        if (global.crypto && typeof global.crypto.randomUUID === "function") {
            return global.crypto.randomUUID().replace(/-/g, "").slice(0, 20);
        }
        var out = "";
        var chars = "abcdefghijklmnopqrstuvwxyz0123456789";
        for (var i = 0; i < 20; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
        return out;
    }

    function dayKey(ms) {
        var d = new Date(ms);
        var m = d.getMonth() + 1;
        var day = d.getDate();
        return d.getFullYear() + "-" + (m < 10 ? "0" : "") + m + "-" + (day < 10 ? "0" : "") + day;
    }

    function isNetworkError(error) {
        var code = error && error.code ? String(error.code) : "";
        return code === "timeout" || code === "unavailable" || code === "deadline-exceeded" ||
            code === "auth/network-request-failed" || !navigator.onLine;
    }

    function fire(name, detail) {
        try {
            global.dispatchEvent(new CustomEvent(name, { detail: detail || {} }));
        } catch (e) { /* ignore */ }
    }

    function firebaseHandles() {
        if (!global.eduReachDB || !global.firebase) {
            throw new Error("Firebase is not initialized.");
        }
        return { db: global.eduReachDB, auth: global.eduReachAuth, fs: global.firebase.firestore };
    }

    function isGoogleHost(url) {
        try {
            var host = new URL(url).hostname.toLowerCase();
            return host === "drive.google.com" || host === "docs.google.com" ||
                host.slice(-11) === "google.com" || host.slice(-9) === "youtube.com" ||
                host === "youtu.be";
        } catch (e) {
            return true;
        }
    }

    /* =========================================
       NORMALISERS (Firestore doc -> plain object)
    ========================================= */

    function normCourse(doc) {
        var d = doc.data();
        return {
            id: doc.id,
            title: d.title || "Untitled course",
            subject: d.subject || "Other",
            description: d.description || "",
            teacherId: d.teacherId || "",
            teacherName: d.teacherName || "",
            createdMs: toMs(d.createdAt)
        };
    }

    function normLesson(doc) {
        var d = doc.data();
        return {
            id: doc.id,
            courseId: d.courseId || "",
            courseTitle: d.courseTitle || "",
            teacherId: d.teacherId || "",
            teacherName: d.teacherName || "",
            title: d.title || "Untitled lesson",
            description: d.description || "",
            content: d.content || "",
            videoUrl: d.videoUrl || "",
            pdfUrl: d.pdfUrl || "",
            slidesUrl: d.slidesUrl || "",
            audioUrl: d.audioUrl || "",
            order: typeof d.order === "number" ? d.order : 0,
            status: d.status || "published",
            createdMs: toMs(d.createdAt)
        };
    }

    function normQuiz(doc) {
        var d = doc.data();
        return {
            id: doc.id,
            courseId: d.courseId || "",
            courseTitle: d.courseTitle || "",
            teacherId: d.teacherId || "",
            title: d.title || "Untitled quiz",
            description: d.description || "",
            questions: Array.isArray(d.questions) ? d.questions : [],
            status: d.status || "published",
            createdMs: toMs(d.createdAt)
        };
    }

    function normUserRecord(doc) {
        var d = doc.data();
        var out = { id: doc.id, _sync: "synced" };
        Object.keys(d).forEach(function (key) {
            out[key] = (key === "createdAt") ? toMs(d[key]) : d[key];
        });
        return out;
    }

    /* =========================================
       PROFILE CACHE + SESSION GATE
    ========================================= */

    function cacheProfile(uid, profile) {
        return dbPut("profiles", {
            uid: uid,
            name: profile.name || "",
            email: profile.email || "",
            role: profile.role || "",
            status: profile.status || "",
            approvalStatus: profile.approvalStatus || "",
            school: profile.school || "",
            photo: profile.photo || "",
            savedAt: Date.now()
        });
    }

    function getCachedProfile(uid) {
        return dbGet("profiles", uid);
    }

    function waitForAuthUser() {
        return new Promise(function (resolve, reject) {
            var auth = global.eduReachAuth;
            if (!auth) { reject(new Error("Firebase Authentication did not initialize.")); return; }
            var unsubscribe = auth.onAuthStateChanged(function (user) {
                if (typeof unsubscribe === "function") unsubscribe();
                resolve(user);
            }, reject);
        });
    }

    function loginUrl(role) {
        return "login.html?role=" + encodeURIComponent(role);
    }

    /*
       Shared guard used by role-protected pages.

       - Waits for Firebase to restore the signed-in user.
       - Loads the profile from the server; if the device is offline or the
         server is unreachable it falls back to the profile saved on this
         device after a previous successful sign-in.
       - Verifies the role (and teacher approval) before the page renders.

       Resolves { user, profile, offline } or null after redirecting.
       NOTE: this is a convenience gate for the interface. Real access
       control is enforced by firestore.rules on the server.
    */
    async function requireUser(role) {
        var user = await waitForAuthUser();

        if (!user) {
            global.location.replace(loginUrl(role));
            return null;
        }

        var profile = null;
        var offline = false;

        try {
            if (!navigator.onLine) throw Object.assign(new Error("offline"), { code: "unavailable" });

            var snap = await withTimeout(
                global.eduReachDB.collection("users").doc(user.uid).get(),
                10000,
                "Profile request"
            );

            if (!snap.exists) {
                await global.eduReachAuth.signOut();
                global.location.replace(loginUrl(role));
                return null;
            }

            profile = snap.data();
            if (!(snap.metadata && snap.metadata.fromCache)) {
                await cacheProfile(user.uid, profile);
            }
        } catch (error) {
            if (!isNetworkError(error)) throw error;

            var cached = await getCachedProfile(user.uid);
            if (!cached) {
                var failure = new Error("You are offline and this device has no saved profile yet. Connect once and sign in again.");
                failure.code = "no-offline-profile";
                throw failure;
            }
            profile = cached;
            offline = true;
        }

        if (profile.role !== role) {
            if (profile.role === "student") global.location.replace("student-dashboard.html");
            else if (profile.role === "teacher") global.location.replace("teacher-dashboard.html");
            else if (profile.role === "admin") global.location.replace("admin-dashboard.html");
            else global.location.replace(loginUrl(role));
            return null;
        }

        if (role === "teacher" && (profile.approvalStatus !== "approved" || profile.status !== "approved")) {
            await global.eduReachAuth.signOut();
            global.location.replace(loginUrl(role));
            return null;
        }

        if (profile.status === "suspended") {
            await global.eduReachAuth.signOut();
            global.location.replace(loginUrl(role) + "&suspended=1");
            return null;
        }

        state.uid = user.uid;
        scheduleSync(300);

        return { user: user, profile: profile, offline: offline };
    }

    /* =========================================
       CATALOG + DOWNLOADS
    ========================================= */

    function replaceStore(store, rows, prune) {
        return dbAll(store).then(function (existing) {
            var keep = {};
            rows.forEach(function (row) { keep[row[KEYS[store]]] = true; });

            var removals = [];
            if (prune) {
                existing.forEach(function (row) {
                    var key = row[KEYS[store]];
                    if (!keep[key]) removals.push(key);
                });
            }
            return dbWrite(store, rows, removals);
        });
    }

    /* Refreshes courses + published lessons, then keeps downloaded courses current. */
    async function refreshCatalog() {
        if (!navigator.onLine) return { ok: false, reason: "offline" };

        try {
            var h = firebaseHandles();

            var results = await Promise.all([
                withTimeout(h.db.collection("courses").get(), NETWORK_TIMEOUT, "Courses request"),
                withTimeout(h.db.collection("lessons").where("status", "==", "published").get(), NETWORK_TIMEOUT, "Lessons request")
            ]);

            var fromCache = [results[0], results[1]].some(function (snap) {
                return snap.metadata && snap.metadata.fromCache;
            });

            await replaceStore("courses", results[0].docs.map(normCourse), !fromCache);
            await replaceStore("lessons", results[1].docs.map(normLesson), !fromCache);

            if (fromCache) return { ok: false, reason: "cache-only" };

            await metaSet("catalogAt", Date.now());

            // Keep downloaded courses current (quizzes + lesson files).
            var downloaded = await metaGet("offlineCourses", {});
            var ids = Object.keys(downloaded);
            for (var i = 0; i < ids.length; i++) {
                try { await downloadCourse(ids[i], { quiet: true }); } catch (e) { /* keep the older copy */ }
            }

            fire("edureach:datachanged", { source: "catalog" });
            return { ok: true };
        } catch (error) {
            console.warn("EduReach: catalog refresh failed:", error.code || error.message);
            return { ok: false, reason: error.code || error.message };
        }
    }

    async function fetchFileBlob(url) {
        if (isGoogleHost(url)) return { status: "external" };

        try {
            var response = await withTimeout(fetch(url, { mode: "cors", credentials: "omit" }), 30000, "File download");
            if (!response.ok) return { status: "failed" };

            var length = Number(response.headers.get("content-length") || 0);
            if (length && length > MAX_FILE_BYTES) return { status: "too-large" };

            var blob = await response.blob();
            if (blob.size > MAX_FILE_BYTES) return { status: "too-large" };

            return { status: "cached", blob: blob };
        } catch (e) {
            // CORS-blocked or offline: the browser cannot copy this file.
            return { status: "external" };
        }
    }

    /*
       Downloads one course for offline use: its published lessons (text),
       its published quizzes, and any attached files the host allows the
       browser to copy (links on Google Drive/YouTube cannot be copied by a
       website, so those remain online-only links).
    */
    async function downloadCourse(courseId, options) {
        options = options || {};

        if (!navigator.onLine) {
            throw Object.assign(new Error("You need an internet connection to download a course."), { code: "offline" });
        }

        var h = firebaseHandles();

        var courseSnap = await withTimeout(h.db.collection("courses").doc(courseId).get(), NETWORK_TIMEOUT, "Course request");
        if (!courseSnap.exists) throw new Error("This course no longer exists.");

        var lessonSnap = await withTimeout(
            h.db.collection("lessons").where("courseId", "==", courseId).where("status", "==", "published").get(),
            NETWORK_TIMEOUT, "Lessons request"
        );
        var quizSnap = await withTimeout(
            h.db.collection("quizzes").where("courseId", "==", courseId).where("status", "==", "published").get(),
            NETWORK_TIMEOUT, "Quizzes request"
        );

        var course = normCourse(courseSnap);
        var lessons = lessonSnap.docs.map(normLesson);
        var quizzes = quizSnap.docs.map(normQuiz);

        // Replace this course's quizzes/lessons so removed items disappear.
        var oldQuizzes = (await dbAll("quizzes")).filter(function (q) { return q.courseId === courseId; });
        var keepQuizIds = {};
        quizzes.forEach(function (q) { keepQuizIds[q.id] = true; });

        await dbPut("courses", course);
        await dbWrite("lessons", lessons, []);
        await dbWrite(
            "quizzes",
            quizzes,
            oldQuizzes.filter(function (q) { return !keepQuizIds[q.id]; }).map(function (q) { return q.id; })
        );

        var summary = { at: Date.now(), lessons: lessons.length, quizzes: quizzes.length, filesSaved: 0, filesExternal: 0 };
        var kinds = ["pdfUrl", "slidesUrl", "audioUrl", "videoUrl"];

        for (var i = 0; i < lessons.length; i++) {
            for (var k = 0; k < kinds.length; k++) {
                var kind = kinds[k];
                var url = lessons[i][kind];
                if (!url) continue;

                var fileId = lessons[i].id + ":" + kind;
                var existing = await dbGet("files", fileId);

                if (existing && existing.url === url) { summary.filesSaved++; continue; }

                if (typeof options.onProgress === "function") {
                    options.onProgress({ lesson: lessons[i].title, kind: kind });
                }

                var result = await fetchFileBlob(url);

                if (result.status === "cached") {
                    await dbPut("files", {
                        id: fileId, lessonId: lessons[i].id, kind: kind, url: url,
                        type: result.blob.type || "", size: result.blob.size, blob: result.blob, savedAt: Date.now()
                    });
                    summary.filesSaved++;
                } else {
                    summary.filesExternal++;
                }
            }
        }

        var downloaded = await metaGet("offlineCourses", {});
        downloaded[courseId] = summary;
        await metaSet("offlineCourses", downloaded);

        fire("edureach:datachanged", { source: "download", courseId: courseId });
        return summary;
    }

    async function removeCourseDownload(courseId) {
        var downloaded = await metaGet("offlineCourses", {});
        delete downloaded[courseId];
        await metaSet("offlineCourses", downloaded);

        var quizzes = (await dbAll("quizzes")).filter(function (q) { return q.courseId === courseId; });
        await dbWrite("quizzes", [], quizzes.map(function (q) { return q.id; }));

        var lessons = (await dbAll("lessons")).filter(function (l) { return l.courseId === courseId; });
        var lessonIds = {};
        lessons.forEach(function (l) { lessonIds[l.id] = true; });

        var files = (await dbAll("files")).filter(function (f) { return lessonIds[f.lessonId]; });
        await dbWrite("files", [], files.map(function (f) { return f.id; }));

        fire("edureach:datachanged", { source: "download", courseId: courseId });
    }

    function getDownloadedCourses() { return metaGet("offlineCourses", {}); }

    async function getFileUrl(lessonId, kind) {
        var row = await dbGet("files", lessonId + ":" + kind);
        if (!row || !row.blob) return null;
        return URL.createObjectURL(row.blob);
    }


    /* Quizzes for a course: from this device if downloaded, otherwise live from the server. */
    async function listQuizzes(courseId) {
        var local = await getQuizzes(courseId);
        var downloaded = await metaGet("offlineCourses", {});

        if (downloaded[courseId] || !navigator.onLine) return { quizzes: local, source: "device" };

        try {
            var h = firebaseHandles();
            var snap = await withTimeout(
                h.db.collection("quizzes").where("courseId", "==", courseId).where("status", "==", "published").get(),
                NETWORK_TIMEOUT, "Quizzes request"
            );
            return { quizzes: snap.docs.map(normQuiz), source: "server" };
        } catch (error) {
            return { quizzes: local, source: "device" };
        }
    }

    /* One quiz: from this device first, then (if online) from the server. */
    async function loadQuiz(id) {
        var local = await dbGet("quizzes", id);
        if (local) return { quiz: local, source: "device" };

        if (!navigator.onLine) return { quiz: null, source: "offline" };

        try {
            var h = firebaseHandles();
            var snap = await withTimeout(h.db.collection("quizzes").doc(id).get(), NETWORK_TIMEOUT, "Quiz request");
            if (!snap.exists) return { quiz: null, source: "missing" };
            var quiz = normQuiz(snap);
            return { quiz: quiz.status === "published" ? quiz : null, source: "server" };
        } catch (error) {
            return { quiz: null, source: "error" };
        }
    }

    /* Groups free-text course subjects into the four STEM areas. */
    function stemGroup(subject) {
        var s = String(subject || "").toLowerCase();
        if (/physics|chemistry|biology|science/.test(s)) return "Science";
        if (/computer|technology|\bit\b|coding|programming|ict/.test(s)) return "Technology";
        if (/engineer/.test(s)) return "Engineering";
        if (/math/.test(s)) return "Mathematics";
        return "Other";
    }


    /* Everything a teacher needs for reports (online only). */
    async function loadTeacherData(uid) {
        var h = firebaseHandles();
        function q(name) {
            return withTimeout(h.db.collection(name).where("teacherId", "==", uid).get(), NETWORK_TIMEOUT, name + " request");
        }
        var snaps = await Promise.all([q("courses"), q("lessons"), q("quizzes"), q("enrollments"), q("progress"), q("quizAttempts")]);
        function rows(snap) {
            return snap.docs.map(function (d) {
                var out = { id: d.id };
                var data = d.data();
                Object.keys(data).forEach(function (k) {
                    out[k] = (k === "createdAt" || k === "updatedAt") ? toMs(data[k]) : data[k];
                });
                return out;
            });
        }
        return {
            courses: rows(snaps[0]), lessons: rows(snaps[1]), quizzes: rows(snaps[2]),
            enrollments: rows(snaps[3]), progress: rows(snaps[4]), attempts: rows(snaps[5])
        };
    }

    /* =========================================
       LOCAL READS
    ========================================= */

    function sortLessons(list) {
        return list.slice().sort(function (a, b) {
            if (a.order !== b.order) return a.order - b.order;
            return a.createdMs - b.createdMs;
        });
    }

    async function getCourses() {
        return (await dbAll("courses")).sort(function (a, b) { return b.createdMs - a.createdMs; });
    }

    async function getLessons(courseId) {
        var all = await dbAll("lessons");
        return sortLessons(courseId ? all.filter(function (l) { return l.courseId === courseId; }) : all);
    }

    async function getQuizzes(courseId) {
        var all = await dbAll("quizzes");
        return courseId ? all.filter(function (q) { return q.courseId === courseId; }) : all;
    }

    function getQuiz(id) { return dbGet("quizzes", id); }
    function getLesson(id) { return dbGet("lessons", id); }

    async function getUserData(uid) {
        var rows = await Promise.all([dbAll("enrollments"), dbAll("progress"), dbAll("attempts")]);
        function mine(list) { return list.filter(function (r) { return r.studentId === uid; }); }
        return { enrollments: mine(rows[0]), progress: mine(rows[1]), attempts: mine(rows[2]) };
    }

    /* Fetches this student's records from the server and merges them with
       anything still waiting to sync on this device. */
    async function pullUserData(uid) {
        if (!navigator.onLine) return { ok: false, reason: "offline" };

        try {
            var h = firebaseHandles();
            var queries = ["enrollments", "progress", "quizAttempts"].map(function (name) {
                return withTimeout(h.db.collection(name).where("studentId", "==", uid).get(), NETWORK_TIMEOUT, name + " request");
            });
            var snaps = await Promise.all(queries);

            if (snaps.some(function (s) { return s.metadata && s.metadata.fromCache; })) {
                return { ok: false, reason: "cache-only" };
            }

            var map = { enrollments: snaps[0], progress: snaps[1], attempts: snaps[2] };

            for (var store in map) {
                if (!Object.prototype.hasOwnProperty.call(map, store)) continue;

                var serverRows = map[store].docs.map(normUserRecord);
                var serverIds = {};
                serverRows.forEach(function (r) { serverIds[r.id] = true; });

                var local = (await dbAll(store)).filter(function (r) { return r.studentId === uid; });
                var removals = local
                    .filter(function (r) { return r._sync === "synced" && !serverIds[r.id]; })
                    .map(function (r) { return r.id; });

                await dbWrite(store, serverRows, removals);
            }

            await metaSet("userPullAt:" + uid, Date.now());
            fire("edureach:datachanged", { source: "user" });
            return { ok: true };
        } catch (error) {
            console.warn("EduReach: could not pull student data:", error.code || error.message);
            return { ok: false, reason: error.code || error.message };
        }
    }

    /* =========================================
       OFFLINE-CAPABLE WRITES (go through the outbox)
    ========================================= */

    function enqueue(op) {
        op.createdAt = Date.now();
        op.tries = 0;
        op.failed = false;
        op.nextTry = 0;
        op.lastError = "";
        return dbPut("outbox", op).then(function () {
            emitStatus();
            scheduleSync(200);
        });
    }

    async function enroll(user, course) {
        var id = user.uid + "_" + course.id;
        var existing = await dbGet("enrollments", id);
        if (existing) return existing;

        var cached = await getCachedProfile(user.uid);
        var studentName = (cached && cached.name) || user.displayName || (user.email ? user.email.split("@")[0] : "Student");

        var record = {
            id: id, studentId: user.uid, studentName: studentName, courseId: course.id, courseTitle: course.title,
            teacherId: course.teacherId, enrolledAt: Date.now(), _sync: "pending"
        };

        await dbPut("enrollments", record);
        await enqueue({
            opId: "enrollments:" + id, uid: user.uid, coll: "enrollments", docId: id,
            data: {
                studentId: user.uid, studentName: studentName, courseId: course.id, courseTitle: course.title,
                teacherId: course.teacherId, enrolledAt: record.enrolledAt
            }
        });

        fire("edureach:datachanged", { source: "enroll" });
        return record;
    }

    async function completeLesson(user, lesson) {
        var id = user.uid + "_" + lesson.id;
        var existing = await dbGet("progress", id);
        if (existing) return existing;

        var record = {
            id: id, studentId: user.uid, lessonId: lesson.id, courseId: lesson.courseId,
            teacherId: lesson.teacherId, completedAt: Date.now(), offline: !navigator.onLine, _sync: "pending"
        };

        await dbPut("progress", record);
        await enqueue({
            opId: "progress:" + id, uid: user.uid, coll: "progress", docId: id,
            data: {
                studentId: user.uid, lessonId: lesson.id, courseId: lesson.courseId,
                teacherId: lesson.teacherId, completedAt: record.completedAt, offline: record.offline
            }
        });

        // Make sure the student is enrolled in the course they are learning from.
        var course = await dbGet("courses", lesson.courseId);
        if (course) await enroll(user, course);

        fire("edureach:datachanged", { source: "progress" });
        return record;
    }

    /* Scores a quiz. Works with no connection. */
    function scoreQuiz(quiz, answers) {
        var total = quiz.questions.length;
        var score = 0;
        var details = quiz.questions.map(function (question, index) {
            var chosen = typeof answers[index] === "number" ? answers[index] : -1;
            var correct = chosen === question.correctIndex;
            if (correct) score++;
            return { chosen: chosen, correctIndex: question.correctIndex, correct: correct };
        });
        var percent = total ? Math.round((score / total) * 100) : 0;
        return { score: score, total: total, percent: percent, details: details };
    }

    async function submitQuiz(user, profile, quiz, answers, attemptSessionId) {
        var result = scoreQuiz(quiz, answers);
        var sessionId = attemptSessionId || uuid();
        var id = user.uid + "_" + quiz.id + "_" + sessionId;

        // Same session id => same record: a double tap cannot create two attempts.
        var existing = await dbGet("attempts", id);
        if (existing) return { attempt: existing, result: result, duplicate: true };

        var record = {
            id: id, studentId: user.uid, studentName: profile.name || user.email || "Student",
            quizId: quiz.id, quizTitle: quiz.title, courseId: quiz.courseId, teacherId: quiz.teacherId,
            score: result.score, total: result.total, percent: result.percent,
            answers: answers.map(function (a) { return typeof a === "number" ? a : -1; }),
            attemptedAt: Date.now(), offline: !navigator.onLine, clientAttemptId: sessionId,
            _sync: "pending"
        };

        await dbPut("attempts", record);
        await enqueue({
            opId: "attempts:" + id, uid: user.uid, coll: "quizAttempts", docId: id,
            data: {
                studentId: record.studentId, studentName: record.studentName, quizId: record.quizId,
                quizTitle: record.quizTitle, courseId: record.courseId, teacherId: record.teacherId,
                score: record.score, total: record.total, percent: record.percent, answers: record.answers,
                attemptedAt: record.attemptedAt, offline: record.offline, clientAttemptId: record.clientAttemptId
            }
        });

        var course = await dbGet("courses", quiz.courseId);
        if (course) await enroll(user, course);

        fire("edureach:datachanged", { source: "attempt" });
        return { attempt: record, result: result, duplicate: false };
    }

    /* =========================================
       SYNCHRONISATION
    ========================================= */

    async function getStatus() {
        var ops = (await dbAll("outbox")).filter(function (op) { return !state.uid || op.uid === state.uid; });
        return {
            online: navigator.onLine,
            syncing: state.syncing,
            pending: ops.filter(function (op) { return !op.failed; }).length,
            failed: ops.filter(function (op) { return op.failed; }).length,
            lastSyncAt: await metaGet("lastSyncAt", 0),
            lastError: state.lastError
        };
    }

    function emitStatus() {
        getStatus().then(function (status) { fire("edureach:syncstatus", status); }).catch(function () { /* ignore */ });
    }

    function scheduleSync(delay) {
        if (state.timer) clearTimeout(state.timer);
        state.timer = setTimeout(function () {
            state.timer = null;
            sync().catch(function (e) { console.warn("EduReach sync error:", e); });
        }, delay || 0);
    }

    async function flushOperation(op) {
        var h = firebaseHandles();
        var ref = h.db.collection(op.coll).doc(op.docId);

        // Ask the SERVER (not the local cache) whether the record already exists.
        // Deterministic ids make this safe: a retry, a second tab or a second
        // device can never create a duplicate attempt/progress/enrollment.
        var existing = await withTimeout(ref.get({ source: "server" }), NETWORK_TIMEOUT, "Sync check");

        if (!existing.exists) {
            var payload = Object.assign({}, op.data, { createdAt: h.fs.FieldValue.serverTimestamp() });
            await withTimeout(ref.set(payload), NETWORK_TIMEOUT, "Sync write");
        }

        var store = op.coll === "quizAttempts" ? "attempts" : op.coll;
        var local = await dbGet(store, op.docId);

        if (local) {
            local._sync = "synced";
            // If the server already had an earlier copy, its timestamps win.
            if (existing.exists) {
                var serverData = existing.data();
                if (serverData.completedAt) local.completedAt = Math.min(local.completedAt || serverData.completedAt, serverData.completedAt);
            }
            await dbPut(store, local);
        }

        await dbDelete("outbox", op.opId);
    }

    async function runSync(options) {
        var now = Date.now();
        var ops = (await dbAll("outbox"))
            .filter(function (op) { return op.uid === state.uid; })
            .sort(function (a, b) { return a.createdAt - b.createdAt; });

        var synced = 0;

        for (var i = 0; i < ops.length; i++) {
            var op = ops[i];

            if (op.failed && !options.retryFailed) continue;
            if (!options.force && op.nextTry && op.nextTry > now) continue;

            try {
                await flushOperation(op);
                synced++;
                state.lastError = "";
            } catch (error) {
                op.tries = (op.tries || 0) + 1;
                op.lastError = error.code || error.message || "unknown";
                state.lastError = op.lastError;

                if (isNetworkError(error)) {
                    // Server unreachable: back off and stop, try again later.
                    op.nextTry = Date.now() + Math.min(5 * 60 * 1000, Math.pow(2, op.tries) * 2000);
                    op.failed = false;
                    await dbPut("outbox", op);
                    break;
                }

                // Rejected by the server (e.g. permission-denied): retry a few
                // times, then park it as "failed" so it never blocks other items.
                if (op.tries >= MAX_PERMISSION_RETRIES) op.failed = true;
                op.nextTry = Date.now() + Math.min(5 * 60 * 1000, Math.pow(2, op.tries) * 2000);
                await dbPut("outbox", op);
            }
        }

        if (synced > 0) {
            await metaSet("lastSyncAt", Date.now());
            fire("edureach:datachanged", { source: "sync" });
        }

        return { synced: synced };
    }

    async function sync(options) {
        options = options || {};

        if (!state.uid) return { skipped: "no-user" };
        if (state.syncing) return { skipped: "busy" };

        if (!navigator.onLine) {
            emitStatus();
            return { skipped: "offline" };
        }

        state.syncing = true;
        emitStatus();

        var outcome = { synced: 0 };

        try {
            if (global.navigator.locks && typeof global.navigator.locks.request === "function") {
                // Only one tab syncs at a time.
                await global.navigator.locks.request("edureach-sync-" + state.uid, { ifAvailable: true }, async function (lock) {
                    if (lock) outcome = await runSync(options);
                });
            } else {
                outcome = await runSync(options);
            }
        } finally {
            state.syncing = false;
            emitStatus();
        }

        // Items queued while this run was in progress, or backed off after an error,
        // are retried as soon as they are due (never left waiting for the slow timer).
        if (navigator.onLine) {
            var waiting = (await dbAll("outbox")).filter(function (op) { return op.uid === state.uid && !op.failed; });
            if (waiting.length) {
                var soonest = Math.min.apply(null, waiting.map(function (op) { return Math.max(0, (op.nextTry || 0) - Date.now()); }));
                scheduleSync(Math.max(300, soonest));
            }
        }

        return outcome;
    }

    function retryFailed() { return sync({ retryFailed: true, force: true }); }
    function syncNow() { return sync({ force: true }); }

    /* =========================================
       STATISTICS (all derived from stored activity)
    ========================================= */

    var XP_PER_LESSON = 10;

    function computeStats(data, lessons) {
        var progress = data.progress;
        var attempts = data.attempts;
        var enrollments = data.enrollments;

        // Best attempt per quiz earns up to 50 XP (percent / 2).
        var best = {};
        attempts.forEach(function (a) {
            if (!best[a.quizId] || a.percent > best[a.quizId]) best[a.quizId] = a.percent;
        });

        var quizXp = 0;
        Object.keys(best).forEach(function (id) { quizXp += Math.round(best[id] / 2); });

        var xp = progress.length * XP_PER_LESSON + quizXp;
        var level = Math.floor(xp / 100) + 1;

        // Days with learning activity.
        var days = {};
        progress.forEach(function (p) { days[dayKey(p.completedAt)] = true; });
        attempts.forEach(function (a) { days[dayKey(a.attemptedAt)] = true; });

        // Current streak: consecutive active days ending today (or yesterday).
        var streak = 0;
        var cursor = new Date();
        cursor.setHours(12, 0, 0, 0);
        if (!days[dayKey(cursor.getTime())]) cursor.setDate(cursor.getDate() - 1);
        while (days[dayKey(cursor.getTime())]) {
            streak++;
            cursor.setDate(cursor.getDate() - 1);
        }

        var completedIds = {};
        progress.forEach(function (p) { completedIds[p.lessonId] = true; });

        // Per-course progress for enrolled courses.
        var perCourse = {};
        lessons.forEach(function (lesson) {
            var row = perCourse[lesson.courseId] || (perCourse[lesson.courseId] = { total: 0, done: 0 });
            row.total++;
            if (completedIds[lesson.id]) row.done++;
        });

        var courseCompleted = 0;
        enrollments.forEach(function (e) {
            var row = perCourse[e.courseId];
            if (row && row.total > 0 && row.done >= row.total) courseCompleted++;
        });

        var bestPercent = 0;
        attempts.forEach(function (a) { if (a.percent > bestPercent) bestPercent = a.percent; });

        var achievements = [
            { id: "start", icon: "🌱", title: "Getting Started", text: "Complete a lesson", unlocked: progress.length >= 1 },
            { id: "quiz", icon: "📝", title: "Quiz Taker", text: "Attempt a quiz", unlocked: attempts.length >= 1 },
            { id: "ace", icon: "⭐", title: "Quiz Ace", text: "Score 90% or more", unlocked: bestPercent >= 90 },
            { id: "streak", icon: "🔥", title: "On a Roll", text: "3-day streak", unlocked: streak >= 3 },
            { id: "course", icon: "🎓", title: "Course Complete", text: "Finish every lesson in a course", unlocked: courseCompleted >= 1 },
            { id: "level", icon: "🔭", title: "Explorer", text: "Reach level 2", unlocked: level >= 2 }
        ];

        return {
            xp: xp,
            level: level,
            levelProgress: xp % 100,
            streak: streak,
            activeDays: days,
            completedLessonIds: completedIds,
            perCourse: perCourse,
            lessonsCompleted: progress.length,
            quizAttempts: attempts.length,
            achievements: achievements
        };
    }

    /* =========================================
       STARTUP
    ========================================= */

    function attachNetworkListeners() {
        global.addEventListener("online", function () {
            emitStatus();
            scheduleSync(500);
        });
        global.addEventListener("offline", emitStatus);

        // Retry periodically while the page is open and something is waiting.
        setInterval(function () {
            if (!navigator.onLine || !state.uid) return;
            getStatus().then(function (s) { if (s.pending > 0 && !s.syncing) scheduleSync(0); });
        }, 60000);
    }

    attachNetworkListeners();

    global.EduStore = {
        // session
        requireUser: requireUser,
        cacheProfile: cacheProfile,
        getCachedProfile: getCachedProfile,
        setUser: function (uid) { state.uid = uid; },
        // catalog + downloads
        refreshCatalog: refreshCatalog,
        downloadCourse: downloadCourse,
        removeCourseDownload: removeCourseDownload,
        getDownloadedCourses: getDownloadedCourses,
        getFileUrl: getFileUrl,
        // reads
        getCourses: getCourses,
        getLessons: getLessons,
        getLesson: getLesson,
        getQuizzes: getQuizzes,
        getQuiz: getQuiz,
        listQuizzes: listQuizzes,
        loadQuiz: loadQuiz,
        stemGroup: stemGroup,
        loadTeacherData: loadTeacherData,
        getUserData: getUserData,
        pullUserData: pullUserData,
        // writes
        enroll: enroll,
        completeLesson: completeLesson,
        scoreQuiz: scoreQuiz,
        submitQuiz: submitQuiz,
        newAttemptSession: uuid,
        // sync
        sync: syncNow,
        retryFailed: retryFailed,
        getStatus: getStatus,
        // stats
        computeStats: computeStats,
        dayKey: dayKey,
        // misc
        toMs: toMs,
        withTimeout: withTimeout,
        isNetworkError: isNetworkError
    };

})(window);
