// Servidor de Monopolygon: sirve el juego, la clasificación global, las
// cuentas por correo y el minado de $MPOLY.
//
// Uso:
//   MONGODB_URI="mongodb+srv://..." node server/server.mjs
//
// La cadena de conexión nunca se guarda en el repositorio: llega por variable
// de entorno. Sin ella, el juego se sirve igual, la clasificación responde 503
// y las cuentas viven en memoria (se pierden al reiniciar).

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import { ADMIN_EMAIL, COOLDOWN_MS, MAX_LEDGER, rewardFor } from "../js/mundos.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_LIMIT = 50;
const MAX_NAME = 16;
const MAX_SCORE = 10_000_000;
const MAX_TURNS = 100_000;
const POSTS_PER_MINUTE = 10;
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY = 4096;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
};

export function clampLimit(value) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return 10;
  return Math.min(Math.max(n, 1), MAX_LIMIT);
}

export function validateScore(body) {
  if (!body || typeof body !== "object") return { error: "cuerpo inválido" };
  const name = typeof body.name === "string" ? body.name.trim().slice(0, MAX_NAME) : "";
  const netWorth = Number(body.netWorth);
  const turns = Number(body.turns);
  const players = Number(body.players);
  if (!name) return { error: "nombre requerido" };
  if (!Number.isFinite(netWorth) || netWorth < 0 || netWorth > MAX_SCORE) {
    return { error: "patrimonio inválido" };
  }
  if (!Number.isInteger(turns) || turns < 0 || turns > MAX_TURNS) {
    return { error: "turnos inválidos" };
  }
  if (!Number.isInteger(players) || players < 2 || players > 4) {
    return { error: "jugadores inválidos" };
  }
  return { value: { name, netWorth: Math.round(netWorth), turns, players } };
}

export function normalizeEmail(value) {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!email || email.length > 120) return "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : "";
}

export function validateAccount(body) {
  if (!body || typeof body !== "object") return { error: "cuerpo inválido" };
  const email = normalizeEmail(body.email);
  if (!email) return { error: "correo inválido" };
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 24) : "";
  if (name.length < 2) return { error: "nombre inválido" };
  const password = typeof body.password === "string" ? body.password : "";
  if (password.length < 8 || password.length > 72) {
    return { error: "la contraseña necesita entre 8 y 72 caracteres" };
  }
  return { value: { email, name, password } };
}

function hashPassword(password, salt) {
  return scryptSync(password, salt, 32).toString("hex");
}

function passwordMatches(password, user) {
  const candidate = Buffer.from(hashPassword(password, user.salt), "hex");
  const stored = Buffer.from(user.hash, "hex");
  return candidate.length === stored.length && timingSafeEqual(candidate, stored);
}

function roleFor(email) {
  return email === ADMIN_EMAIL ? "admin" : "player";
}

function publicUser(user) {
  return { email: user.email, name: user.name, role: user.role, createdAt: user.createdAt };
}

function parseCookies(header = "") {
  const out = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}

function emptyWallet(email) {
  return { email, balance: 0, mined: 0, feePaid: 0, lastMine: 0, ledger: [] };
}

function memoryBackend() {
  const users = new Map();
  const sessions = new Map();
  const wallets = new Map();
  return {
    kind: "memory",
    async getUser(email) {
      return users.get(email) || null;
    },
    async createUser(user) {
      users.set(user.email, user);
    },
    async listUsers() {
      return [...users.values()];
    },
    async createSession(session) {
      sessions.set(session.token, session);
    },
    async getSession(token) {
      const session = sessions.get(token);
      if (!session || session.exp < Date.now()) return null;
      return session;
    },
    async deleteSession(token) {
      sessions.delete(token);
    },
    async getWallet(email) {
      return wallets.get(email) || null;
    },
    async saveWallet(wallet) {
      wallets.set(wallet.email, wallet);
    },
    async listWallets() {
      return [...wallets.values()];
    },
  };
}

