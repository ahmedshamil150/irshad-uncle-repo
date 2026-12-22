// Local development server: serves dist/ and runs api/chat.js at /api/chat,
// exactly like Vercel does. Run with `npm start` (which builds first).
const fs = require("fs");
const http = require("http");
const path = require("path");

// Load .env (same tiny parser as build.js — no dependencies).
const envFile = path.join(__dirname, ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}

const chatHandler = require("./api/chat.js");
const dist = path.join(__dirname, "dist");
const port = Number(process.env.PORT) || 3000;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
};

function notFound(res) {
  res.statusCode = 404;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end("Not found");
}

const server = http.createServer(async (req, res) => {
  let pathname = "/";
  try {
    pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  } catch {
    return notFound(res);
  }

  // The AI endpoint (POST only) — same handler Vercel runs.
  if (pathname === "/api/chat" || pathname === "/api/chat/") {
    try {
      await chatHandler(req, res);
    } catch (err) {
      console.error("chat handler failed:", err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ error: "Server error." }));
      }
    }
    return;
  }

  if (pathname === "/") pathname = "/index.html";

  // Resolve inside dist/ only (no ../ escapes).
  const file = path.resolve(dist, "." + pathname);
  if (!file.startsWith(path.resolve(dist) + path.sep)) return notFound(res);

  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) return notFound(res);
    res.statusCode = 200;
    res.setHeader("Content-Type", MIME[path.extname(file).toLowerCase()] || "application/octet-stream");
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file).pipe(res);
  });
});

server.listen(port, () => {
  console.log(`Serving dist/ at http://localhost:${port}`);
  if (!process.env.GEMINI_API_KEY && !process.env.AI_API_KEY) {
    console.log("Chat is not set up yet: add GEMINI_API_KEY to .env (free from Google AI Studio).");
  }
});