function mongoBackend(db) {
  const users = db.collection("users");
  const sessions = db.collection("sessions");
  const wallets = db.collection("wallets");
  return {
    kind: "mongo",
    async getUser(email) {
      return users.findOne({ _id: email });
    },
    async createUser(user) {
      await users.insertOne({ _id: user.email, ...user });
    },
    async listUsers() {
      return users.find({}).sort({ createdAt: 1 }).toArray();
    },
    async createSession(session) {
      await sessions.insertOne({ _id: session.token, email: session.email, exp: session.exp });
    },
    async getSession(token) {
      const session = await sessions.findOne({ _id: token });
      if (!session || session.exp < Date.now()) return null;
      return session;
    },
    async deleteSession(token) {
      await sessions.deleteOne({ _id: token });
    },
    async getWallet(email) {
      return wallets.findOne({ _id: email });
    },
    async saveWallet(wallet) {
      await wallets.updateOne({ _id: wallet.email }, { $set: wallet }, { upsert: true });
    },
    async listWallets() {
      return wallets.find({}).toArray();
    },
  };
}

function send(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    ...headers,
  });
  res.end(body);
}

async function serveStatic(res, urlPath) {
  const rel = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath).replace(/^\/+/, "");
  const target = path.resolve(ROOT, rel);
  const segments = path.relative(ROOT, target).split(path.sep);
  // Bloquea salir del proyecto (../) y sirve solo archivos no ocultos:
  // .git, .env y demás nunca deben exponerse.
  if (!path.relative(ROOT, target) || segments.some((s) => s.startsWith("."))) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" }).end("Prohibido");
    return;
  }
  try {
    const data = await fs.readFile(target);
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(target).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    res.end(data);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("No encontrado");
  }
}

async function readJson(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY) return { tooLarge: true };
  }
  try {
    return { body: JSON.parse(raw || "{}") };
  } catch {
    return { invalid: true };
  }
}

export function createServer({
  uri = process.env.MONGODB_URI || "",
  dbName = process.env.MONGODB_DB || "monopoly_taktak",
  store = null,
  adminEmail = process.env.ADMIN_EMAIL || ADMIN_EMAIL,
  backend = null,
  rateLimit = POSTS_PER_MINUTE,
} = {}) {
  let client = null;
  let scores = store;
  let accounts = backend;
  const hits = new Map();

  async function connect() {
    if (!client) {
      const next = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
      await next.connect();
      client = next;
    }
    return client;
  }

  async function dropClient() {
    const current = client;
    client = null;
    if (current) await current.close().catch(() => {});
  }

  // Un Mongo caído o con la IP fuera de la lista blanca no debe tumbar el proceso:
  // se degrada a memoria y la web sigue sirviendo.
  async function collection() {
    if (scores) return scores;
    if (!uri) return null;
    try {
      const col = (await connect()).db(dbName).collection("scores");
      await col.createIndex({ netWorth: -1 });
      scores = col;
      return scores;
    } catch (err) {
      console.error("MongoDB no disponible:", err.message);
      await dropClient();
      return null;
    }
  }

  async function accountStore() {
    if (accounts) return accounts;
    if (!uri) {
      accounts = memoryBackend();
      return accounts;
    }
    try {
      accounts = mongoBackend((await connect()).db(dbName));
    } catch (err) {
      console.error("MongoDB no disponible, cuentas en memoria:", err.message);
      await dropClient();
      accounts = memoryBackend();
    }
    return accounts;
  }

  function rateLimited(ip) {
    const now = Date.now();
    const entry = hits.get(ip);
    if (!entry || now > entry.reset) {
      hits.set(ip, { count: 1, reset: now + 60_000 });
      return false;
    }
    entry.count++;
    return entry.count > rateLimit;
  }

  async function currentUser(req, db) {
    const token = parseCookies(req.headers.cookie).sid;
    if (!token) return null;
    const session = await db.getSession(token);
    if (!session) return null;
    const user = await db.getUser(session.email);
    return user ? { user, token } : null;
  }

  function startSession(res, token, email) {
    const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
    res.setHeader(
      "Set-Cookie",
      `sid=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${Math.floor(SESSION_MS / 1000)}${secure}`
    );
    return { token, email, exp: Date.now() + SESSION_MS };
  }

  const server = http.createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, "http://localhost");

    if (req.method === "OPTIONS") return send(res, 204, {});

    // Render usa esta ruta para saber si la instancia está viva.
    if (pathname === "/health") {
      return send(res, 200, { ok: true, leaderboard: Boolean(uri || store) });
    }

    if (pathname === "/api/auth/status") {
      const db = await accountStore();
      return send(res, 200, { ok: true, backend: db.kind, admin: adminEmail });
    }

    if (pathname === "/api/auth/register") {
      if (req.method !== "POST") return send(res, 405, { error: "método no permitido" });
      const ip = req.socket.remoteAddress || "desconocida";
      if (rateLimited(ip)) return send(res, 429, { error: "demasiadas peticiones" });
      const parsed = await readJson(req);
      if (parsed.tooLarge) return send(res, 413, { error: "cuerpo demasiado grande" });
      if (parsed.invalid) return send(res, 400, { error: "JSON inválido" });
      const check = validateAccount(parsed.body);
      if (check.error) return send(res, 400, { error: check.error });
      try {
        const db = await accountStore();
        const existing = await db.getUser(check.value.email);
        if (existing) return send(res, 409, { error: "ese correo ya está registrado" });
        const salt = randomBytes(16).toString("hex");
        const user = {
          email: check.value.email,
          name: check.value.name,
          salt,
          hash: hashPassword(check.value.password, salt),
          role: roleFor(check.value.email),
          createdAt: Date.now(),
        };
        await db.createUser(user);
        const session = startSession(res, randomBytes(32).toString("hex"), user.email);
        await db.createSession(session);
        return send(res, 201, { user: publicUser(user) });
      } catch {
        return send(res, 500, { error: "no se pudo crear la cuenta" });
      }
    }

    if (pathname === "/api/auth/login") {
      if (req.method !== "POST") return send(res, 405, { error: "método no permitido" });
      const ip = req.socket.remoteAddress || "desconocida";
      if (rateLimited(ip)) return send(res, 429, { error: "demasiadas peticiones" });
      const parsed = await readJson(req);
      if (parsed.tooLarge) return send(res, 413, { error: "cuerpo demasiado grande" });
      if (parsed.invalid) return send(res, 400, { error: "JSON inválido" });
      const email = normalizeEmail(parsed.body?.email);
      const password = typeof parsed.body?.password === "string" ? parsed.body.password : "";
      if (!email || !password) return send(res, 400, { error: "correo y contraseña requeridos" });
      try {
        const db = await accountStore();
        const user = await db.getUser(email);
        if (!user || !passwordMatches(password, user)) {
          return send(res, 401, { error: "correo o contraseña incorrectos" });
        }
        const session = startSession(res, randomBytes(32).toString("hex"), user.email);
        await db.createSession(session);
        return send(res, 200, { user: publicUser(user) });
      } catch {
        return send(res, 500, { error: "no se pudo iniciar sesión" });
      }
    }

    if (pathname === "/api/auth/logout") {
      if (req.method !== "POST") return send(res, 405, { error: "método no permitido" });
      const token = parseCookies(req.headers.cookie).sid;
      if (token) {
        try {
          const db = await accountStore();
          await db.deleteSession(token);
        } catch {
          /* la sesión ya no existe: igual se borra la cookie */
        }
      }
      res.setHeader("Set-Cookie", "sid=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0");
      return send(res, 204, {});
    }

    if (pathname === "/api/auth/me") {
      try {
        const db = await accountStore();
        const found = await currentUser(req, db);
        if (!found) return send(res, 401, { error: "sin sesión" });
        return send(res, 200, { user: publicUser(found.user) });
      } catch {
        return send(res, 500, { error: "no se pudo leer la sesión" });
      }
    }

    if (pathname === "/api/mining/mine") {
      if (req.method !== "POST") return send(res, 405, { error: "método no permitido" });
      const parsed = await readJson(req);
      if (parsed.tooLarge) return send(res, 413, { error: "cuerpo demasiado grande" });
      if (parsed.invalid) return send(res, 400, { error: "JSON inválido" });
      const reward = rewardFor(parsed.body?.worldId);
      if (!reward) return send(res, 400, { error: "mundo desconocido" });
      try {
        const db = await accountStore();
        const found = await currentUser(req, db);
        if (!found) return send(res, 401, { error: "sin sesión" });
        const wallet = (await db.getWallet(found.user.email)) || emptyWallet(found.user.email);
        const now = Date.now();
        if (wallet.lastMine && now - wallet.lastMine < COOLDOWN_MS) {
          return send(res, 429, {
            error: "el taladro se está enfriando",
            retryAfter: Math.ceil((COOLDOWN_MS - (now - wallet.lastMine)) / 1000),
          });
        }
        wallet.balance += reward.net;
        wallet.mined += reward.gross;
        wallet.feePaid += reward.fee;
        wallet.lastMine = now;
        wallet.ledger = [
          { worldId: reward.world.id, gross: reward.gross, fee: reward.fee, net: reward.net, at: now },
          ...wallet.ledger,
        ].slice(0, MAX_LEDGER);
        await db.saveWallet(wallet);
        return send(res, 200, {
          world: reward.world.id,
          gross: reward.gross,
          fee: reward.fee,
          net: reward.net,
          balance: wallet.balance,
          nextMineAt: now + COOLDOWN_MS,
        });
      } catch {
        return send(res, 500, { error: "no se pudo minar" });
      }
    }

    if (pathname === "/api/mining/me") {
      try {
        const db = await accountStore();
        const found = await currentUser(req, db);
        if (!found) return send(res, 401, { error: "sin sesión" });
        const wallet = (await db.getWallet(found.user.email)) || emptyWallet(found.user.email);
        return send(res, 200, { ...wallet, nextMineAt: (wallet.lastMine || 0) + COOLDOWN_MS });
      } catch {
        return send(res, 500, { error: "no se pudo leer la billetera" });
      }
    }

    if (pathname === "/api/admin/summary") {
      if (req.method !== "GET") return send(res, 405, { error: "método no permitido" });
      try {
        const db = await accountStore();
        const found = await currentUser(req, db);
        if (!found) return send(res, 401, { error: "sin sesión" });
        if (found.user.role !== "admin") return send(res, 403, { error: "solo administración" });
        const [users, wallets] = await Promise.all([db.listUsers(), db.listWallets()]);
        const byEmail = new Map(wallets.map((w) => [w.email, w]));
        const rows = users.map((user) => {
          const wallet = byEmail.get(user.email);
          return {
            ...publicUser(user),
            balance: wallet?.balance || 0,
            mined: wallet?.mined || 0,
            feePaid: wallet?.feePaid || 0,
            lastMine: wallet?.lastMine || 0,
          };
        });
        const totals = rows.reduce(
          (acc, row) => ({
            mined: acc.mined + row.mined,
            fee: acc.fee + row.feePaid,
            balance: acc.balance + row.balance,
          }),
          { mined: 0, fee: 0, balance: 0 }
        );
        return send(res, 200, { users: rows, totals, adminEmail });
      } catch {
        return send(res, 500, { error: "no se pudo leer la administración" });
      }
    }

    if (pathname === "/api/leaderboard") {
      if (req.method !== "GET") return send(res, 405, { error: "método no permitido" });
      try {
        const col = await collection();
        if (!col) return send(res, 503, { error: "clasificación no configurada" });
        const limit = clampLimit(searchParams.get("limit"));
        const rows = await col
          .find({}, { projection: { _id: 0, name: 1, netWorth: 1, turns: 1, players: 1 } })
          .sort({ netWorth: -1, turns: 1 })
          .limit(limit)
          .toArray();
        return send(res, 200, { scores: rows });
      } catch {
        return send(res, 500, { error: "error al consultar la clasificación" });
      }
    }

    if (pathname === "/api/scores") {
      if (req.method !== "POST") return send(res, 405, { error: "método no permitido" });
      const ip = req.socket.remoteAddress || "desconocida";
      if (rateLimited(ip)) return send(res, 429, { error: "demasiadas peticiones" });
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > MAX_BODY) return send(res, 413, { error: "cuerpo demasiado grande" });
      }
      let parsed;
      try {
        parsed = JSON.parse(raw || "{}");
      } catch {
        return send(res, 400, { error: "JSON inválido" });
      }
      const check = validateScore(parsed);
      if (check.error) return send(res, 400, { error: check.error });
      try {
        const col = await collection();
        if (!col) return send(res, 503, { error: "clasificación no configurada" });
        await col.insertOne({ ...check.value, at: new Date() });
        return send(res, 201, { ok: true });
      } catch {
        return send(res, 500, { error: "no se pudo guardar la puntuación" });
      }
    }

    if (req.method === "GET" || req.method === "HEAD") return serveStatic(res, pathname);
    return send(res, 405, { error: "método no permitido" });
  });

  server.on("close", () => client?.close().catch(() => {}));
  return server;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const port = Number(process.env.PORT || 3000);
  createServer().listen(port, () => {
    console.log(`Monopolygon en http://localhost:${port}`);
    console.log(
      process.env.MONGODB_URI
        ? "Clasificación y cuentas guardadas en MongoDB."
        : "Sin MONGODB_URI: clasificación desactivada y cuentas en memoria."
    );
  });
}
